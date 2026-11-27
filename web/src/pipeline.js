// Sentinel-2 B02/B03/B04 -> HDR (Rec.2020 primaries, PQ). Port of render.py; keep the two in sync.
// Pure functions, no DOM: runs in a Web Worker and in Node (test/node-test.mjs).
// Colour mappings and look presets live in looks.json (shared with render.py).
import LOOKS from './looks.json' with { type: 'json' };

export const COLOURS = LOOKS.colours;
export const PRESETS = LOOKS.looks;

/**
 * Full render parameters for a look preset.
 * balance: extra per-band gain [B02, B03, B04] on top of the mapping's weights (UI "band balance").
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
export function guessOffset(b02) {
  const step = Math.max(1, Math.floor(b02.length / 200000));
  const sample = [];
  for (let i = 0; i < b02.length; i += step) if (b02[i] !== NODATA && b02[i] !== 0) sample.push(b02[i]);
  if (!sample.length) return 0;
  sample.sort((a, b) => a - b);
  return sample[Math.floor(sample.length * 0.01)] > 1000 ? -1000 : 0;
}

/**
 * @param bands [B02, B03, B04] typed arrays (DN), each width*height
 * @returns {hdr: Uint16Array (interleaved RGB, PQ), sdr: Uint8ClampedArray (RGBA), stats}
 */
export function render(bands, width, height, params = {}) {
  const p = { ...DEFAULTS, ...params };
  const T = p.matrix, W = p.weights, sat = p.saturation;
  // the shoulder needs knee < peak; keep a little room so its slope stays sane
  const knee = Math.min(p.knee ?? p.white, p.peak * 0.9);
  const offset = p.offset ?? guessOffset(bands[0]);
  const a = Math.log(p.peak / knee);
  const [b2, b3, b4] = bands;
  const n = width * height;
  const hdr = new Uint16Array(n * 3);
  const sdr = new Uint8ClampedArray(n * 4);
  let maxNits = 0;
  let sumNits = 0;
  let valid = 0;

  for (let i = 0; i < n; i++) {
    const d2 = b2[i], d3 = b3[i], d4 = b4[i];
    sdr[4 * i + 3] = 255;
    if (d2 === NODATA || d3 === NODATA || d4 === NODATA || (d2 === 0 && d3 === 0 && d4 === 0)) {
      continue; // leaves black (PQ 0)
    }
    // clamp: negative surface reflectance (over-corrected dark water) is unphysical
    const r2 = Math.max((d2 + offset) / 1e4, 0) * W[0];
    const r3 = Math.max((d3 + offset) / 1e4, 0) * W[1];
    const r4 = Math.max((d4 + offset) / 1e4, 0) * W[2];
    // weighted reflectance -> XYZ, times gain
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
    sdr[4 * i] = 255 * srgb(XYZ_TO_SRGB[0][0] * X + XYZ_TO_SRGB[0][1] * Y + XYZ_TO_SRGB[0][2] * Z) + 0.5;
    sdr[4 * i + 1] = 255 * srgb(XYZ_TO_SRGB[1][0] * X + XYZ_TO_SRGB[1][1] * Y + XYZ_TO_SRGB[1][2] * Z) + 0.5;
    sdr[4 * i + 2] = 255 * srgb(XYZ_TO_SRGB[2][0] * X + XYZ_TO_SRGB[2][1] * Y + XYZ_TO_SRGB[2][2] * Z) + 0.5;

    // HDR: absolute nits, log-space shoulder on luminance, hue-preserving
    const y = Y * p.white;
    let s = 1;
    if (y > knee) s = (knee * Math.exp(a * (1 - Math.exp(-Math.log(y / knee) / a)))) / y;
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
  return {
    hdr,
    sdr,
    stats: { offset, maxNits, meanNits: valid ? sumNits / valid : 0, nodata: 1 - valid / n },
  };
}
