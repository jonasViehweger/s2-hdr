import { sessionFromToken, fetchBands, BACKEND } from './openeo.js';
import { Auth } from './auth.js';
import { buildExif, buildXmp } from './metadata.js';
import { createMap, frameFootprint, MIN_S2_ZOOM } from './map.js';
import { findAcquisition, describeDay, addDays } from './stac.js';
import { ASPECTS, MAX_PIXELS, MAX_SIDE } from './presets.js';
import { ALL_BANDS } from './mixes.js';
import { initLook } from './look-ui.js';

const $ = (id) => document.getElementById(id);
const PREVIEW_MAX_SIDE = 1280; // long side of the uint16 preview fetched on "lock in"
const S2_RES = 10; // m, native resolution of B02/B03/B04

// ---------------------------------------------------------------- state
const hash = new URLSearchParams(location.hash.slice(1));
const state = {
  session: null,
  level: hash.get('level') === 'L2A' ? 'L2A' : 'L1C',
  date: hash.get('date'),
  acq: null, // Acquisition for state.date (stac.js)
  aspect: null,
  size: null, // [w, h]
  footprint: null, // frameFootprint()
  locked: null, // {level, date, footprint, size, preview:[w,h]}
};

const log = (msg) => { $('log').textContent += `${msg}\n`; $('log').scrollTop = 1e9; };
const fmtKm = (m) => (m >= 10000 ? (m / 1000).toFixed(1) : (m / 1000).toFixed(2));

// ---------------------------------------------------------------- map
const [lat0, lon0] = (hash.get('ll') ?? '25.15989,-80.59605').split(',').map(Number);
const mapApi = createMap('map', {
  center: [lon0, lat0],
  zoom: Number(hash.get('z') ?? 11),
  getSession: () => state.session,
  onTileStatus: ({ loading, errors, lastError }) => {
    $('tiles').textContent = [
      loading ? `loading ${loading} tile${loading > 1 ? 's' : ''} from openEO…` : '',
      errors ? `${errors} tile request${errors > 1 ? 's' : ''} failed: ${lastError}` : '',
    ].filter(Boolean).join(' · ');
  },
});
const { map } = mapApi;

// ---------------------------------------------------------------- aspect / size
for (const [name] of ASPECTS) $('aspect').add(new Option(name, name));
$('aspect').value = ASPECTS.find(([, sizes]) => sizes.some(([w, h]) => `${w}x${h}` === hash.get('size')))?.[0] ?? '16:9';
function sizeLabel(w, h) {
  const long = Math.max(w, h);
  const tag = w === 6016 && h === 3384 ? ' · 6K XDR'
    : long >= 6000 ? ' · 6K'
    : long >= 5120 ? ' · 5K'
    : long >= 3840 ? ' · 4K'
    : '';
  return `${w} × ${h}${tag}`;
}
function fillSizes(keep) {
  const sizes = ASPECTS.find(([n]) => n === $('aspect').value)[1];
  $('size').replaceChildren(...sizes.map(([w, h]) => new Option(sizeLabel(w, h), `${w}x${h}`)));
  $('size').value = sizes.some(([w, h]) => `${w}x${h}` === keep) ? keep : `${sizes.at(-1)[0]}x${sizes.at(-1)[1]}`;
}
fillSizes(hash.get('size'));
$('aspect').onchange = () => { fillSizes(); onFrameChange(); };
$('size').onchange = onFrameChange;

/** Largest rectangle of the wallpaper's aspect that fits the map with a margin, in CSS px. */
function framePx() {
  const [w, h] = state.size;
  const box = $('map').getBoundingClientRect();
  const s = Math.min((box.width * 0.86) / w, (box.height * 0.8) / h);
  return { width: Math.round(w * s), height: Math.round(h * s) };
}

