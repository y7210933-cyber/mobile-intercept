'use strict';

const http = require('http');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { rewriteHtml, rewriteCss, toProxyPath, fromProxyPath } = require('./lib/rewrite');
const { CookieJar } = require('./lib/jar');
const { createAgent } = require('./lib/agent');

const PORT = Number(process.env.PORT) || 3000;
const PASSWORD = process.env.PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const AUTH = crypto.createHmac('sha256', SECRET).update('auth:' + PASSWORD).digest('base64url');
const AUTH_COOKIE = 'mi_auth';
// Key for AIs. Set API_KEY to choose one; otherwise it is made from the password and secret.
const API_KEY = process.env.API_KEY || crypto.createHmac('sha256', SECRET).update('api:' + PASSWORD).digest('base64url').slice(0, 32);
const MAX_BODY = 20 * 1024 * 1024;
const MAX_REWRITE = 15 * 1024 * 1024;
const PREVIEW = 64 * 1024;
const HISTORY_MAX = 300;
const MAX_PENDING = 200;
const PUBLIC = path.join(__dirname, 'public');

const jar = new CookieJar();
const settings = { intercept: false, skipStatic: true };
const pending = new Map();
const history = [];
let seq = 0;
let historyVersion = 0;
const ownHosts = new Set();

// ---------- small helpers ----------

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(text);
}

