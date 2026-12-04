// openEO on CDSE from the browser: map tiles and raw bands.
// Everything goes through the Sentinel Hub based openEO backend (openeosh), like Copernicus Browser:
// map tiles are synchronous /result requests rendered with its `true_color` process; the bands for
// preview/export are uint16 GeoTIFFs. openeosh specifics we rely on:
// - `spatial_extent` accepts `width`/`height` (output pixels), which is how we resample;
//   it has no `resample_spatial`.
// - data is reflectance (0..1, harmonised; no L2A -1000 offset), so we scale by 1e4 for uint16.
// - one /result request may be at most 2500x2500 px, so large exports are fetched in pieces.
// - collection ids are Sentinel Hub style (`sentinel-2-l1c`), as used by Copernicus Browser.
import { OpenEO } from '@openeo/js-client';
import proj4 from 'proj4';
import { validateTiff } from './tiff.js';

export const BACKEND = 'https://openeosh.dataspace.copernicus.eu';
export const COLLECTION = { L1C: 'sentinel-2-l1c', L2A: 'sentinel-2-l2a' };
export const MAX_REQUEST_PX = 2500;

// Login lives in auth.js (device flow).

/** Dev/test only: use an existing OIDC access token (e.g. from the Python client). */
export async function sessionFromToken(token) {
  const con = await OpenEO.connect(BACKEND);
  con.setAuthToken('oidc', 'CDSE', token);
  // openeosh has no GET /me; take the name from the JWT
  let user = 'token user';
  try {
    const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(b64));
    user = claims.name ?? claims.email ?? user;
  } catch { /* opaque token */ }
  return { con, user };
}

/** POST /result with a raw process graph; resolves to a Blob, throws with the backend's message. */
export async function computeResult(con, processGraph, signal) {
  const token = con.authProvider?.getToken();
  if (!token) throw new Error('not logged in');
  const res = await fetch(`${con.getBaseUrl()}/result`, {
    method: 'POST',
    signal,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ process: { process_graph: processGraph } }),
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      const body = await res.json();
      msg = body.message ?? body.error?.message ?? JSON.stringify(body);
      if (body.code) msg = `${body.code}: ${msg}`;
    } catch { /* not JSON */ }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  const blob = await res.blob();
  const expectedLen = Number(res.headers.get('content-length'));
  if (expectedLen > 0 && blob.size !== expectedLen) {
    const err = new Error(`Truncated openEO response (${blob.size}/${expectedLen} bytes)`);
    err.retryable = true;
    throw err;
  }
  return blob;
}

const dayExtent = (date) => [`${date}T00:00:00Z`, `${date}T23:59:59Z`];

// Copernicus Browser's TRUE_COLOR layers (src/assets/cache/processGraphs in eu-cdse/copernicus-browser)
const TRUE_COLOR = {
  L1C: { maxR: 3, midR: 0.13, sat: 1.3, gamma: 2.3, gOff: 0.01, ray: [0.013, 0.024, 0.041] },
  L2A: { maxR: 3, midR: 0.13, sat: 1.2, gamma: 1.8, gOff: 0.01 },
};

/** 8-bit true colour map tile for an EPSG:3857 extent [minx, miny, maxx, maxy]. */
export function mapTileGraph(level, date, extent, size) {
  const [west, south, east, north] = extent;
  return {
    load: {
      process_id: 'load_collection',
      arguments: {
        id: COLLECTION[level],
        spatial_extent: { west, south, east, north, crs: 'EPSG:3857', width: size, height: size },
        temporal_extent: dayExtent(date),
        bands: ['B04', 'B03', 'B02'],
        upsampling: 'BILINEAR',
        downsampling: 'NEAREST',
      },
    },
    tc: {
      process_id: 'true_color',
      arguments: { data: { from_node: 'load' }, ...TRUE_COLOR[level], red: 'B04', green: 'B03', blue: 'B02' },
    },
    save: { process_id: 'save_result', arguments: { data: { from_node: 'tc' }, format: 'webp' }, result: true },
  };
}

/** uint16 GeoTIFF of selected Sentinel-2 bands (reflectance * 1e4) for a UTM bbox, resampled to width x height. */
export function bandsGraph(level, date, bbox, width, height, bands = ['B02', 'B03', 'B04']) {
  return {
    load: {
      process_id: 'load_collection',
      arguments: {
        id: COLLECTION[level],
        spatial_extent: { ...bbox, width, height },
        temporal_extent: dayExtent(date),
        bands,
        upsampling: 'BILINEAR',
        downsampling: 'BILINEAR',
      },
    },
    scale: {
      process_id: 'apply',
      arguments: {
        data: { from_node: 'load' },
        process: {
          process_graph: {
            m: { process_id: 'multiply', arguments: { x: { from_parameter: 'x' }, y: 10000 }, result: true },
          },
        },
      },
    },
    save: {
      process_id: 'save_result',
      arguments: { data: { from_node: 'scale' }, format: 'GTiff', options: { datatype: 'uint16' } },
      result: true,
    },
  };
}

