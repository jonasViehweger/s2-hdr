// Sentinel-2 bands -> HDR (Rec.2020 primaries, PQ). Port of render.py plus multi-band mixing,
// histogram stretching, 10 m pan-sharpening and wavelength dispersion.
// Pure functions, no DOM: runs in a Web Worker and in Node/Bun (test/node-test.mjs).
// Colour mappings and look presets live in looks.json (shared with render.py).
import LOOKS from './looks.json' with { type: 'json' };
import { MIXES } from './mixes.js';

export const COLOURS = LOOKS.colours;
export const PRESETS = LOOKS.looks;

/**
 * Full render parameters for a look preset.
 * balance: extra per-band gain [B, G, R] on top of the mapping's weights (UI "band balance").
 */
export function resolveLook(look, { balance = [1, 1, 1], matrix = null } = {}) {
  const colour = COLOURS[look.colour];
  return {
    gain: look.gain, gamma: look.gamma, saturation: look.saturation,
    white: look.white, knee: look.knee, peak: look.peak,
    matrix: matrix ?? colour.matrix,
    weights: colour.weights.map((w, i) => w * balance[i]),
  };
}

export const DEFAULTS = {
  ...resolveLook(PRESETS.natural),
  mix: 'natural',
  customRgb: null, // [R, G, B] band names when mix === 'custom_rgb'
  stretch: 0, // 0..5 percentile linear histogram stretch (0 = off)
  pansharpen: 0, // 0..1 high-pass 10 m detail injection (0 = off)
  dispersion: 0, // 0..8 px radial wavelength chromatic dispersion (0 = off)
  includeSdr: true, // set false on export to skip allocating/computing the SDR buffer
  offset: null, // DN offset; null = guess from data
};

const NODATA = -32768;

const XYZ_TO_2020 = [
  [1.7166512, -0.3556708, -0.2533663],
  [-0.6666844, 1.6164812, 0.0157685],
  [0.0176399, -0.0427706, 0.9421031],
];
const XYZ_TO_SRGB = [
  [3.2404542, -1.5371385, -0.4985314],
  [-0.969266, 1.8760108, 0.041556],
  [0.0556434, -0.2040259, 1.0572252],
];
const XN = 0.95047;
const ZN = 1.08883;

const D = 6 / 29;
const D3 = D * D * D;
const labF = (t) => (t > D3 ? Math.cbrt(t) : t / (3 * D * D) + 4 / 29);
const labFinv = (t) => (t > D ? t * t * t : 3 * D * D * (t - 4 / 29));

const M1 = 2610 / 16384;
const M2 = (2523 / 4096) * 128;
const C1 = 3424 / 4096;
const C2 = (2413 / 4096) * 32;
const C3 = (2392 / 4096) * 32;
function pq(nits) {
  const y = Math.pow(Math.min(Math.max(nits / 10000, 0), 1), M1);
  return Math.pow((C1 + C2 * y) / (1 + C3 * y), M2);
}

