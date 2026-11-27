// Stitching of export pieces (openeosh caps one request at 2500x2500 px).
// Usage: node test/stitch-test.mjs full.tif left.tif right.tif  (left/right = halves of full)
import { readFileSync } from 'node:fs';
import { readBands, loadPieces } from '../src/tiff.js';
import { splitPieces } from '../src/openeo.js';

const buf = (f) => { const b = readFileSync(f); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const [full, left, right] = process.argv.slice(2);
const ref = await readBands(buf(full));
const { width: w, height: h } = ref;
const half = Math.floor(w / 2);
const got = await loadPieces([
  { x: 0, y: 0, width: half, height: h, tif: buf(left) },
  { x: half, y: 0, width: w - half, height: h, tif: buf(right) },
], w, h);
const same = [0, 1, 2].every((c) => got.bands[c].every((v, i) => v === ref.bands[c][i]));
console.log(`${w}x${h}`, got.bands[0].constructor.name, same ? 'stitched == full ✓' : 'MISMATCH ✗');
console.log('splitPieces(3840, 2160):', JSON.stringify(splitPieces(3840, 2160)));
console.log('splitPieces(2160, 3840):', JSON.stringify(splitPieces(2160, 3840)));
console.log('splitPieces(1280, 720):', JSON.stringify(splitPieces(1280, 720)));
process.exit(same ? 0 : 1);
