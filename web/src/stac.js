// Find Sentinel-2 acquisitions over the frame with the CDSE STAC API (open, CORS *, no login).
const STAC = 'https://stac.dataspace.copernicus.eu/v1/search';
export const STAC_COLLECTION = { L1C: 'sentinel-2-l1c', L2A: 'sentinel-2-l2a' };

const DAY = 86400e3;
export const addDays = (date, n) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);

/**
 * Previous or next acquisition day with any coverage of the frame, strictly before/after `date`.
 * @param frame ring of [lon, lat] corners (closed or not)
 * @returns {Promise<Acquisition|null>}
 */
export async function findAcquisition(level, frame, date, direction) {
  // No open "../x" intervals: CDSE's web firewall rejects "../" (as path traversal) with an
  // HTML page without CORS headers. Sentinel-2A started acquiring in June 2015.
  const FIRST = '2015-06-01', LAST = addDays(new Date().toISOString().slice(0, 10), 1);
  // Searches spanning years take 5-10 s, so widen the window step by step.
  for (const days of [45, 400, Infinity]) {
    const [from, to] = direction < 0
      ? [days === Infinity ? FIRST : addDays(date, -days), date]
      : [addDays(date, 1), days === Infinity ? LAST : addDays(date, 1 + days)];
    if (from >= to) continue;
    // a day over a frame rarely has more than ~6 items, so 100 covers well over 10 days
    const items = await search(level, frame, `${from}T00:00:00Z/${to}T00:00:00Z`, direction < 0 ? 'desc' : 'asc', 100);
    for (const day of groupByDay(items)) {
      const acq = summarise(day, frame);
      if (acq.coverage > 0) return acq;
    }
    if (items.length === 100) return null; // 100 items without coverage: give up rather than page
  }
  return null;
}

/** Coverage and cloud info for one day; `coverage` is 0 if nothing intersects the frame. */
export async function describeDay(level, frame, date) {
  const items = await search(level, frame, `${date}T00:00:00Z/${date}T23:59:59Z`, 'asc', 50);
  return summarise({ date, items }, frame);
}

// CDSE's firewall rate-limits STAC (~7 requests in a burst, then 429 with Retry-After: 2). The
// 429 has no CORS headers, so the browser only reports "Failed to fetch". Hence: one request at a
// time, a minimum gap between them, and retries on network errors.
const GAP_MS = 350;
let queue = Promise.resolve();
let last = 0;
function throttled(fn) {
  const run = queue.then(async () => {
    const wait = last + GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try { return await fn(); } finally { last = Date.now(); }
  });
  queue = run.catch(() => {});
  return run;
}

async function search(level, frame, datetime, direction, limit) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await throttled(() => searchOnce(level, frame, datetime, direction, limit));
    } catch (e) {
      if (!(e instanceof TypeError) || attempt === 3) throw e; // TypeError: network/CORS failure
      await new Promise((r) => setTimeout(r, 2500 * attempt));
    }
  }
}

async function searchOnce(level, frame, datetime, direction, limit) {
  const ring = closeRing(frame);
  const res = await fetch(STAC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      collections: [STAC_COLLECTION[level]],
      intersects: { type: 'Polygon', coordinates: [ring] },
      datetime,
      limit,
      sortby: [{ field: 'properties.datetime', direction }],
      fields: {
        include: ['id', 'geometry', 'properties.datetime', 'properties.eo:cloud_cover', 'properties.platform'],
        exclude: ['assets', 'links'],
      },
    }),
  });
  if (!res.ok) throw new Error(`STAC search failed: ${res.status} ${await res.text()}`);
  return (await res.json()).features;
}

function groupByDay(items) {
  const days = [];
  for (const item of items) {
    const date = item.properties.datetime.slice(0, 10);
    if (days.at(-1)?.date !== date) days.push({ date, items: [] });
    days.at(-1).items.push(item);
  }
  return days;
}

/**
 * @typedef {{date: string, coverage: number, cloud: number|null, items: object[], platforms: string[]}} Acquisition
 * coverage: fraction of the frame covered by any item footprint (sampled on a grid);
 * cloud: mean eo:cloud_cover (percent) of the items, weighted by how much of the frame each covers.
 */
function summarise({ date, items }, frame) {
  const pts = samplePoints(frame, 24, 14);
  let covered = 0, cloudSum = 0, cloudW = 0;
  const hits = items.map(() => 0);
  for (const p of pts) {
    let any = false;
    items.forEach((item, i) => {
      if (inGeometry(p, item.geometry)) { hits[i]++; any = true; }
    });
    if (any) covered++;
  }
  items.forEach((item, i) => {
    const cc = item.properties['eo:cloud_cover'];
    if (cc != null && hits[i]) { cloudSum += cc * hits[i]; cloudW += hits[i]; }
  });
  return {
    date,
    coverage: covered / pts.length,
    cloud: cloudW ? cloudSum / cloudW : null,
    items,
    platforms: [...new Set(items.map((i) => i.properties.platform))],
  };
}

function closeRing(ring) {
  const [a, b] = [ring[0], ring.at(-1)];
  return a[0] === b[0] && a[1] === b[1] ? ring : [...ring, a];
}

// Bilinear grid over the quad (corners in order SW, SE, NE, NW), cell centres.
function samplePoints(frame, nx, ny) {
  const [sw, se, ne, nw] = frame;
  const pts = [];
  for (let j = 0; j < ny; j++) {
    const v = (j + 0.5) / ny;
    for (let i = 0; i < nx; i++) {
      const u = (i + 0.5) / nx;
      pts.push([0, 1].map((k) =>
        (1 - v) * ((1 - u) * sw[k] + u * se[k]) + v * ((1 - u) * nw[k] + u * ne[k])));
    }
  }
  return pts;
}

function inGeometry(p, g) {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.some((rings) => inRing(p, rings[0]) && !rings.slice(1).some((h) => inRing(p, h)));
}

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
