import { fromArrayBuffer, addDecoder, BaseDecoder } from 'geotiff';
import { Inflate } from 'pako';

const Z_BUF_ERROR = -5;

function concatChunks(chunks, totalBytes) {
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out.buffer;
}

/**
 * Robust Deflate decoder for geotiff.js:
 * - Handles sparse/empty TIFF tiles or strips (byteLength === 0) without pako throwing "buffer error".
 * - Recovers full decompressed scanlines if a tile omits the trailing zlib Adler32 checksum.
 * - Throws descriptive Errors instead of pako's raw string exceptions.
 */
class SafeDeflateDecoder extends BaseDecoder {
  constructor(fileDirectory) {
    super();
    this.fd = fileDirectory;
  }

  expectedBytes() {
    const fd = this.fd;
    const isTiled = !fd.StripOffsets;
    const w = isTiled ? fd.TileWidth : fd.ImageWidth;
    const h = isTiled ? fd.TileLength : Math.min(fd.RowsPerStrip || fd.ImageLength, fd.ImageLength);
    const samples = (fd.PlanarConfiguration || 1) === 2 ? 1 : (fd.SamplesPerPixel || 1);
    const bps = Array.isArray(fd.BitsPerSample) || ArrayBuffer.isView(fd.BitsPerSample)
      ? fd.BitsPerSample[0]
      : (fd.BitsPerSample || 16);
    return w * h * samples * Math.ceil(bps / 8);
  }

  rowBytes() {
    const fd = this.fd;
    const isTiled = !fd.StripOffsets;
    const w = isTiled ? fd.TileWidth : fd.ImageWidth;
    const samples = (fd.PlanarConfiguration || 1) === 2 ? 1 : (fd.SamplesPerPixel || 1);
    const bps = Array.isArray(fd.BitsPerSample) || ArrayBuffer.isView(fd.BitsPerSample)
      ? fd.BitsPerSample[0]
      : (fd.BitsPerSample || 16);
    return w * samples * Math.ceil(bps / 8);
  }

  decodeBlock(buffer) {
    const expected = this.expectedBytes();
    if (!buffer || buffer.byteLength === 0) {
      return new ArrayBuffer(expected);
    }
    const bytes = new Uint8Array(buffer);
    const chunks = [];
    let produced = 0;
    const inflator = new Inflate();
    inflator.onData = (chunk) => {
      chunks.push(chunk);
      produced += chunk.byteLength;
    };
    inflator.push(bytes, true);
    if (!inflator.err) {
      return concatChunks(chunks, produced);
    }
    // Some TIFF encoders omit the trailing 4-byte zlib checksum; if all scanlines arrived, keep them.
    const row = this.rowBytes();
    if (inflator.err === Z_BUF_ERROR && produced > 0 && (produced >= expected || (row > 0 && produced % row === 0))) {
      return concatChunks(chunks, produced);
    }
    const err = new Error(
      `GeoTIFF deflate error: ${inflator.msg || `zlib ${inflator.err}`} (in=${bytes.byteLength}B, out=${produced}/${expected}B)`,
    );
    err.retryable = true;
    throw err;
  }
}

addDecoder([8, 32946], async () => SafeDeflateDecoder);

/**
 * Fast structural validation of a GeoTIFF buffer before decoding: verifies dimensions and that
 * every non-empty tile/strip byte range lies inside the buffer (catches truncated chunked responses).
 */