function onFrameChange() {
  const [w, h] = $('size').value.split('x').map(Number);
  console.assert(w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_PIXELS);
  state.aspect = $('aspect').value;
  state.size = [w, h];
  const px = framePx();
  Object.assign($('frame').style, { width: `${px.width}px`, height: `${px.height}px` });
  const fp = (state.footprint = frameFootprint(map, px));
  const mpp = fp.widthM / w;
  const zoomOk = mapApi.zoom() >= MIN_S2_ZOOM;
  $('footprint').textContent = `${fmtKm(fp.widthM)} × ${fmtKm(fp.heightM)} km on the ground · ${mpp.toFixed(1)} m per wallpaper pixel`;
  $('frame-label').textContent = `${w} × ${h} · ${mpp.toFixed(1)} m/px`;
  const blocky = mpp < S2_RES;
  $('frame').classList.toggle('blocky', blocky);
  const warn = !zoomOk
    ? 'Zoom in to see Sentinel-2 imagery and frame a wallpaper.'
    : blocky
      ? `Finer than Sentinel-2's ${S2_RES} m pixels: the wallpaper would be upsampled ${(S2_RES / mpp).toFixed(1)}× and look soft or blocky. Zoom out for ≥ ${S2_RES} m/px.`
      : '';
  $('warn').hidden = !warn;
  $('warn').textContent = warn;
  updateLock();
  saveHash();
}

let describeTimer;
map.on('moveend', () => {
  onFrameChange();
  // coverage depends on the frame: re-check the current day after panning settles
  clearTimeout(describeTimer);
  describeTimer = setTimeout(() => state.date && !stepping && showDay(state.date), 400);
});
new ResizeObserver(() => state.size && onFrameChange()).observe($('map'));

function saveHash() {
  const c = state.footprint;
  if (!c) return;
  const h = new URLSearchParams({
    ll: `${c.lat.toFixed(5)},${c.lon.toFixed(5)}`,
    z: mapApi.zoom().toFixed(2),
    level: state.level,
    ...(state.date ? { date: state.date } : {}),
    size: state.size.join('x'),
  });
  history.replaceState(null, '', `#${h}`);
}

// ---------------------------------------------------------------- acquisitions
let navToken = 0;
let stepping = false; // a prev/next search is running; don't let the pan refresh cancel it
function describeAcq(acq) {
  if (!acq || acq.coverage === 0) return `No ${state.level} acquisition over the frame on this day.`;
  const cov = Math.round(acq.coverage * 100);
  const cloud = acq.cloud == null ? '?' : `${Math.round(acq.cloud)}%`;
  const sats = acq.platforms.map((p) => p.replace('sentinel-', 'S')).join(', ');
  return `${acq.date} · ${sats} · ${acq.items.length} tile${acq.items.length > 1 ? 's' : ''}\nclouds ${cloud} · covers ${cov}% of the frame`;
}

/** Show a day; `known` is its Acquisition if a prev/next search already summarised it. */
async function showDay(date, known = null) {
  const token = ++navToken; // supersedes any running prev/next search
  stepping = false;
  state.date = date;
  $('date').value = date;
  mapApi.setImagery(state.level, date);
  saveHash();
  $('acq').textContent = 'checking…';
  try {
    const acq = known ?? (await describeDay(state.level, state.footprint.corners, date));
    if (token !== navToken) return;
    state.acq = acq;
    $('acq').textContent = describeAcq(acq);
  } catch (e) {
    if (token === navToken) $('acq').textContent = `STAC error: ${e.message}`;
  }
  updateLock();
}

async function step(direction) {
  const token = ++navToken;
  stepping = true;
  const from = state.date ?? addDays(new Date().toISOString().slice(0, 10), 1);
  $('acq').textContent = direction < 0 ? 'searching earlier…' : 'searching later…';
  try {
    const acq = await findAcquisition(state.level, state.footprint.corners, from, direction);
    if (token !== navToken) return;
    if (!acq) {
      $('acq').textContent = `No ${direction < 0 ? 'earlier' : 'later'} ${state.level} acquisition over the frame.`;
      return;
    }
    await showDay(acq.date, acq);
  } catch (e) {
    if (token === navToken) $('acq').textContent = `STAC error: ${e.message}`;
  } finally {
    if (token === navToken) stepping = false;
  }
}