function srgb(x) {
  x = Math.min(Math.max(x, 0), 1);
  return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

/** Guess whether the L2A -1000 DN offset still needs applying (see render.py). */
export function guessOffset(band) {
  const step = Math.max(1, Math.floor(band.length / 200000));
  const sample = [];
  for (let i = 0; i < band.length; i += step) if (band[i] !== NODATA && band[i] !== 0) sample.push(band[i]);
  if (!sample.length) return 0;
  sample.sort((a, b) => a - b);
  return sample[Math.floor(sample.length * 0.01)] > 1000 ? -1000 : 0;
}

/** Normalise band input (legacy [B02, B03, B04] array, named array, or map) into { [name]: TypedArray }. */
function toBandMap(bands, bandNames) {
  if (!Array.isArray(bands)) return bands;
  const names = bandNames ?? ['B02', 'B03', 'B04'];
  const map = {};
  for (let i = 0; i < names.length && i < bands.length; i++) map[names[i]] = bands[i];
  return map;
}

const TAU = Math.PI * 2;

/**
 * Build a zero-allocation pixel sampler returning [blue, green, red] linear reflectance for pixel i.
 * Returns null if the pixel is nodata.
 */
function makeSampler(byName, width, height, p, offset) {
  const mix = MIXES[p.mix] ?? MIXES.natural;
  const fallback = Object.values(byName)[0];
  const get = (name) => byName[name] ?? fallback;
  const refl = (arr, idx) => Math.max((arr[idx] + offset) / 1e4, 0);
  const out = [0, 0, 0]; // [B, G, R]

  if (mix.mode === 'rgb') {
    const [rName, gName, bName] = mix.custom && p.customRgb ? p.customRgb : mix.rgb;
    const arrB = get(bName), arrG = get(gName), arrR = get(rName);
    const disp = p.dispersion > 0 ? p.dispersion : 0;
    const cx = width * 0.5, cy = height * 0.5;
    const invMaxR = 1 / Math.hypot(cx, cy || 1);
    return (i, x, y) => {
      let iB = i, iR = i;
      if (disp) {
        const dx = x - cx, dy = y - cy;
        const dist = Math.hypot(dx, dy);
        const s = disp * (0.35 + 0.65 * dist * invMaxR);
        const ux = dist > 1e-4 ? dx / dist : 1;
        const uy = dist > 1e-4 ? dy / dist : 0;
        const ox = Math.round(s * ux), oy = Math.round(s * uy);
        const bx = Math.min(Math.max(x + ox, 0), width - 1);
        const by = Math.min(Math.max(y + oy, 0), height - 1);
        const rx = Math.min(Math.max(x - ox, 0), width - 1);
        const ry = Math.min(Math.max(y - oy, 0), height - 1);
        iB = by * width + bx;
        iR = ry * width + rx;
      }
      const dB = arrB[iB], dG = arrG[i], dR = arrR[iR];
      if (dB === NODATA || dG === NODATA || dR === NODATA || (dB === 0 && dG === 0 && dR === 0)) return null;
      out[0] = Math.max((dB + offset) / 1e4, 0);
      out[1] = Math.max((dG + offset) / 1e4, 0);
      out[2] = Math.max((dR + offset) / 1e4, 0);
      return out;
    };
  }

  if (mix.mode === 'indices') {
    const b03 = get('B03'), b04 = get('B04'), b08 = get('B08'), b11 = get('B11');
    return (i) => {
      const d3 = b03[i], d4 = b04[i], d8 = b08[i], d11 = b11[i];
      if (d3 === NODATA || d4 === NODATA || d8 === NODATA || d11 === NODATA || (d3 === 0 && d4 === 0 && d8 === 0)) return null;
      const g = refl(b03, i), r = refl(b04, i), nir = refl(b08, i), sw = refl(b11, i);
      const ndvi = (nir - r) / (nir + r + 1e-5); // vegetation -> Red
      const ndwi = (g - nir) / (g + nir + 1e-5); // water -> Green
      const ndbi = (sw - nir) / (sw + nir + 1e-5); // built-up -> Blue
      // Map [-0.15, 1] -> [0, 0.55]; bright features push into HDR headroom via Gain
      out[2] = Math.max((ndvi + 0.15) / 1.15, 0) * 0.55;
      out[1] = Math.max((ndwi + 0.15) / 1.15, 0) * 0.55;
      out[0] = Math.max((ndbi + 0.15) / 1.15, 0) * 0.55;
      return out;
    };
  }

  if (mix.mode === 'cyberpunk') {
    const b03 = get('B03'), b08 = get('B08'), b11 = get('B11');
    return (i, x, y) => {
      const d3 = b03[i], d8 = b08[i], d11 = b11[i];
      if (d3 === NODATA || d8 === NODATA || d11 === NODATA || (d3 === 0 && d8 === 0 && d11 === 0)) return null;
      const g = refl(b03, i), nir = refl(b08, i), sw = refl(b11, i);
      // Local 10 m edge magnitude from B08 (NIR)
      const xm = x > 0 ? i - 1 : i, xp = x + 1 < width ? i + 1 : i;
      const ym = y > 0 ? i - width : i, yp = y + 1 < height ? i + width : i;
      const edge = Math.abs(refl(b08, xp) - refl(b08, xm)) + Math.abs(refl(b08, yp) - refl(b08, ym));
      const val = (nir * 1.1 + edge * 2.0 + g * 0.25) * 0.55;
      const ndwi = (g - nir) / (g + nir + 1e-5);
      const swirRatio = (sw - nir) / (sw + nir + 1e-5);
      const t = 0.5 + 0.55 * ndwi - 0.35 * swirRatio;
      // Neon cosine palette: cyan / magenta / electric blue-violet
      out[2] = (0.5 + 0.5 * Math.cos(TAU * (t + 0.00))) * val;
      out[1] = (0.5 + 0.5 * Math.cos(TAU * (t + 0.33))) * val;
      out[0] = (0.5 + 0.5 * Math.cos(TAU * (t + 0.67))) * val;
      return out;
    };
  }

  // Minimalist Duotone (charcoal-navy to warm HDR gold)
  const b03 = get('B03'), b04 = get('B04'), b08 = get('B08'), b11 = get('B11');
  return (i) => {
    const d3 = b03[i], d4 = b04[i], d8 = b08[i], d11 = b11[i];
    if (d3 === NODATA || d4 === NODATA || d8 === NODATA || d11 === NODATA || (d3 === 0 && d4 === 0 && d8 === 0)) return null;
    const lum = (0.5 * refl(b08, i) + 0.3 * refl(b04, i) + 0.2 * refl(b03, i)) * 1.15;
    const nir = refl(b08, i), sw = refl(b11, i);
    const idx = (nir - sw) / (nir + sw + 1e-5);
    const u = 1 / (1 + Math.exp(-6 * (idx - 0.05)));
    out[2] = (0.14 * (1 - u) + 1.05 * u) * lum; // R
    out[1] = (0.17 * (1 - u) + 0.78 * u) * lum; // G
    out[0] = (0.24 * (1 - u) + 0.32 * u) * lum; // B
    return out;
  };
}

/** 10 m high-pass detail multiplier from B08 using a 9-tap stride-2 neighbourhood (zero extra RAM). */
function panDetail(pan, i, x, y, width, height, offset, strength) {
  const c = Math.max((pan[i] + offset) / 1e4, 0);
  const x0 = Math.max(x - 2, 0), x2 = Math.min(x + 2, width - 1);
  const y0 = Math.max(y - 2, 0) * width, y1 = y * width, y2 = Math.min(y + 2, height - 1) * width;
  const low = (
    pan[y0 + x0] + pan[y0 + x] + pan[y0 + x2] +
    pan[y1 + x0] + pan[y1 + x] + pan[y1 + x2] +
    pan[y2 + x0] + pan[y2 + x] + pan[y2 + x2]
  ) / 9;
  const lowR = Math.max((low + offset) / 1e4, 0.015);
  const ratio = Math.min(Math.max(c / lowR, 0.45), 2.1);
  return 1 + strength * (ratio - 1);
}

/** Compute per-channel [lo, invSpan] for an N% linear histogram stretch (preserving HDR headroom > hi). */
function computeStretch(samplePx, width, height, pct) {
  const n = width * height;
  const step = Math.max(1, Math.floor(n / 180000));
  const sB = [], sG = [], sR = [];
  for (let i = 0; i < n; i += step) {
    const x = i % width, y = (i / width) | 0;
    const rgb = samplePx(i, x, y);
    if (!rgb) continue;
    sB.push(rgb[0]); sG.push(rgb[1]); sR.push(rgb[2]);
  }
  if (sB.length < 16) return null;
  const bounds = [sB, sG, sR].map((arr) => {
    arr.sort((a, b) => a - b);
    const lo = arr[Math.floor(arr.length * (pct / 100))];
    const hi = arr[Math.min(arr.length - 1, Math.floor(arr.length * (1 - pct / 100)))];
    return [lo, 0.4 / Math.max(hi - lo, 1e-4)];
  });
  return bounds; // [[loB, scaleB], [loG, scaleG], [loR, scaleR]]
}

/**
 * @param bands [B02, B03, B04] typed arrays OR named band map { B01, B02, ... } (each width*height DN)
 * @returns {hdr: Uint16Array (interleaved RGB, PQ), sdr: Uint8ClampedArray|null (RGBA), stats}
 */
export function render(bands, width, height, params = {}) {
  const p = { ...DEFAULTS, ...params };
  const byName = toBandMap(bands, p.bandNames);
  const T = p.matrix, W = p.weights, sat = p.saturation;
  // the shoulder needs knee < peak; keep a little room so its slope stays sane
  const knee = Math.min(p.knee ?? p.white, p.peak * 0.9);
  const refBand = byName.B02 ?? Object.values(byName)[0];
  const offset = p.offset ?? guessOffset(refBand);
  const a = Math.log(p.peak / knee);
  const n = width * height;
  const hdr = new Uint16Array(n * 3);
  const sdr = p.includeSdr ? new Uint8ClampedArray(n * 4) : null;
  let maxNits = 0;
  let sumNits = 0;
  let valid = 0;

  const samplePx = makeSampler(byName, width, height, p, offset);
  const panBand = p.pansharpen > 0 ? (byName.B08 ?? byName.B03 ?? refBand) : null;
  const stretchBounds = p.stretch > 0 ? computeStretch(samplePx, width, height, p.stretch) : null;
  const loB = stretchBounds ? stretchBounds[0][0] : 0;
  const scB = stretchBounds ? stretchBounds[0][1] : 1;
  const loG = stretchBounds ? stretchBounds[1][0] : 0;
  const scG = stretchBounds ? stretchBounds[1][1] : 1;
  const loR = stretchBounds ? stretchBounds[2][0] : 0;
  const scR = stretchBounds ? stretchBounds[2][1] : 1;

  const progressStep = p.onProgress ? Math.max(1, Math.floor(height / 20)) : 0;

  for (let y = 0, i = 0; y < height; y++) {
    if (progressStep && (y % progressStep === 0)) p.onProgress(y / height);
    for (let x = 0; x < width; x++, i++) {
      if (sdr) sdr[4 * i + 3] = 255;
      const rgb = samplePx(i, x, y);
      if (!rgb) continue; // leaves black (PQ 0)

      let cB = rgb[0], cG = rgb[1], cR = rgb[2];
      if (stretchBounds) {
        cB = Math.max(cB - loB, 0) * scB;
        cG = Math.max(cG - loG, 0) * scG;
        cR = Math.max(cR - loR, 0) * scR;
      }
      if (panBand) {
        const sharp = panDetail(panBand, i, x, y, width, height, offset, p.pansharpen);
        cB *= sharp; cG *= sharp; cR *= sharp;
      }
      const r2 = cB * W[0];
      const r3 = cG * W[1];
      const r4 = cR * W[2];
      // weighted channels -> XYZ, times gain
      let X = (T[0][0] * r2 + T[0][1] * r3 + T[0][2] * r4) * p.gain;
      let Y = (T[1][0] * r2 + T[1][1] * r3 + T[1][2] * r4) * p.gain;
      let Z = (T[2][0] * r2 + T[2][1] * r3 + T[2][2] * r4) * p.gain;
      // look curve: L' = L^gamma in CIELAB, unclipped
      const fx = labF(X / XN), fy0 = labF(Y), fz = labF(Z / ZN);
      let L = (116 * fy0 - 16) / 100;
      const la = 500 * (fx - fy0) * sat;
      const lb = 200 * (fy0 - fz) * sat;
      L = Math.sign(L) * Math.pow(Math.abs(L), p.gamma);
      const fy = (100 * L + 16) / 116;
      X = labFinv(fy + la / 500) * XN;
      Y = labFinv(fy);
      Z = labFinv(fy - lb / 200) * ZN;

      // SDR preview: same look, clipped
      if (sdr) {
        sdr[4 * i] = 255 * srgb(XYZ_TO_SRGB[0][0] * X + XYZ_TO_SRGB[0][1] * Y + XYZ_TO_SRGB[0][2] * Z) + 0.5;
        sdr[4 * i + 1] = 255 * srgb(XYZ_TO_SRGB[1][0] * X + XYZ_TO_SRGB[1][1] * Y + XYZ_TO_SRGB[1][2] * Z) + 0.5;
        sdr[4 * i + 2] = 255 * srgb(XYZ_TO_SRGB[2][0] * X + XYZ_TO_SRGB[2][1] * Y + XYZ_TO_SRGB[2][2] * Z) + 0.5;
      }

      // HDR: absolute nits, log-space shoulder on luminance, hue-preserving
      const yNits = Y * p.white;
      let s = 1;
      if (yNits > knee) s = (knee * Math.exp(a * (1 - Math.exp(-Math.log(yNits / knee) / a)))) / yNits;
      const k = p.white * s;
      X *= k; Y *= k; Z *= k;
      const lum = Y;
      if (lum > maxNits) maxNits = lum;
      sumNits += lum;
      valid++;
      for (let c = 0; c < 3; c++) {
        const v = XYZ_TO_2020[c][0] * X + XYZ_TO_2020[c][1] * Y + XYZ_TO_2020[c][2] * Z;
        hdr[3 * i + c] = Math.round(pq(v) * 65535);
      }
    }
  }
  p.onProgress?.(1);
  return {
    hdr,
    sdr,
    stats: { offset, maxNits, meanNits: valid ? sumNits / valid : 0, nodata: 1 - valid / n },
  };
}
