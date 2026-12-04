import { sessionFromToken, fetchBands, splitPieces, BACKEND } from './openeo.js';
import { Auth } from './auth.js';
import { buildExif, buildXmp } from './metadata.js';
import { createMap, frameFootprint, MIN_S2_ZOOM } from './map.js';
import { findAcquisition, describeDay, addDays } from './stac.js';
import { ASPECTS, MAX_PIXELS, MAX_SIDE } from './presets.js';
import { ALL_BANDS } from './mixes.js';
import { initLook } from './look-ui.js';
import { logger } from './logger.js';

const $ = (id) => document.getElementById(id);
const PREVIEW_MAX_SIDE = 1280; // long side of the uint16 preview fetched on "lock in"
const S2_RES = 10; // m, native resolution of B02/B03/B04

// ---------------------------------------------------------------- logging
logger.attach($('log'));
logger.info('app', `Session ${logger.session} started`, { ua: navigator.userAgent, href: location.href });
const log = (msg, scope = 'app', data = undefined) => logger.info(scope, msg, data);

$('log-copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(logger.toJsonl());
    $('log-copy').textContent = 'Copied';
    setTimeout(() => ($('log-copy').textContent = 'Copy'), 1200);
  } catch (e) {
    logger.warn('app', `Clipboard copy failed: ${e.message}`);
  }
};
$('log-save').onclick = () => {
  const url = URL.createObjectURL(new Blob([logger.toJsonl()], { type: 'application/x-ndjson' }));
  Object.assign(document.createElement('a'), { href: url, download: `s2-hdr-${logger.session}.jsonl` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$('log-clear').onclick = () => logger.clear();

// ---------------------------------------------------------------- state
const hash = new URLSearchParams(location.hash.slice(1));
// No location in the URL: open on the default scene (Madagascar, L2A, 2023-05-03) at 4K.
if (!hash.has('ll')) {
  for (const [k, v] of Object.entries({ ll: '-15.91055,46.36419', z: '12.67', level: 'L2A', date: '2023-05-03' })) hash.set(k, v);
}
if (!hash.has('size')) hash.set('size', '3840x2160');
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

const fmtKm = (m) => (m >= 10000 ? (m / 1000).toFixed(1) : (m / 1000).toFixed(2));
const fmtElapsed = (ms) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- map
const [lat0, lon0] = hash.get('ll').split(',').map(Number);
let mapLoadStart = 0;
let mapTimer = null;
let lastMapStatus = { loading: 0, errors: 0, lastError: null };

function renderMapStatus() {
  const { loading, errors, lastError } = lastMapStatus;
  const parts = [
    loading ? `Loading ${loading} Sentinel-2 tile${loading > 1 ? 's' : ''}… (${fmtElapsed(Date.now() - mapLoadStart)})` : '',
    errors ? `${errors} tile request${errors > 1 ? 's' : ''} failed: ${lastError}` : '',
  ].filter(Boolean);
  $('tiles').textContent = parts.join(' · ');
  const active = loading > 0 || errors > 0;
  $('map-status').hidden = !active;
  $('map-status').classList.toggle('has-error', errors > 0 && loading === 0);
  $('map-status').querySelector('.spinner').hidden = loading === 0;
  $('map-status-text').textContent = parts.join(' · ');
}

const mapApi = createMap('map', {
  center: [lon0, lat0],
  zoom: Number(hash.get('z') ?? 12.67),
  getSession: () => state.session,
  onTileStatus: (st) => {
    const wasLoading = lastMapStatus.loading > 0;
    const prevErrors = lastMapStatus.errors;
    lastMapStatus = st;
    if (st.loading > 0 && !wasLoading) {
      mapLoadStart = Date.now();
      clearInterval(mapTimer);
      mapTimer = setInterval(renderMapStatus, 500);
    } else if (st.loading === 0 && wasLoading) {
      clearInterval(mapTimer);
      mapTimer = null;
    }
    if (st.errors > prevErrors) {
      logger.warn('map', `Map tile error (${st.errors}): ${st.lastError}`);
    }
    renderMapStatus();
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
$('snap-native').onclick = () => {
  const [w] = state.size;
  const px = framePx();
  const fp = state.footprint;
  if (!px.width || !fp) return;
  const k = Math.cos((fp.lat * Math.PI) / 180);
  // 1.0002 avoids floating-point rounding just below 10.0 tripping the blocky warning
  const targetRes = ((S2_RES * w) / (px.width * k)) * 1.0002;
  map.getView().animate({ resolution: targetRes, duration: 220 });
};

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

function makeWorker(onProgress) {
  const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  const pending = new Map();
  let id = 0;
  w.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      onProgress?.(data);
      return;
    }
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.type === 'error') {
      const err = new Error(data.msg);
      if (data.stack) err.stack = data.stack;
      p.reject(err);
    } else {
      p.resolve(data);
    }
  };
  w.onerror = (e) => {
    const err = new Error(e.message || 'Worker crashed');
    logger.error('worker', err.message, { filename: e.filename, lineno: e.lineno, colno: e.colno });
    for (const p of pending.values()) p.reject(err);
    pending.clear();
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
let previewAbort = null;
let exportAbort = null;
let rendering = false, renderAgain = false;
let urls = [];

// ---------------------------------------------------------------- Activity HUD
const hud = (() => {
  let startMs = 0;
  let timer = null;
  let tileEls = [];
  let onCancel = null;

  $('progress-cancel').onclick = () => {
    if (onCancel) {
      logger.warn('ui', 'Operation cancelled by user');
      onCancel();
    }
  };

  function setBusyBadge(msg, isError = false) {
    $('busy').textContent = msg ?? '';
    $('busy').classList.toggle('error', !!isError);
  }

  function start(title, { detail = '', totalTiles = 0, cancel = null, indeterminate = true } = {}) {
    clearInterval(timer);
    startMs = Date.now();
    onCancel = cancel;
    $('progress-title').textContent = title;
    $('progress-detail').textContent = detail;
    $('progress-elapsed').textContent = '0:00';
    $('progress-cancel').hidden = !cancel;
    setProgress(indeterminate ? null : 0);
    tileEls = [];
    $('progress-tiles').replaceChildren();
    if (totalTiles > 1) {
      for (let i = 0; i < totalTiles; i++) {
        const pill = Object.assign(document.createElement('span'), {
          className: 'tile-pill',
          textContent: `Tile ${i + 1} · queued`,
        });
        tileEls.push(pill);
        $('progress-tiles').append(pill);
      }
    }
    $('progress-overlay').hidden = false;
    setBusyBadge(detail || title, false);
    timer = setInterval(() => {
      $('progress-elapsed').textContent = fmtElapsed(Date.now() - startMs);
    }, 250);
  }

  function setProgress(pct, detail) {
    if (detail !== undefined) {
      $('progress-detail').textContent = detail;
      setBusyBadge(detail, false);
    }
    const fill = $('progress-fill');
    if (pct == null) {
      fill.classList.add('indeterminate');
      fill.style.width = '';
    } else {
      fill.classList.remove('indeterminate');
      fill.style.width = `${Math.max(0, Math.min(100, pct * 100)).toFixed(1)}%`;
    }
  }

  function setTile(index, status, label) {
    const el = tileEls[index];
    if (!el) return;
    el.className = `tile-pill ${status}`;
    el.textContent = label;
  }

  function done(errorMsg = null) {
    clearInterval(timer);
    timer = null;
    onCancel = null;
    $('progress-overlay').hidden = true;
    setBusyBadge(errorMsg ?? '', !!errorMsg);
  }

  return { start, setProgress, setTile, done, badge: setBusyBadge };
})();

// after the preview state above: initLook calls onChange (-> scheduleRender) right away
const look = initLook(() => scheduleRender());
// openeosh returns harmonised reflectance: no L2A offset
const params = () => ({ ...look.params(), offset: 0 });

async function scheduleRender() {
  if (!previewWorker || !state.locked?.loaded) return;
  if (rendering) { renderAgain = true; return; }
  rendering = true;
  const hdrWhy = hdrSupport();
  const t0 = performance.now();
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
    logger.info('preview', `rendered ${r.width}x${r.height} (${look.mixKey()}) in ${Math.round(performance.now() - t0)} ms`, {
      mix: look.mixKey(), peakNits: Math.round(r.stats.maxNits),
    });
  } catch (e) {
    logger.error('preview', `render failed: ${e.message}`, e);
  } finally {
    rendering = false;
    if (renderAgain) { renderAgain = false; scheduleRender(); }
  }
}

$('lock').onclick = async () => {
  const token = ++previewToken;
  previewAbort?.abort(new DOMException('superseded', 'AbortError'));
  previewAbort = new AbortController();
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
  previewWorker = makeWorker((ev) => {
    if (token !== previewToken) return;
    hud.setProgress(ev.pct, ev.msg);
  });
  const t0 = performance.now();
  logger.info('preview', `Locking ${state.level} ${state.date} (${preview[0]}x${preview[1]} preview -> ${w}x${h} target)`, {
    bands: ALL_BANDS, lat: fp.lat, lon: fp.lon, widthM: Math.round(fp.widthM), heightM: Math.round(fp.heightM),
  });
  hud.start(`Loading ${preview[0]} × ${preview[1]} preview`, {
    detail: `Fetching ${ALL_BANDS.length} Sentinel-2 bands from openEO…`,
    indeterminate: true,
    cancel: () => previewAbort?.abort(new DOMException('cancelled', 'AbortError')),
  });
  try {
    const { pieces, bands } = await fetchBands(state.session.con, {
      level: state.level, date: state.date, frame: fp, width: preview[0], height: preview[1], bands: ALL_BANDS,
      signal: previewAbort.signal,
      onEvent: (ev) => {
        if (ev.type === 'piece-retry') {
          logger.warn('preview', `Retry ${ev.attempt} after ${ev.reason}`, ev);
          hud.setProgress(null, `Retrying openEO fetch (attempt ${ev.attempt + 1}): ${ev.reason}`);
        } else if (ev.type === 'piece-done') {
          logger.info('preview', `Downloaded ${(ev.bytes / 1e6).toFixed(2)} MB in ${(ev.ms / 1000).toFixed(1)} s`, ev.tiff);
        }
      },
    });
    if (token !== previewToken) return;
    hud.setProgress(0.65, 'Decoding 7-band GeoTIFF…');
    await previewWorker.call({ type: 'load', pieces, width: preview[0], height: preview[1], bandNames: bands }, pieces.map((p) => p.tif));
    state.locked.loaded = true;
    hud.setProgress(0.9, 'Rendering initial HDR preview…');
    await scheduleRender();
    hud.done();
    logger.info('preview', `Preview ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  } catch (e) {
    if (token !== previewToken) return;
    if (e?.name === 'AbortError') {
      hud.done('Preview cancelled');
      return;
    }
    hud.done(`Preview failed: ${e.message}`);
    logger.error('preview', `Preview failed: ${e.message}`, e);
  }
};

$('back').onclick = () => {
  ++previewToken;
  previewAbort?.abort(new DOMException('back', 'AbortError'));
  exportAbort?.abort(new DOMException('back', 'AbortError'));
  document.body.dataset.stage = 'explore';
  hud.done();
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

  exportAbort?.abort(new DOMException('superseded', 'AbortError'));
  exportAbort = new AbortController();
  const t0 = performance.now();
  const exportBands = look.bandsForExport();
  const mixKey = look.mixKey();
  const plannedPieces = splitPieces(w, h);
  const totalPieces = plannedPieces.length;
  let downloadedBytes = 0;
  let donePieces = 0;

  let worker = null;
  const cancelExport = () => {
    exportAbort?.abort(new DOMException('cancelled', 'AbortError'));
    worker?.terminate();
  };

  worker = makeWorker((ev) => {
    // Map worker phases onto the overall progress bar:
    //   0.00–0.45: download, 0.45–0.60: decode, 0.60–0.85: render, 0.85–1.00: JXL encode (indeterminate)
    if (ev.phase === 'decode') {
      hud.setProgress(0.45 + 0.15 * (ev.pct ?? 0), `Step 2/4 · ${ev.msg}`);
    } else if (ev.phase === 'render') {
      hud.setProgress(0.60 + 0.25 * (ev.pct ?? 0), `Step 3/4 · ${ev.msg}`);
    } else if (ev.phase === 'encode') {
      hud.setProgress(null, `Step 4/4 · ${ev.msg}`);
    }
  });

  logger.info('export', `Starting ${w}x${h} export (${totalPieces} tile${totalPieces > 1 ? 's' : ''}, bands: ${exportBands.join(',')}, mix: ${mixKey})`, {
    level: L.level, date: L.date, size: [w, h], bands: exportBands, mix: mixKey, params: params(),
  });
  hud.start(`Exporting ${w} × ${h} HDR JPEG XL`, {
    detail: `Step 1/4 · Downloading ${totalPieces} tile${totalPieces > 1 ? 's' : ''} (${exportBands.join(', ')})…`,
    totalTiles: totalPieces,
    indeterminate: false,
    cancel: cancelExport,
  });

  try {
    const { pieces, bbox, bands } = await fetchBands(state.session.con, {
      level: L.level, date: L.date, frame: L.footprint, width: w, height: h, bands: exportBands,
      signal: exportAbort.signal,
      onEvent: (ev) => {
        const n = ev.index + 1;
        if (ev.type === 'piece-start') {
          hud.setTile(ev.index, 'active', `Tile ${n} ⟳${ev.attempt > 1 ? ` #${ev.attempt}` : ''}`);
          logger.info('export', `Tile ${n}/${ev.total} fetching (${ev.width}x${ev.height}, attempt ${ev.attempt})`);
        } else if (ev.type === 'piece-done') {
          donePieces++;
          downloadedBytes += ev.bytes;
          const mb = (ev.bytes / 1e6).toFixed(1);
          hud.setTile(ev.index, 'done', `Tile ${n} ✓ ${mb} MB`);
          hud.setProgress(
            0.45 * (donePieces / ev.total),
            `Step 1/4 · Downloaded ${donePieces}/${ev.total} tiles (${(downloadedBytes / 1e6).toFixed(1)} MB)…`,
          );
          logger.info('export', `Tile ${n}/${ev.total} done: ${mb} MB in ${(ev.ms / 1000).toFixed(1)} s`, ev.tiff);
        } else if (ev.type === 'piece-retry') {
          hud.setTile(ev.index, 'retry', `Tile ${n} ↻ retry`);
          logger.warn('export', `Tile ${n}/${ev.total} retry ${ev.attempt}: ${ev.reason}`, ev);
        } else if (ev.type === 'piece-error') {
          hud.setTile(ev.index, 'error', `Tile ${n} ✕`);
          logger.error('export', `Tile ${n}/${ev.total} failed: ${ev.reason}`, ev);
        }
      },
    });
    const tFetch = performance.now();
    logger.info('export', `Download complete: ${pieces.length} tile(s), ${(downloadedBytes / 1e6).toFixed(1)} MB in ${((tFetch - t0) / 1000).toFixed(1)} s`);
    hud.setProgress(0.45, `Step 2/4 · Decoding & stitching ${pieces.length} GeoTIFF piece(s)…`);
    const loadRes = await worker.call({ type: 'load', pieces, width: w, height: h, bandNames: bands }, pieces.map((p) => p.tif));
    logger.info('export', `Decoded & stitched in ${(loadRes.ms / 1000).toFixed(1)} s`);
    const p = params();
    const meta = wallpaperInfo(L, bbox, p);
    const r = await worker.call({
      type: 'export', params: p,
      jxl: { distance: +$('distance').value, effort: +$('effort').value, exif: buildExif(meta), xmp: buildXmp(meta) },
    });
    for (const [k, v] of Object.entries(r.timings)) logger.info('export', `${k}: ${(v / 1000).toFixed(1)} s`);
    const mixSuffix = mixKey === 'natural' ? '' : `_${mixKey === 'custom_rgb' ? p.customRgb.join('-') : mixKey}`;
    const name = `s2-${L.level}_${L.date}_${L.footprint.lat.toFixed(4)}_${L.footprint.lon.toFixed(4)}_${w}x${h}${mixSuffix}.jxl`;
    const url = URL.createObjectURL(new Blob([r.jxl], { type: 'image/jxl' }));
    urls.push(url);
    $('downloads').innerHTML = '';
    const a = Object.assign(document.createElement('a'), { href: url, download: name, textContent: name });
    $('downloads').append('Saved ', a, ` (${(r.jxl.byteLength / 1e6).toFixed(2)} MB, peak ${r.stats.maxNits.toFixed(0)} nits). ` +
      'Click the name to download it again.');
    a.click(); // start the download right away; the link stays as a fallback
    const totalSec = ((performance.now() - t0) / 1000).toFixed(1);
    logger.info('export', `Export finished: ${name} (${(r.jxl.byteLength / 1e6).toFixed(2)} MB, peak ${r.stats.maxNits.toFixed(0)} nits) in ${totalSec} s`);
    window.__export = { bytes: r.jxl.byteLength, stats: r.stats, name };
    hud.done();
  } catch (e) {
    if (e?.name === 'AbortError') {
      hud.done('Export cancelled');
      logger.warn('export', 'Export cancelled');
    } else {
      hud.done(`Export failed: ${e.message}`);
      logger.error('export', `Export failed: ${e.message}`, e);
    }
  } finally {
    worker?.terminate();
    btn.disabled = false;
  }
};

// ---------------------------------------------------------------- start
onFrameChange();
if (state.date) showDay(state.date);
else step(-1); // latest acquisition over the frame