$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('date').onchange = () => $('date').value && showDay($('date').value);
for (const r of document.querySelectorAll('input[name=level]')) {
  r.checked = r.value === state.level;
  r.onchange = () => { state.level = r.value; state.date ? showDay(state.date) : step(-1); };
}
document.addEventListener('keydown', (e) => {
  if (document.body.dataset.stage !== 'explore' || e.target.matches('input, select, textarea')) return;
  if (e.key === 'ArrowLeft') step(-1);
  if (e.key === 'ArrowRight') step(1);
});

function updateLock() {
  const ok = state.session && state.date && state.acq?.coverage > 0 && mapApi.zoom() >= MIN_S2_ZOOM;
  $('lock').disabled = !ok;
  $('lock').title = !state.session ? 'Log in first' : !state.acq?.coverage ? 'Pick a day with an acquisition' : '';
}

// ---------------------------------------------------------------- login
function setSession(session) {
  const had = !!state.session;
  state.session = session;
  $('user').textContent = session ? `logged in as ${session.user ?? 'unknown'}` : '';
  $('login').hidden = !!session || !!loginAbort;
  $('logout').hidden = !session;
  if (!had && session) mapApi.refresh(); // tiles requested while logged out are blank
  updateLock();
}
const auth = new Auth(setSession);
let loginAbort = null;

$('login').onclick = async () => {
  // Open the CDSE tab now, while we still have the click (popup blockers), and point it at the
  // approval page once CDSE issued a code. If it's blocked, the link in the panel does the same.
  const tab = window.open('', '_blank');
  loginAbort = new AbortController();
  $('login').hidden = true;
  $('device').hidden = false;
  $('device-code').textContent = '…';
  $('device-site').textContent = location.host;
  $('device-link').removeAttribute('href');
  try {
    await auth.login({
      signal: loginAbort.signal,
      show: ({ userCode, url }) => {
        $('device-code').textContent = userCode;
        $('device-link').href = url;
        if (tab) tab.location = url;
      },
    });
  } catch (e) {
    tab?.close();
    if (e?.name !== 'AbortError') log(`Login failed: ${e.message ?? e}`);
    $('login').hidden = !!state.session;
  } finally {
    $('device').hidden = true;
    loginAbort = null;
  }
};
$('device-cancel').onclick = () => loginAbort?.abort(new DOMException('cancelled', 'AbortError'));
$('logout').onclick = () => auth.logout();
// Dev-only hook so headless tests can skip the interactive login (see test/app-test.mjs).
if (import.meta.env.DEV) window.__useToken = async (token) => setSession(await sessionFromToken(token));
auth.resume().catch((e) => log(`Could not restore the login: ${e.message ?? e}`));

// ---------------------------------------------------------------- preview (stage 2)
function hdrSupport() {
  const chromium = navigator.userAgentData?.brands?.some((b) => b.brand === 'Chromium') ?? false;
  const safari = /^((?!chrome|chromium|crios|fxios|edg|android).)*safari/i.test(navigator.userAgent);
  if (!chromium && !safari) {
    return 'This browser can\'t show HDR images, so the preview is the SDR tone-mapped version. The exported JPEG XL is still HDR; use a Chromium-based browser or Safari to preview HDR.';
  }
  if (!matchMedia('(dynamic-range: high)').matches) {
    return 'No HDR display detected (or HDR is switched off), so the preview is the SDR tone-mapped version. The exported JPEG XL is still HDR.';
  }
  return null;
}

