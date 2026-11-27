// 16-bit RGB PNG with a cICP chunk (Rec.2020 + PQ), using the browser's native deflate.
// Chromium renders such PNGs as HDR, so this is a codec-free HDR preview.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export async function encodePngPq16(rgb16, width, height) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr.set([16, 2, 0, 0, 0], 8); // 16-bit, truecolour
  // cICP: primaries 9 (BT.2020), transfer 16 (PQ), matrix 0 (RGB), full range
  const cicp = new Uint8Array([9, 16, 0, 1]);

  const stride = 1 + width * 6;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride; // filter byte 0 = None
    for (let x = 0; x < width * 3; x++) {
      const v = rgb16[y * width * 3 + x];
      raw[row + 1 + 2 * x] = v >> 8;
      raw[row + 2 + 2 * x] = v & 0xff;
    }
  }
  const idat = new Uint8Array(
    await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer(),
  );
  return new Blob(
    [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('cICP', cicp),
     chunk('IDAT', idat), chunk('IEND', new Uint8Array())],
    { type: 'image/png' },
  );
}