function sendJson(res, status, obj) {
  sendText(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
}

function redirect(res, location, status = 302) {
  res.writeHead(status, { location, 'cache-control': 'no-store' });
  res.end();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${escapeHtml(title)}</title>
<style>body{margin:0;font:16px -apple-system,system-ui,sans-serif;background:#0f1115;color:#e8eaed;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}
.box{width:100%;max-width:360px}h1{font-size:22px;margin:0 0 16px}p{color:#9aa0a6;line-height:1.4}input,button{width:100%;box-sizing:border-box;font-size:16px;padding:14px;border-radius:12px;border:1px solid #2c313a;background:#181b21;color:#e8eaed;margin-top:10px}
button{background:#ff6633;border:0;font-weight:600;color:#fff}.err{color:#ff6b6b}</style></head><body><div class="box">${body}</div></body></html>`;
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function authed(req) {
  const c = parseCookies(req)[AUTH_COOKIE];
  return !!c && safeEqual(c, AUTH);
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        reject(new Error('Request body is too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(n ? Buffer.concat(chunks) : null));
    req.on('error', reject);
  });
}

function bodyText(buf) {
  if (!buf || !buf.length) return { text: '', binary: false };
  const t = buf.toString('utf8');
  if (Buffer.from(t, 'utf8').equals(buf) && !/[\x00-\x08\x0E-\x1F]/.test(t)) return { text: t, binary: false };
  return { text: `[binary body, ${buf.length} bytes. Leave this line as it is to send the original]`, binary: true };
}

// ---------- raw request text ----------

function buildRaw(item) {
  const u = new URL(item.url);
  const b = bodyText(item.body);
  let s = `${item.method} ${u.pathname}${u.search} HTTP/1.1\nHost: ${u.host}\n`;
  for (const [k, v] of item.headers) s += `${k}: ${v}\n`;
  if (item.body && item.body.length) s += `Content-Length: ${item.body.length}\n`;
  return { raw: s + '\n' + b.text, binary: b.binary };
}

function parseRaw(raw, orig) {
  raw = String(raw).replace(/\r\n/g, '\n');
  const i = raw.indexOf('\n\n');
  const head = i < 0 ? raw : raw.slice(0, i);
  const bodyStr = i < 0 ? '' : raw.slice(i + 2);
  const lines = head.split('\n');
  const m = /^\s*(\S+)\s+(\S+)/.exec(lines[0] || '');
  if (!m) throw new Error('The first line must look like: GET /path HTTP/1.1');
  const method = m[1].toUpperCase();
  const origUrl = new URL(orig.url);
  let host = origUrl.host;
  const headers = [];
  for (const line of lines.slice(1)) {
    const c = line.indexOf(':');
    if (c < 1) continue;
    const k = line.slice(0, c).trim();
    const v = line.slice(c + 1).trim();
    const lk = k.toLowerCase();
    if (lk === 'host') host = v;
    else if (lk === 'content-length' || lk === 'connection' || lk === 'transfer-encoding') continue;
    else headers.push([k, v]);
  }
  const url = /^https?:\/\//i.test(m[2]) ? new URL(m[2]).href : new URL(`${origUrl.protocol}//${host}${m[2].startsWith('/') ? '' : '/'}${m[2]}`).href;
  let body = null;
  if (method !== 'GET' && method !== 'HEAD') {
    const ob = bodyText(orig.body);
    body = ob.binary && bodyStr.trim() === ob.text ? orig.body : bodyStr.length ? Buffer.from(bodyStr, 'utf8') : null;
  }
  return { ...orig, method, url, headers, body };
}

// ---------- intercept queue ----------

const STATIC_DEST = new Set(['image', 'style', 'font', 'script', 'audio', 'video', 'track', 'manifest', 'object', 'embed', 'worker', 'sharedworker', 'serviceworker', 'audioworklet', 'paintworklet', 'xslt']);
const STATIC_EXT = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|css|js|mjs|map|woff2?|ttf|otf|eot|mp4|webm|mp3|m4a|ogg|wav)$/i;

function isStatic(item) {
  if (STATIC_DEST.has(item.dest)) return true;
  if (item.dest) return false;
  try {
    return STATIC_EXT.test(new URL(item.url).pathname);
  } catch {
    return false;
  }
}

function hold(item, res) {
  return new Promise((resolve) => {
    item.resolve = resolve;
    Object.assign(item, buildRaw(item));
    pending.set(item.id, item);
    res.on('close', () => {
      if (pending.has(item.id)) {
        pending.delete(item.id);
        resolve({ action: 'abandon' });
      }
    });
  });
}

function decide(id, action, raw) {
  const item = pending.get(id);
  if (!item) return { error: 'That request is no longer waiting' };
  let out = item;
  let edited = false;
  if (action === 'forward' && typeof raw === 'string' && raw.replace(/\r\n/g, '\n') !== item.raw) {
    try {
      out = parseRaw(raw, item);
      edited = true;
    } catch (e) {
      return { error: e.message };
    }
  }
  pending.delete(id);
  item.resolve({ action, item: out, edited });
  return { ok: true };
}

function releaseAll(action) {
  for (const id of [...pending.keys()]) decide(id, action);
}

function publicItem(item) {
  return { id: item.id, time: item.time, method: item.method, url: item.url, dest: item.dest, raw: item.raw, binary: item.binary };
}

// ---------- history ----------

function addHistory(item, extra = {}) {
  const b = bodyText(item.body);
  const h = {
    id: item.id,
    time: item.time,
    method: item.method,
    url: item.url,
    reqHeaders: item.headers,
    reqBody: b.binary ? b.text : b.text.slice(0, PREVIEW),
    reqSize: item.body ? item.body.length : 0,
    status: null,
    statusText: '',
    resHeaders: [],
    resBody: '',
    size: null,
    ms: null,
    note: (item.notes || []).join(', '),
    ...extra,
  };
  history.push(h);
  if (history.length > HISTORY_MAX) history.shift();
  historyVersion++;
  return h;
}

function historySummary(h) {
  return { id: h.id, time: h.time, method: h.method, url: h.url, status: h.status, size: h.size, ms: h.ms, note: h.note };
}

function historyDetail(h) {
  const u = new URL(h.url);
  let req = `${h.method} ${u.pathname}${u.search} HTTP/1.1\nHost: ${u.host}\n`;
  for (const [k, v] of h.reqHeaders) req += `${k}: ${v}\n`;
  if (h.reqSize) req += `Content-Length: ${h.reqSize}\n`;
  req += '\n' + h.reqBody;
  let res = '';
  if (h.status !== null) {
    res = `HTTP/1.1 ${h.status} ${h.statusText}\n`;
    for (const [k, v] of h.resHeaders) res += `${k}: ${v}\n`;
    res += '\n' + h.resBody;
  }
  return { ...historySummary(h), request: req, response: res };
}

// ---------- proxying ----------

const DROP_REQ = new Set(['host', 'cookie', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'content-length', 'accept-encoding', 'origin', 'referer', 'via', 'forwarded', 'cdn-loop', 'true-client-ip', 'x-real-ip', 'x-request-start', 'priority']);
const DROP_REQ_PREFIX = ['x-forwarded-', 'cf-', 'rndr-', 'x-render', 'sec-fetch-'];
const SITE_COOKIE = 'mi_site';

// The site the browser tab is showing, when its page runs at its real path (see the runtime in rewrite.js).
function siteCookie(req) {
  const v = parseCookies(req)[SITE_COOKIE];
  if (!v) return null;
  try {
    const u = new URL(decodeURIComponent(v));
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}

// Which site each page address came from, so going back or reloading /a?d=1 finds the right site
// even after another site (an ad, a redirect) became the current one.
const pageSites = new Map();
function rememberPage(u) {
  const key = u.pathname + u.search;
  pageSites.delete(key);
  pageSites.set(key, u.origin);
  if (pageSites.size > 3000) pageSites.delete(pageSites.keys().next().value);
}

function siteOf(a, b) {
  const tail = (h) => h.split('.').slice(-2).join('.');
  return tail(a.hostname) === tail(b.hostname);
}
const DROP_RES = new Set(['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie', 'strict-transport-security', 'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'public-key-pins', 'report-to', 'nel', 'alt-svc', 'clear-site-data', 'origin-agent-cluster', 'link', 'refresh', 'service-worker-allowed', 'location', 'trailer', 'upgrade']);

function proxiedReferer(req) {
  const ref = req.headers.referer;
  if (!ref) return null;
  try {
    const u = new URL(ref);
    if (u.host !== req.headers.host) return null;
    const p = fromProxyPath(u.pathname + u.search);
    if (p) return p;
    // A page shown at its real path: its referer is /that/path on our host.
    if (u.pathname.startsWith('/__mi/')) return null;
    const site = pageSites.get(u.pathname + u.search) || siteCookie(req);
    if (site) return new URL(u.pathname + u.search, site);
    return null;
  } catch {
    return null;
  }
}

function upstreamHeaders(req, target) {
  const out = [];
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    const lk = raw[i].toLowerCase();
    if (DROP_REQ.has(lk) || DROP_REQ_PREFIX.some((p) => lk.startsWith(p))) continue;
    out.push([raw[i], raw[i + 1]]);
  }
  const ref = proxiedReferer(req);
  if (req.headers.origin) out.push(['Origin', req.headers.origin === 'null' ? 'null' : ref ? ref.origin : target.origin]);
  if (ref) out.push(['Referer', ref.href]);
  // Sec-Fetch headers as a normal browser would send them for the real site (bot checks look at these).
  const dest = String(req.headers['sec-fetch-dest'] || '');
  if (dest) {
    const nav = dest === 'document' || dest === 'iframe';
    out.push(['Sec-Fetch-Dest', nav && !ref ? 'document' : dest]);
    out.push(['Sec-Fetch-Mode', String(req.headers['sec-fetch-mode'] || (nav ? 'navigate' : 'no-cors'))]);
    out.push(['Sec-Fetch-Site', !ref ? 'none' : ref.origin === target.origin ? 'same-origin' : siteOf(ref, target) ? 'same-site' : 'cross-site']);
    if (req.headers['sec-fetch-user']) out.push(['Sec-Fetch-User', String(req.headers['sec-fetch-user'])]);
  }
  out.push(['Accept-Encoding', 'gzip, deflate, br']);
  // Cookies: the ones sites set over HTTP (kept in the jar) plus ones page scripts set.
  const cookies = [];
  const fromJar = jar.header(target);
  if (fromJar) cookies.push(fromJar);
  const browser = (req.headers.cookie || '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith(AUTH_COOKIE + '=') && !s.startsWith(SITE_COOKIE + '='));
  if (browser.length) cookies.push(browser.join('; '));
  if (cookies.length) out.push(['Cookie', cookies.join('; ')]);
  return out;
}

function blockedHost(target, req) {
  const h = target.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '[::1]' || /^127\./.test(h)) return !process.env.ALLOW_LOCAL;
  return target.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
}

function isTextType(ct) {
  return /^text\/|json|javascript|ecmascript|xml|x-www-form-urlencoded|graphql/.test(ct);
}

function charsetOf(ct, buf) {
  let m = /charset=([\w-]+)/i.exec(ct);
  if (!m && buf) m = /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'));
  return m ? m[1].toLowerCase() : 'utf-8';
}

function decodeText(buf, charset) {
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function sendDropped(res, item) {
  const html = item.dest === 'document' || item.dest === 'iframe';
  if (!html) return sendText(res, 502, 'Dropped by Intercept');
  sendText(res, 502, page('Dropped', `<h1>Request dropped</h1><p>${escapeHtml(item.method)} ${escapeHtml(item.url)}</p><p>You dropped this request in Intercept, so it was never sent.</p>`), 'text/html; charset=utf-8');
}

async function proxy(req, res, target) {
  if (blockedHost(target, req)) return sendText(res, 403, 'This address can not be opened through Intercept.');
  let body = null;
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') body = await readBody(req, MAX_BODY);
  } catch (e) {
    return sendText(res, 413, e.message);
  }
  let item = {
    id: ++seq,
    time: Date.now(),
    method: req.method,
    url: target.href,
    headers: upstreamHeaders(req, target),
    body,
    dest: String(req.headers['sec-fetch-dest'] || '').toLowerCase(),
    notes: [],
  };

  if (settings.intercept && !(settings.skipStatic && isStatic(item)) && pending.size < MAX_PENDING) {
    const d = await hold(item, res);
    if (d.action === 'abandon') {
      item.notes.push('Browser stopped waiting');
      addHistory(item);
      return;
    }
    if (d.action === 'drop') {
      item.notes.push('Dropped');
      addHistory(item);
      return sendDropped(res, item);
    }
    item = d.item;
    item.notes = [d.edited ? 'Intercepted, edited' : 'Intercepted'];
  }
  await forward(item, req, res);
}

async function forward(item, req, res) {
  const started = Date.now();
  const h = addHistory(item);
  const ctrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ctrl.abort();
  });

  let url;
  let r;
  try {
    url = new URL(item.url);
    const hasBody = item.body && item.body.length && item.method !== 'GET' && item.method !== 'HEAD';
    r = await fetch(url, { method: item.method, headers: item.headers, body: hasBody ? item.body : undefined, redirect: 'manual', signal: ctrl.signal });
  } catch (e) {
    const msg = (e.cause && e.cause.message) || e.message;
    h.note = [h.note, 'Error: ' + msg].filter(Boolean).join(', ');
    h.ms = Date.now() - started;
    historyVersion++;
    if (!res.writableEnded && !res.destroyed) sendText(res, 502, `Intercept could not reach ${url ? url.host : item.url}: ${msg}`);
    return;
  }

  const setCookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
  jar.store(setCookies, url);

  h.status = r.status;
  h.statusText = r.statusText || '';
  r.headers.forEach((v, k) => {
    if (k !== 'set-cookie') h.resHeaders.push([k, v]);
  });
  for (const c of setCookies) h.resHeaders.push(['set-cookie', c]);

  const out = {};
  r.headers.forEach((v, k) => {
    if (!DROP_RES.has(k)) out[k] = v;
  });
  out['cache-control'] = out['cache-control'] || 'no-cache';
  const loc = r.headers.get('location');
  if (loc) {
    try {
      out.location = toProxyPath(new URL(loc, url));
    } catch {}
  }

  const ct = (r.headers.get('content-type') || '').toLowerCase();
  const len = Number(r.headers.get('content-length') || 0);
  const noBody = item.method === 'HEAD' || r.status === 204 || r.status === 304 || !r.body;
  const kind = /text\/html|application\/xhtml/.test(ct) ? 'html' : /text\/css/.test(ct) ? 'css' : isTextType(ct) ? 'text' : 'bin';

  if (noBody) {
    h.size = 0;
    h.ms = Date.now() - started;
    historyVersion++;
    res.writeHead(r.status, out);
    return res.end();
  }

  if (kind !== 'bin' && len <= MAX_REWRITE) {
    let buf;
    try {
      buf = Buffer.from(await r.arrayBuffer());
    } catch (e) {
      h.note = [h.note, 'Error: ' + e.message].filter(Boolean).join(', ');
      return res.destroy();
    }
    h.size = buf.length;
    h.ms = Date.now() - started;
    historyVersion++;
    let send = buf;
    if (kind === 'html' || kind === 'css') {
      if (kind === 'html' && /^(document|iframe)$/.test(item.dest || '')) rememberPage(url);
      const text = decodeText(buf, charsetOf(ct, kind === 'html' ? buf : null));
      h.resBody = text.slice(0, PREVIEW);
      send = Buffer.from(kind === 'html' ? rewriteHtml(text, url) : rewriteCss(text, url), 'utf8');
      out['content-type'] = kind === 'html' ? 'text/html; charset=utf-8' : 'text/css; charset=utf-8';
    } else {
      h.resBody = bodyText(buf.subarray(0, PREVIEW)).text;
    }
    out['content-length'] = String(send.length);
    res.writeHead(r.status, out);
    return res.end(send);
  }

  res.writeHead(r.status, out);
  let size = 0;
  const stream = Readable.fromWeb(r.body);
  stream.on('data', (c) => (size += c.length));
  stream.on('end', () => {
    h.size = size;
    h.ms = Date.now() - started;
    h.resBody = `[${ct || 'binary'} body, ${size} bytes]`;
    historyVersion++;
  });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

// ---------- login ----------

const failures = new Map();

async function login(req, res) {
  if (req.method !== 'POST') return sendText(res, 200, loginPage(''), 'text/html; charset=utf-8');
  const ip = clientIp(req);
  const f = failures.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - f.t > 15 * 60 * 1000) Object.assign(f, { n: 0, t: Date.now() });
  if (f.n >= 10) return sendText(res, 429, loginPage('Too many wrong tries. Wait 15 minutes.'), 'text/html; charset=utf-8');
  let pw = '';
  try {
    pw = new URLSearchParams(((await readBody(req, 10000)) || '').toString()).get('password') || '';
  } catch {}
  if (!safeEqual(pw, PASSWORD)) {
    f.n++;
    failures.set(ip, f);
    return sendText(res, 401, loginPage('Wrong password.'), 'text/html; charset=utf-8');
  }
  failures.delete(ip);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.writeHead(302, { location: '/', 'set-cookie': `${AUTH_COOKIE}=${AUTH}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}` });
  res.end();
}

function loginPage(err) {
  return page(
    'Intercept login',
    `<h1>Intercept</h1><form method="post" action="/__mi/login"><input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required><button>Log in</button></form>${err ? `<p class="err">${escapeHtml(err)}</p>` : ''}`
  );
}

// ---------- API ----------

async function api(req, res, p) {
  if (req.method === 'POST' && req.headers['x-mi'] !== '1') return sendJson(res, 403, { error: 'Bad request' });
  let body = {};
  if (req.method === 'POST') {
    try {
      body = JSON.parse(((await readBody(req, MAX_BODY)) || '{}').toString());
    } catch {
      return sendJson(res, 400, { error: 'Bad JSON' });
    }
  }
  switch (p) {
    case '/__mi/api/state':
      return sendJson(res, 200, {
        intercept: settings.intercept,
        skipStatic: settings.skipStatic,
        pending: [...pending.values()].map(publicItem),
        historyVersion,
      });
    case '/__mi/api/settings':
      if (typeof body.skipStatic === 'boolean') settings.skipStatic = body.skipStatic;
      if (typeof body.intercept === 'boolean') {
        settings.intercept = body.intercept;
        if (!body.intercept) releaseAll('forward');
      }
      return sendJson(res, 200, { intercept: settings.intercept, skipStatic: settings.skipStatic });
    case '/__mi/api/forward': {
      const r = decide(Number(body.id), 'forward', body.raw);
      return sendJson(res, r.error ? 400 : 200, r);
    }
    case '/__mi/api/drop': {
      const r = decide(Number(body.id), 'drop');
      return sendJson(res, r.error ? 400 : 200, r);
    }
    case '/__mi/api/forward-all':
      releaseAll('forward');
      return sendJson(res, 200, { ok: true });
    case '/__mi/api/drop-all':
      releaseAll('drop');
      return sendJson(res, 200, { ok: true });
    case '/__mi/api/history':
      return sendJson(res, 200, { items: history.map(historySummary).sort((a, b) => b.id - a.id), historyVersion });
    case '/__mi/api/history/item': {
      const h = history.find((x) => x.id === Number(body.id));
      return h ? sendJson(res, 200, historyDetail(h)) : sendJson(res, 404, { error: 'Not found' });
    }
    case '/__mi/api/ai':
      return sendJson(res, 200, aiInfo(req));
    case '/__mi/api/history/clear':
      history.length = 0;
      historyVersion++;
      return sendJson(res, 200, { ok: true });
    default:
      return sendJson(res, 404, { error: 'Unknown' });
  }
}

// ---------- AI agent ----------

const agent = createAgent({
  jar,
  settings,
  pending,
  history,
  addHistory,
  nextId: () => ++seq,
  bump: () => historyVersion++,
  decide,
  releaseAll,
  publicItem,
  historySummary,
  historyDetail,
  parseRaw,
  charsetOf,
  decodeText,
  isTextType,
  readBody,
  clientIp,
  isAuthed: authed,
  checkKey: (k) => !!PASSWORD && safeEqual(k, API_KEY),
  isOwnHost: (h) => ownHosts.has(h),
});

function aiInfo(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const base = `${proto}://${req.headers.host}`;
  const start = `${base}/ai?key=${API_KEY}`;
  return {
    key: API_KEY,
    start,
    mcp: `${base}/mcp?key=${API_KEY}`,
    openapi: `${base}/ai/openapi.json`,
    prompt: `You can browse the web and test websites with my tool "Intercept". Open this address to read how it works: ${start}\nThen use it by opening the addresses it gives you (open a page, click items by number, type into boxes). Keep the key in every address, and add &s= with your own name (like &s=grok) the first time you open a page, so your tab is separate from other AIs. Every answer ends with the next links you can open. If a page needs JavaScript, add &js=1 when you open it.`,
  };
}

// ---------- static files ----------

const STATIC = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'application/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'icon.svg': 'image/svg+xml',
};

// The main page is sent with its CSS and JS built in, so it never depends on
// extra requests (which can fail while Render wakes the service up, or be
// answered with the login page).
function buildIndex() {
  const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
  return read('index.html')
    .replace('<link rel="stylesheet" href="/__mi/app.css">', () => `<style>\n${read('app.css')}\n</style>`)
    .replace('<script src="/__mi/app.js"></script>', () => `<script>\n${read('app.js').replace(/<\/script/gi, '<\\/script')}\n</script>`);
}
const INDEX_HTML = buildIndex();

function serveIndex(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(INDEX_HTML);
}

function serveStatic(res, name) {
  const type = STATIC[name];
  if (!type) return sendText(res, 404, 'Not found');
  fs.readFile(path.join(PUBLIC, name), (err, data) => {
    if (err) return sendText(res, 404, 'Not found');
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(data);
  });
}

// ---------- router ----------

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.headers.host) ownHosts.add(String(req.headers.host).toLowerCase());
  if (p === '/__mi/health') return sendText(res, 200, 'ok');
  if (p === '/robots.txt' && !proxiedReferer(req)) return sendText(res, 200, 'User-agent: *\nAllow: /ai\nAllow: /mcp\nDisallow: /p/\nDisallow: /__mi/\n');
  if (!PASSWORD) {
    return sendText(res, 500, page('Setup needed', '<h1>Almost ready</h1><p>Set the <b>PASSWORD</b> environment variable on Render, then redeploy.</p>'), 'text/html; charset=utf-8');
  }
  if (p === '/__mi/login') return login(req, res);
  // AI endpoints. A proxied page asking for its own site's /ai or /mcp (no key) falls through.
  if ((p === '/ai' || p.startsWith('/ai/') || p === '/mcp') && !(proxiedReferer(req) && !url.searchParams.get('key') && !req.headers['x-api-key'] && !req.headers.authorization)) {
    return p === '/mcp' ? agent.mcp(req, res, url) : agent.http(req, res, url);
  }
  if (p === '/__mi/app.css' || p === '/__mi/app.js' || p === '/__mi/icon.svg') return serveStatic(res, p.slice('/__mi/'.length));
  if (!authed(req)) {
    if (p.startsWith('/__mi/api/')) return sendJson(res, 401, { error: 'login' });
    if (p === '/' || p.startsWith('/__mi/') || (req.method === 'GET' && String(req.headers['sec-fetch-dest'] || '').match(/document|iframe/)))
      return redirect(res, '/__mi/login');
    return sendText(res, 401, 'Not logged in');
  }
  if (p === '/__mi/logout') {
    res.writeHead(302, { location: '/__mi/login', 'set-cookie': `${AUTH_COOKIE}=; Path=/; Max-Age=0` });
    return res.end();
  }
  if (p.startsWith('/__mi/api/')) return api(req, res, p);
  if (p.startsWith('/__mi/')) return serveStatic(res, p.slice('/__mi/'.length));
  if (p.startsWith('/p/')) {
    const m = /^\/p\/(https?)\/([^/?#]+)(.*)$/i.exec(req.url);
    if (!m) return sendText(res, 400, 'Bad address');
    if (m[3] === '' || m[3].startsWith('?')) return redirect(res, `/p/${m[1]}/${m[2]}/${m[3]}`);
    const target = fromProxyPath(req.url);
    if (!target) return sendText(res, 400, 'Bad address');
    return proxy(req, res, target);
  }
  // A root path like /a?d=1 or /api/x: a proxied page asked for it (or is shown at its real path).
  // Serve it from that page's real site.
  const dest = String(req.headers['sec-fetch-dest'] || '');
  const site = siteCookie(req);
  if (p === '/' && !(site && dest === 'iframe')) return serveIndex(res);
  const ref = proxiedReferer(req);
  const known = pageSites.get(req.url);
  const nav = dest === 'document' || dest === 'iframe';
  const origin = (nav && known) || (ref && ref.origin) || known || site;
  if (origin) return proxy(req, res, new URL(req.url, origin));
  return sendText(res, 404, 'Not found');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) sendText(res, 500, 'Internal error');
    else res.destroy();
  });
});
server.keepAliveTimeout = 65000;

