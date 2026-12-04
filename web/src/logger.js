// Structured client logger for post-run debugging.
// Writes to: browser console, sidebar #log, an in-memory ring buffer (for Copy/Download),
// and in Vite dev mode to ../logs/s2-hdr.jsonl via POST /__log.
// Never logs tokens, cookies, or Authorization headers.

const MAX_BUFFER = 1000;
const SESSION = `${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}-${Math.random().toString(36).slice(2, 6)}`;
const entries = [];
const queue = [];
let flushTimer = null;
let uiEl = null;

function safeData(data) {
  if (data == null) return undefined;
  if (data instanceof Error) {
    return { name: data.name, message: data.message, stack: data.stack };
  }
  try {
    return JSON.parse(JSON.stringify(data, (k, v) => {
      if (/token|cookie|authorization|secret|password/i.test(k)) return '[redacted]';
      if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
      if (ArrayBuffer.isView(v)) return `[${v.constructor.name}(${v.length})]`;
      if (v instanceof ArrayBuffer) return `[ArrayBuffer(${v.byteLength})]`;
      return v;
    }));
  } catch {
    return String(data);
  }
}

function flush(beacon = false) {
  flushTimer = null;
  if (!import.meta.env.DEV || !queue.length) return;
  const batch = queue.splice(0, queue.length);
  const body = JSON.stringify(batch);
  if (beacon && typeof navigator !== 'undefined' && navigator.sendBeacon) {
    navigator.sendBeacon('/__log', new Blob([body], { type: 'application/json' }));
    return;
  }
  fetch('/__log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: true,
  }).catch(() => {});
}

function scheduleFlush() {
  if (!import.meta.env.DEV || flushTimer) return;
  flushTimer = setTimeout(() => flush(false), 350);
}

function formatLine(e) {
  const hhmmss = e.ts.slice(11, 19);
  const lvl = e.level === 'info' ? '' : `${e.level.toUpperCase()} `;
  return `[${hhmmss}] ${lvl}[${e.scope}] ${e.msg}`;
}

export function record(level, scope, msg, data = undefined) {
  const entry = {
    ts: new Date().toISOString(),
    session: SESSION,
    level,
    scope,
    msg: String(msg),
    ...(data !== undefined ? { data: safeData(data) } : {}),
  };
  entries.push(entry);
  if (entries.length > MAX_BUFFER) entries.shift();

  const line = formatLine(entry);
  if (uiEl) {
    uiEl.textContent += `${line}\n`;
    uiEl.scrollTop = 1e9;
  }
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
  data !== undefined ? fn(line, entry.data) : fn(line);

  if (import.meta.env.DEV) {
    queue.push(entry);
    if (level === 'error' || queue.length >= 10) flush(false);
    else scheduleFlush();
  }
  return entry;
}

export const logger = {
  session: SESSION,
  info: (scope, msg, data) => record('info', scope, msg, data),
  warn: (scope, msg, data) => record('warn', scope, msg, data),
  error: (scope, msg, data) => record('error', scope, msg, data),
  attach(el) {
    uiEl = el;
    if (uiEl && entries.length) {
      uiEl.textContent = `${entries.map(formatLine).join('\n')}\n`;
      uiEl.scrollTop = 1e9;
    }
  },
  clear() {
    entries.length = 0;
    if (uiEl) uiEl.textContent = '';
  },
  toJsonl() {
    return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  },
  entries() {
    return entries;
  },
  flush: () => flush(false),
};

if (typeof window !== 'undefined') {
  window.__logs = logger;
  window.addEventListener('error', (e) => {
    record('error', 'window', e.message || 'Uncaught error', {
      filename: e.filename, lineno: e.lineno, colno: e.colno, error: e.error,
    });
  });
  window.addEventListener('unhandledrejection', (e) => {
    record('error', 'promise', 'Unhandled promise rejection', e.reason);
  });
  window.addEventListener('pagehide', () => flush(true));
}