export async function validateTiff(arrayBuffer, expectedWidth = null, expectedHeight = null) {
  if (!arrayBuffer || arrayBuffer.byteLength < 16) {
    const err = new Error(`Truncated GeoTIFF response (${arrayBuffer?.byteLength ?? 0} bytes)`);
    err.retryable = true;
    throw err;
  }
  const image = await (await fromArrayBuffer(arrayBuffer)).getImage();
  const w = image.getWidth(), h = image.getHeight();
  if ((expectedWidth && w !== expectedWidth) || (expectedHeight && h !== expectedHeight)) {
    const err = new Error(`Unexpected GeoTIFF dimensions: expected ${expectedWidth}x${expectedHeight}, got ${w}x${h}`);
    err.retryable = true;
    throw err;
  }
  const fd = image.fileDirectory;
  const offsets = fd.TileOffsets ?? fd.StripOffsets;
  const counts = fd.TileByteCounts ?? fd.StripByteCounts;
  let sparseBlocks = 0;
  if (offsets && counts) {
    for (let i = 0; i < offsets.length; i++) {
      const len = counts[i] ?? 0;
      if (len === 0) { sparseBlocks++; continue; }
      if (offsets[i] + len > arrayBuffer.byteLength) {
        const err = new Error(
          `Truncated GeoTIFF: block ${i} needs ${offsets[i] + len} bytes, received ${arrayBuffer.byteLength}`,
        );
        err.retryable = true;
        throw err;
      }
    }
  }
  return {
    width: w,
    height: h,
    bytes: arrayBuffer.byteLength,
    samples: image.getSamplesPerPixel(),
    compression: fd.Compression ?? 1,
    planar: fd.PlanarConfiguration ?? 1,
    tiled: !fd.StripOffsets,
    tileWidth: fd.TileWidth ?? w,
    tileHeight: fd.TileLength ?? (fd.RowsPerStrip ?? h),
    blocks: offsets?.length ?? 0,
    sparseBlocks,
  };
}

/**
 * Read all bands of a GeoTIFF as separate typed arrays.
 *
 * Quirks of openEO's (CDSE) GTiff output, which is a big-endian BigTIFF:
 * - geotiff.js 3.x mis-reads its 64-bit tile offsets, so we pin geotiff 2.1.x.
 * - BitsPerSample/SampleFormat hold a single value for all bands (accepted by libtiff/GDAL),
 *   but geotiff.js indexes them per band and gets `undefined` for bands 2+.
 *   Expand them to one value per band before reading.
 * - Sparse/empty deflate tiles (byteCount === 0) crash geotiff's default pako decoder with
 *   "buffer error"; handled by SafeDeflateDecoder above.
 */
export async function readBands(arrayBuffer) {
  const image = await (await fromArrayBuffer(arrayBuffer)).getImage();
  const n = image.getSamplesPerPixel();
  const fd = image.fileDirectory;
  for (const tag of ['BitsPerSample', 'SampleFormat']) {
    if (fd[tag] && fd[tag].length < n) fd[tag] = new Uint16Array(n).fill(fd[tag][0]);
  }
  const bands = await image.readRasters({ interleave: false });
  return { bands, width: image.getWidth(), height: image.getHeight() };
}

/** Decode GeoTIFF pieces ({x, y, width, height, tif}) and stitch all bands into one width x height raster. */
export async function loadPieces(pieces, width, height, bandNames = null, onProgress = null) {
  if (pieces.length === 1 && pieces[0].x === 0 && pieces[0].y === 0) {
    onProgress?.(0, 1);
    const r = await readBands(pieces[0].tif);
    if (r.width !== width || r.height !== height) throw new Error(`expected ${width}x${height}, got ${r.width}x${r.height}`);
    onProgress?.(1, 1);
    return { bands: r.bands, bandNames, width, height };
  }
  let bands = null;
  for (let idx = 0; idx < pieces.length; idx++) {
    const p = pieces[idx];
    onProgress?.(idx, pieces.length);
    const r = await readBands(p.tif);
    if (r.width !== p.width || r.height !== p.height) {
      throw new Error(`piece at ${p.x},${p.y}: expected ${p.width}x${p.height}, got ${r.width}x${r.height}`);
    }
    const nBands = r.bands.length;
    bands ??= r.bands.map((b) => new b.constructor(width * height));
    for (let c = 0; c < nBands; c++) {
      for (let row = 0; row < p.height; row++) {
        bands[c].set(r.bands[c].subarray(row * p.width, (row + 1) * p.width), (p.y + row) * width + p.x);
      }
    }
    onProgress?.(idx + 1, pieces.length);
  }
  return { bands, bandNames, width, height };
}