// WebSockets: /p/wss/host/path is tunnelled to wss://host/path (chat, live updates, games).
const WS_DROP = new Set(['host', 'origin', 'cookie', 'referer', 'via', 'forwarded', 'true-client-ip', 'x-real-ip', 'x-request-start', 'cdn-loop']);
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const fail = (code, msg) => {
    socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  if (!PASSWORD || !authed(req)) return fail(401, 'Unauthorized');
  let target = fromProxyPath(req.url);
  if (!target) {
    const site = siteCookie(req);
    if (!site) return fail(404, 'Not Found');
    target = new URL(req.url, site);
  }
  const secure = /^(wss|https):$/.test(target.protocol);
  const httpTarget = new URL(target.href.replace(/^ws/, 'http'));
  if (blockedHost(httpTarget, req)) return fail(403, 'Forbidden');
  const port = Number(target.port) || (secure ? 443 : 80);
  const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const lk = req.rawHeaders[i].toLowerCase();
    if (WS_DROP.has(lk) || DROP_REQ_PREFIX.some((x) => lk.startsWith(x))) continue;
    lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
  }
  const ref = proxiedReferer(req);
  lines.push(`Origin: ${ref ? ref.origin : httpTarget.origin}`);
  const cookies = [jar.header(httpTarget), ...(req.headers.cookie || '').split(';').map((x) => x.trim()).filter((x) => x && !x.startsWith(AUTH_COOKIE + '=') && !x.startsWith(SITE_COOKIE + '='))].filter(Boolean);
  if (cookies.length) lines.push(`Cookie: ${cookies.join('; ')}`);
  const h = addHistory({ id: ++seq, time: Date.now(), method: 'GET', url: target.href, headers: lines.slice(1).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]), body: null, notes: ['WebSocket'] });
  const started = Date.now();
  const up = secure ? tls.connect({ host: target.hostname, port, servername: target.hostname, ALPNProtocols: ['http/1.1'] }) : net.connect({ host: target.hostname, port });
  up.setTimeout(20000, () => up.destroy(new Error('timeout')));
  up.once(secure ? 'secureConnect' : 'connect', () => {
    up.setTimeout(0);
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    up.once('data', (chunk) => {
      const first = chunk.toString('latin1').split('\r\n')[0];
      const m = /^HTTP\/1\.1 (\d+)/.exec(first);
      h.status = m ? Number(m[1]) : null;
      h.ms = Date.now() - started;
      h.resBody = '[WebSocket stream]';
      historyVersion++;
    });
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', (e) => {
    h.note = [h.note, 'Error: ' + e.message].filter(Boolean).join(', ');
    historyVersion++;
    if (!socket.destroyed) fail(502, 'Bad Gateway');
  });
  socket.on('close', () => up.destroy());
  up.on('close', () => socket.destroy());
});

server.listen(PORT, () => {
  console.log(`Intercept listening on port ${PORT}${PASSWORD ? '' : ' (PASSWORD is not set, the site will ask you to set it)'}`);
});

module.exports = { server };