function makeWorker() {
  const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  const pending = new Map();
  let id = 0;
  w.onmessage = ({ data }) => {
    if (data.type === 'progress') return log(data.msg);
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    data.type === 'error' ? p.reject(new Error(data.msg)) : p.resolve(data);
  };
  return {
    call(msg, transfer = []) {
      return new Promise((resolve, reject) => {
        pending.set(++id, { resolve, reject });
        w.postMessage({ ...msg, id }, transfer);
      });
    },
    terminate: () => w.terminate(),
  };
}

let previewWorker = null;
let previewToken = 0;
let rendering = false, renderAgain = false;
let urls = [];
const busy = (msg) => ($('busy').textContent = msg ?? '');

// after the preview state above: initLook calls onChange (-> scheduleRender) right away
const look = initLook(() => scheduleRender());
// openeosh returns harmonised reflectance: no L2A offset
const params = () => ({ ...look.params(), offset: 0 });

async function scheduleRender() {
  if (!previewWorker || !state.locked?.loaded) return;
  if (rendering) { renderAgain = true; return; }
  rendering = true;
  const hdrWhy = hdrSupport();
  try {
    const r = await previewWorker.call({ type: 'render', params: params(), png: !hdrWhy });
    const c = $('sdr');
    c.width = r.width;
    c.height = r.height;
    c.getContext('2d').putImageData(new ImageData(r.sdr, r.width, r.height), 0, 0);
    if (r.png) {
      const url = URL.createObjectURL(r.png);
      const old = $('hdr').src;
      $('hdr').src = url;
      if (old.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(old), 1000);
    }
    $('hdr').hidden = !!hdrWhy;
    c.hidden = !hdrWhy;
    $('hdrwarn').hidden = !hdrWhy;
    $('hdrwarn').textContent = hdrWhy ?? '';
    state.locked.stats = r.stats;
  } catch (e) {
    log(`render failed: ${e.message}`);
  } finally {
    rendering = false;
    if (renderAgain) { renderAgain = false; scheduleRender(); }
  }
}

$('lock').onclick = async () => {
  const token = ++previewToken;
  const [w, h] = state.size;
  const s = Math.min(1, PREVIEW_MAX_SIDE / Math.max(w, h));
  const preview = [Math.round(w * s), Math.round(h * s)];
  state.locked = { level: state.level, date: state.date, footprint: state.footprint, size: [w, h], preview, acq: state.acq };
  const fp = state.footprint;
  $('locked').textContent =
    `${state.level} · ${state.date} · ${fp.lat.toFixed(4)}, ${fp.lon.toFixed(4)}\n` +
    `${fmtKm(fp.widthM)} × ${fmtKm(fp.heightM)} km → ${w} × ${h} px (${(fp.widthM / w).toFixed(1)} m/px)`;
  $('export').textContent = `Export ${w} × ${h} JPEG XL`;
  $('downloads').textContent = '';
  $('hdr').removeAttribute('src');
  $('sdr').getContext('2d').clearRect(0, 0, $('sdr').width, $('sdr').height);
  document.body.dataset.stage = 'preview';
  previewWorker?.terminate();
  previewWorker = makeWorker();
  busy(`Fetching ${preview[0]} × ${preview[1]} px (${ALL_BANDS.length} bands) preview from openEO…`);
  const t0 = performance.now();
  try {
    const { pieces, bands } = await fetchBands(state.session.con, {
      level: state.level, date: state.date, frame: fp, width: preview[0], height: preview[1], bands: ALL_BANDS,
    });
    if (token !== previewToken) return;
    log(`preview: openEO ${((performance.now() - t0) / 1000).toFixed(1)} s, ${(pieces.reduce((a, p) => a + p.tif.byteLength, 0) / 1e6).toFixed(1)} MB (${bands.join(',')})`);
    await previewWorker.call({ type: 'load', pieces, width: preview[0], height: preview[1], bandNames: bands }, pieces.map((p) => p.tif));
    state.locked.loaded = true;
    busy();
    await scheduleRender();
  } catch (e) {
    if (token !== previewToken) return;
    busy(`Preview failed: ${e.message}`);
    log(`preview failed: ${e.message}`);
  }
};

