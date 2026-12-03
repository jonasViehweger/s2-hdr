// Off-main-thread: GeoTIFF decode + stitch, colour pipeline, PNG (cICP) and JXL encode.
// Keeps the decoded bands between messages so slider changes only re-render.
//   {type:'load', id, pieces:[{x,y,width,height,tif}], width, height} -> {type:'loaded', id, ...}
//   {type:'render', id, params, png}  -> {type:'rendered', id, sdr, png?, stats}
//   {type:'export', id, params, jxl}  -> {type:'exported', id, jxl, stats, timings}
// Errors: {type:'error', id, msg}. Progress: {type:'progress', id, msg}.
import { loadPieces } from './tiff.js';
import { render } from './pipeline.js';
import { encodeJxlPq16 } from './jxl.js';
import { encodePngPq16 } from './png16.js';

let state = null; // {bands, bandNames, width, height}

self.onmessage = async ({ data: msg }) => {
  const { id } = msg;
  try {
    if (msg.type === 'load') {
      const t0 = performance.now();
      state = await loadPieces(msg.pieces, msg.width, msg.height, msg.bandNames ?? null);
      self.postMessage({ type: 'loaded', id, width: state.width, height: state.height, ms: performance.now() - t0 });
    } else if (msg.type === 'render') {
      const { hdr, sdr, stats } = render(state.bands, state.width, state.height, { ...msg.params, bandNames: state.bandNames });
      const png = msg.png ? await encodePngPq16(hdr, state.width, state.height) : null;
      self.postMessage({ type: 'rendered', id, width: state.width, height: state.height, sdr, png, stats }, [sdr.buffer]);
    } else if (msg.type === 'export') {
      const t = [performance.now()];
      const { hdr, stats } = render(state.bands, state.width, state.height, {
        ...msg.params, bandNames: state.bandNames, includeSdr: false,
      });
      t.push(performance.now());
      self.postMessage({ type: 'progress', id, msg: 'encoding JXL…' });
      const jxl = await encodeJxlPq16(hdr, state.width, state.height, msg.jxl);
      t.push(performance.now());
      const timings = { 'colour pipeline': t[1] - t[0], 'JXL encode': t[2] - t[1] };
      self.postMessage({ type: 'exported', id, jxl, stats, timings }, [jxl.buffer]);
    }
  } catch (e) {
    self.postMessage({ type: 'error', id, msg: String(e?.stack || e) });
  }
};
