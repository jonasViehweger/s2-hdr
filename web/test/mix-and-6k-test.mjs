// Verify 6K presets/piece splitting, all 11 band mixing modes + remix effects, legacy 3-band
// compatibility, and full 6K (6016x3384) HDR render + WASM JXL encode.
// Usage: bun test/mix-and-6k-test.mjs  (or: node test/mix-and-6k-test.mjs)
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { ASPECTS, MAX_SIDE, MAX_PIXELS } from '../src/presets.js';
import { ALL_BANDS, MIXES, requiredBands } from '../src/mixes.js';
import { splitPieces, MAX_REQUEST_PX } from '../src/openeo.js';
import { render, resolveLook, PRESETS } from '../src/pipeline.js';
import { encodeJxlPq16 } from '../src/jxl.js';

// 1. Preset bounds + 6K piece splitting
let has6k = false;
for (const [aspect, sizes] of ASPECTS) {
  for (const [w, h] of sizes) {
    assert.ok(w <= MAX_SIDE && h <= MAX_SIDE, `${aspect} ${w}x${h} exceeds MAX_SIDE`);
    assert.ok(w * h <= MAX_PIXELS, `${aspect} ${w}x${h} exceeds MAX_PIXELS`);
    if (Math.max(w, h) >= 6000) has6k = true;
    const pieces = splitPieces(w, h);
    let area = 0;
    for (const p of pieces) {
      assert.ok(p.width <= MAX_REQUEST_PX && p.height <= MAX_REQUEST_PX, `piece too large for ${w}x${h}`);
      area += p.width * p.height;
    }
    assert.equal(area, w * h, `pieces area mismatch for ${w}x${h}`);
  }
}
assert.ok(has6k, 'expected at least one 6K preset');
console.log('1. presets & 6K piece splitting: ok');

// 2. Synthetic 7-band Sentinel-2 scene (128x96) for all mixing modes + remix effects
const W = 128, H = 96, N = W * H;
const synthetic = {};
ALL_BANDS.forEach((name, idx) => {
  const arr = new Uint16Array(N);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // spatially varied reflectance across bands (water, vegetation, urban, bright clouds)
      const fx = x / W, fy = y / H;
      const wave = 0.5 + 0.5 * Math.sin((idx + 1) * 3.1 * fx + (idx + 2) * 2.3 * fy);
      arr[y * W + x] = Math.round(300 + wave * (5500 + idx * 900));
    }
  }
  synthetic[name] = arr;
});

// Legacy 3-band compatibility check
const legacy = render([synthetic.B02, synthetic.B03, synthetic.B04], W, H, { offset: 0 });
const named = render(synthetic, W, H, { offset: 0, mix: 'natural' });
assert.deepEqual(legacy.hdr, named.hdr, 'legacy 3-band array matches named natural mix');
assert.deepEqual(legacy.sdr, named.sdr, 'legacy SDR matches named natural mix');

// Every mix mode renders cleanly with non-zero HDR + SDR output
for (const [key, def] of Object.entries(MIXES)) {
  const colour = def.defaultColour ?? PRESETS.natural.colour;
  const look = resolveLook({ ...PRESETS.natural, colour });
  const r = render(synthetic, W, H, {
    ...look,
    offset: 0,
    mix: key,
    customRgb: def.custom ? ['B12', 'B08', 'B02'] : null,
  });
  assert.equal(r.hdr.length, N * 3);
  assert.equal(r.sdr.length, N * 4);
  assert.ok(Number.isFinite(r.stats.maxNits) && r.stats.maxNits > 0, `${key}: maxNits=${r.stats.maxNits}`);
  const req = requiredBands(key, { customRgb: ['B12', 'B08', 'B02'], pansharpen: 0 });
  assert.ok(req.length >= 2 && req.every((b) => ALL_BANDS.includes(b)), `${key}: requiredBands=${req}`);
}

// Remix controls: 2% histogram stretch, 10 m pan-sharpening, wavelength dispersion
const stretched = render(synthetic, W, H, { ...resolveLook(PRESETS.natural), offset: 0, mix: 'swir', stretch: 2 });
const sharpened = render(synthetic, W, H, { ...resolveLook(PRESETS.natural), offset: 0, mix: 'false_urban', pansharpen: 0.75 });
const dispersed = render(synthetic, W, H, { ...resolveLook(PRESETS.natural), offset: 0, mix: 'color_ir', dispersion: 3 });
assert.ok(stretched.stats.maxNits > 0 && sharpened.stats.maxNits > 0 && dispersed.stats.maxNits > 0);
assert.ok(requiredBands('false_urban', { pansharpen: 0.5 }).includes('B08'), 'pansharpen requests B08');
console.log(`2. all ${Object.keys(MIXES).length} band mixes + stretch/pan-sharpen/dispersion: ok`);

// 3. Full 6K (6016x3384) HDR render (includeSdr: false) + WASM JXL encode
const W6 = 6016, H6 = 3384, N6 = W6 * H6;
const t0 = performance.now();
const b02 = new Uint16Array(N6), b03 = new Uint16Array(N6), b04 = new Uint16Array(N6);
for (let y = 0; y < H6; y++) {
  const row = y * W6;
  const gVal = 600 + ((y * 5000 / H6) | 0);
  for (let x = 0; x < W6; x++) {
    b02[row + x] = 500 + ((x * 6000 / W6) | 0);
    b03[row + x] = gVal;
    b04[row + x] = 800 + (((x + y) * 3500 / (W6 + H6)) | 0);
  }
}
const t1 = performance.now();
const r6 = render([b02, b03, b04], W6, H6, { ...resolveLook(PRESETS.natural), offset: 0, includeSdr: false });
assert.equal(r6.sdr, null, 'includeSdr: false skips SDR allocation');
const t2 = performance.now();
const wasm = new URL('../src/wasm/jxl_enc.wasm', import.meta.url);
const jxl6 = await encodeJxlPq16(r6.hdr, W6, H6, { distance: 1, effort: 3 }, { locateFile: () => wasm.pathname });
const t3 = performance.now();
assert.ok(jxl6.byteLength > 1000, 'non-empty 6K JXL');
if (process.env.OUT_6K) writeFileSync(process.env.OUT_6K, jxl6);
console.log(`3. 6K (${W6}x${H6}) render ${(t2 - t1).toFixed(0)} ms | JXL (effort 3) ${(t3 - t2).toFixed(0)} ms | ${(jxl6.byteLength / 1024).toFixed(1)} KB | peak ${r6.stats.maxNits.toFixed(0)} nits (gen ${(t1 - t0).toFixed(0)} ms): ok`);