$('back').onclick = () => {
  ++previewToken;
  document.body.dataset.stage = 'explore';
  busy();
  map.updateSize();
};

// ---------------------------------------------------------------- export (stage 3)
/** Metadata for the exported file (see metadata.js). */
function wallpaperInfo(L, bbox, params) {
  const items = L.acq?.items ?? [];
  const times = items.map((i) => i.properties.datetime).sort();
  return {
    level: L.level,
    sensingTime: times[0] ?? `${L.date}T00:00:00Z`,
    platforms: L.acq?.platforms ?? [],
    products: items.map((i) => i.id),
    lat: L.footprint.lat,
    lon: L.footprint.lon,
    bbox,
    width: L.size[0],
    height: L.size[1],
    metresPerPixel: L.footprint.widthM / L.size[0],
    look: look.name(),
    mix: look.mixKey(),
    params,
    backend: BACKEND,
  };
}

$('export').onclick = async () => {
  const L = state.locked;
  if (!L) return;
  const [w, h] = L.size;
  const btn = $('export');
  btn.disabled = true;
  urls.forEach(URL.revokeObjectURL);
  urls = [];
  $('downloads').textContent = '';
  const worker = makeWorker();
  const t0 = performance.now();
  const exportBands = look.bandsForExport();
  const mixKey = look.mixKey();
  try {
    busy(`Fetching ${w} × ${h} px (${exportBands.join(',')}) from openEO…`);
    const { pieces, bbox, bands } = await fetchBands(state.session.con, {
      level: L.level, date: L.date, frame: L.footprint, width: w, height: h, bands: exportBands,
      onProgress: (done, n) => n > 1 && busy(`Fetching ${w} × ${h} px from openEO… ${done}/${n} pieces`),
    });
    const tFetch = performance.now();
    log(`export: openEO ${((tFetch - t0) / 1000).toFixed(1)} s for ${pieces.length} piece(s) [${bands.join(',')}]`);
    busy('Rendering and encoding JPEG XL…');
    await worker.call({ type: 'load', pieces, width: w, height: h, bandNames: bands }, pieces.map((p) => p.tif));
    const p = params();
    const meta = wallpaperInfo(L, bbox, p);
    const r = await worker.call({
      type: 'export', params: p,
      jxl: { distance: +$('distance').value, effort: +$('effort').value, exif: buildExif(meta), xmp: buildXmp(meta) },
    });
    for (const [k, v] of Object.entries(r.timings)) log(`export: ${k} ${(v / 1000).toFixed(1)} s`);
    const mixSuffix = mixKey === 'natural' ? '' : `_${mixKey === 'custom_rgb' ? p.customRgb.join('-') : mixKey}`;
    const name = `s2-${L.level}_${L.date}_${L.footprint.lat.toFixed(4)}_${L.footprint.lon.toFixed(4)}_${w}x${h}${mixSuffix}.jxl`;
    const url = URL.createObjectURL(new Blob([r.jxl], { type: 'image/jxl' }));
    urls.push(url);
    $('downloads').innerHTML = '';
    const a = Object.assign(document.createElement('a'), { href: url, download: name, textContent: name });
    $('downloads').append('Saved ', a, ` (${(r.jxl.byteLength / 1e6).toFixed(2)} MB, peak ${r.stats.maxNits.toFixed(0)} nits). ` +
      'Click the name to download it again.');
    a.click(); // start the download right away; the link stays as a fallback
    log(`export: total ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    window.__export = { bytes: r.jxl.byteLength, stats: r.stats, name };
    busy();
  } catch (e) {
    busy(`Export failed: ${e.message}`);
    log(`export failed: ${e.message}`);
  } finally {
    worker.terminate();
    btn.disabled = false;
  }
};

// ---------------------------------------------------------------- start
onFrameChange();
if (state.date) showDay(state.date);
else step(-1); // latest acquisition over the frame
