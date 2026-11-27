// Thin wrapper around the libjxl WASM build (wasm/jxl/build.sh -> src/wasm/jxl_enc.js).
import createJxlEncoder from './wasm/jxl_enc.js';

let modPromise;
const getModule = (opts) => (modPromise ??= createJxlEncoder(opts));

/**
 * Encode interleaved 16-bit RGB (Rec.2020 primaries, PQ-encoded) to an HDR JPEG XL.
 * @param distance Butteraugli distance (0 = lossless-ish, 1 = visually lossless, cjxl default)
 * @param effort 1 (fast) .. 9 (slow); cjxl default is 7
 * @param exif optional Exif box payload (see metadata.js buildExif)
 * @param xmp optional XMP packet bytes (see metadata.js buildXmp)
 */
export async function encodeJxlPq16(rgb16, width, height, { distance = 1, effort = 7, exif = null, xmp = null } = {}, moduleOpts) {
  const m = await getModule(moduleOpts);
  const copy = (bytes) => {
    if (!bytes?.length) return 0;
    const p = m._malloc(bytes.length);
    m.HEAPU8.set(bytes, p);
    return p;
  };
  const ptr = m._malloc(rgb16.byteLength);
  const exifPtr = copy(exif), xmpPtr = copy(xmp);
  try {
    m.HEAPU16.set(rgb16, ptr >> 1);
    const size = m._jxl_encode_pq16_meta(ptr, width, height, distance, effort,
      exifPtr, exif?.length ?? 0, xmpPtr, xmp?.length ?? 0);
    if (size < 0) throw new Error(`jxl_encode_pq16_meta failed with code ${size}`);
    const out = m.HEAPU8.slice(m._jxl_output(), m._jxl_output() + size);
    m._jxl_free_output();
    return out;
  } finally {
    m._free(ptr);
    if (exifPtr) m._free(exifPtr);
    if (xmpPtr) m._free(xmpPtr);
  }
}
