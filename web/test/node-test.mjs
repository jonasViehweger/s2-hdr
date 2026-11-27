// Run the browser pipeline (GeoTIFF -> colour -> WASM JXL) in Node and write the outputs,
// so they can be compared against render.py.
// Usage: node test/node-test.mjs ../data/keys_2019-12-12.tif ../out/browser [effort]
import { readFile, writeFile } from 'node:fs/promises';
import { readBands } from '../src/tiff.js';
import { render } from '../src/pipeline.js';
import { encodeJxlPq16 } from '../src/jxl.js';
import { encodePngPq16 } from '../src/png16.js';

const [tifPath = '../data/keys_2019-12-12.tif', outBase = '../out/browser', effort = '7'] = process.argv.slice(2);
const t0 = performance.now();
const buf = await readFile(tifPath);
const { bands, width: w, height: h } = await readBands(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const t1 = performance.now();
const { hdr, stats } = render(bands, w, h);
const t2 = performance.now();
const png = await encodePngPq16(hdr, w, h);
const t3 = performance.now();
const jxl = await encodeJxlPq16(hdr, w, h, { distance: 1, effort: Number(effort) });
const t4 = performance.now();

await writeFile(`${outBase}.png`, Buffer.from(await png.arrayBuffer()));
await writeFile(`${outBase}.jxl`, jxl);
console.log({ w, h, stats });
console.log(`decode ${(t1 - t0).toFixed(0)} ms | pipeline ${(t2 - t1).toFixed(0)} ms | png ${(t3 - t2).toFixed(0)} ms | jxl (effort ${effort}) ${(t4 - t3).toFixed(0)} ms, ${(jxl.length / 1e6).toFixed(2)} MB`);
