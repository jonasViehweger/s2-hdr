import { fromArrayBuffer } from 'geotiff';

/**
 * Read all bands of a GeoTIFF as separate typed arrays.
 *
 * Quirks of openEO's (CDSE) GTiff output, which is a big-endian BigTIFF:
 * - geotiff.js 3.x mis-reads its 64-bit tile offsets, so we pin geotiff 2.1.x.
 * - BitsPerSample/SampleFormat hold a single value for all bands (accepted by libtiff/GDAL),
 *   but geotiff.js indexes them per band and gets `undefined` for bands 2+.
 *   Expand them to one value per band before reading.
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
export async function loadPieces(pieces, width, height, bandNames = null) {
  if (pieces.length === 1 && pieces[0].x === 0 && pieces[0].y === 0) {
    const r = await readBands(pieces[0].tif);
    if (r.width !== width || r.height !== height) throw new Error(`expected ${width}x${height}, got ${r.width}x${r.height}`);
    return { bands: r.bands, bandNames, width, height };
  }
  let bands = null;
  for (const p of pieces) {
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
  }
  return { bands, bandNames, width, height };
}