/** Bbox in the local UTM zone of size widthM x heightM metres, centred on lon/lat. */
export function utmBbox(lon, lat, widthM, heightM) {
  const zone = Math.floor((lon + 180) / 6) + 1;
  const epsg = (lat >= 0 ? 32600 : 32700) + zone;
  const def = `+proj=utm +zone=${zone}${lat < 0 ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`;
  const [x, y] = proj4('EPSG:4326', def, [lon, lat]);
  const r = (v) => Math.round(v * 100) / 100;
  return { west: r(x - widthM / 2), south: r(y - heightM / 2), east: r(x + widthM / 2), north: r(y + heightM / 2), crs: `EPSG:${epsg}` };
}

/** Split width x height into a grid of pieces no larger than MAX_REQUEST_PX on either side. */
export function splitPieces(width, height, max = MAX_REQUEST_PX) {
  const cols = Math.ceil(width / max), rows = Math.ceil(height / max);
  const edges = (n, parts) => Array.from({ length: parts + 1 }, (_, i) => Math.round((i * n) / parts));
  const xs = edges(width, cols), ys = edges(height, rows);
  const pieces = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      pieces.push({ x: xs[c], y: ys[r], width: xs[c + 1] - xs[c], height: ys[r + 1] - ys[r] });
    }
  }
  return pieces;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

async function fetchPieceWithRetry(con, graph, piece, index, total, signal, onEvent, retries = 3) {
  for (let attempt = 1; ; attempt++) {
    const t0 = performance.now();
    onEvent?.({ type: 'piece-start', index, total, attempt, width: piece.width, height: piece.height });
    try {
      const blob = await computeResult(con, graph, signal);
      const buf = await blob.arrayBuffer();
      const tiff = await validateTiff(buf, piece.width, piece.height);
      onEvent?.({
        type: 'piece-done', index, total, attempt, bytes: buf.byteLength, ms: Math.round(performance.now() - t0), tiff,
      });
      return buf;
    } catch (e) {
      const transient = e.retryable || e.status === 429 || (e.status >= 502 && e.status <= 504);
      if (!transient || attempt > retries || signal?.aborted) {
        onEvent?.({ type: 'piece-error', index, total, attempt, status: e.status, reason: e.message });
        throw e;
      }
      const delayMs = 1500 * 2 ** (attempt - 1);
      onEvent?.({ type: 'piece-retry', index, total, attempt, status: e.status, reason: e.message, delayMs });
      await sleep(delayMs, signal);
    }
  }
}

/**
 * Fetch the requested bands for `frame` ({lon, lat, widthM, heightM}) at width x height px, in pieces.
 * Concurrency is capped (default 2) so 6K multi-piece exports don't trip CDSE rate limits, and
 * truncated GeoTIFF pieces are automatically validated and retried.
 * @returns {Promise<{pieces: {x, y, width, height, tif: ArrayBuffer}[], bbox, bands: string[]}>}
 */
export async function fetchBands(con, {
  level, date, frame, width, height, bands = ['B02', 'B03', 'B04'], concurrency = 2, onProgress, onEvent, signal,
}) {
  const bbox = utmBbox(frame.lon, frame.lat, frame.widthM, frame.heightM);
  const resX = (bbox.east - bbox.west) / width, resY = (bbox.north - bbox.south) / height;
  const pieces = splitPieces(width, height);
  const out = new Array(pieces.length);
  let next = 0;
  let done = 0;

  async function worker() {
    while (next < pieces.length) {
      const idx = next++;
      const p = pieces[idx];
      // pixel rows go north -> south
      const pb = {
        west: bbox.west + p.x * resX,
        east: bbox.west + (p.x + p.width) * resX,
        north: bbox.north - p.y * resY,
        south: bbox.north - (p.y + p.height) * resY,
        crs: bbox.crs,
      };
      const tif = await fetchPieceWithRetry(
        con, bandsGraph(level, date, pb, p.width, p.height, bands), p, idx, pieces.length, signal, onEvent,
      );
      out[idx] = { ...p, tif };
      onProgress?.(++done, pieces.length);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, pieces.length) }, worker));
  return { pieces: out, bbox, bands };
}
