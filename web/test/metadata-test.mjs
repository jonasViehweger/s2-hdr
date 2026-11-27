// Encode a crop of a GeoTIFF to JXL with Exif + XMP metadata, then inspect it with exiftool,
// jxlinfo and djxl (if installed). Usage: node test/metadata-test.mjs [tif] [out.jxl]
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { readBands } from '../src/tiff.js';
import { render, resolveLook, PRESETS } from '../src/pipeline.js';
import { encodeJxlPq16 } from '../src/jxl.js';
import { buildExif, buildXmp } from '../src/metadata.js';
import { describeDay } from '../src/stac.js';
import { utmBbox, BACKEND } from '../src/openeo.js';

const [tif = '../data/keys_2019-12-12.tif', out = '/tmp/s2-hdr-metadata-test.jxl'] = process.argv.slice(2);
const wasm = new URL('../src/wasm/jxl_enc.wasm', import.meta.url);

const b = readFileSync(tif);
const full = await readBands(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
const W = 640, H = 360; // top-left crop keeps it fast
const bands = full.bands.slice(0, 3).map((band) => {
  const o = new band.constructor(W * H);
  for (let y = 0; y < H; y++) o.set(band.subarray(y * full.width, y * full.width + W), y * W);
  return o;
});

const lat = 25.15989, lon = -80.59605, date = '2019-12-12';
const corners = [[-80.97, 24.97], [-80.22, 24.97], [-80.22, 25.35], [-80.97, 25.35]];
const acq = await describeDay('L1C', corners, date);
const params = resolveLook(PRESETS.natural);
const info = {
  level: 'L1C',
  sensingTime: acq.items.map((i) => i.properties.datetime).sort()[0],
  platforms: acq.platforms,
  products: acq.items.map((i) => i.id),
  lat, lon,
  bbox: utmBbox(lon, lat, 38400, 21600),
  width: 3840, height: 2160, metresPerPixel: 10,
  look: 'natural', params, backend: BACKEND,
};

const { hdr } = render(bands, W, H, params);
const jxl = await encodeJxlPq16(hdr, W, H, { distance: 1, effort: 3, exif: buildExif(info), xmp: buildXmp(info) },
  { locateFile: () => wasm.pathname });
writeFileSync(out, jxl);
console.log(`wrote ${out} (${jxl.length} bytes)`);

const run = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8' }); } catch (e) { return `${cmd} failed: ${e.message}`; }
};
console.log(run('jxlinfo', [out]));
console.log(run('exiftool', ['-a', '-G1', '-s', '-Exif:all', '-XMP:all', '-Composite:GPSPosition', out]));
console.log(run('djxl', [out, '/tmp/s2-hdr-metadata-test.png']));
