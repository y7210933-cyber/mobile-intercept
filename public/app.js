'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const frame = $('frame');
  const urlInput = $('url');
  const icpt = $('icpt');
  const skip = $('skip');
  let tab = 'browse';
  let pendingIds = [];
  let historyVersion = -1;
  let historyItems = [];
  let sheetData = null;
  let sheetView = 'request';

  // ---------- helpers ----------

  async function api(path, body) {
    const opt = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-mi': '1' }, body: JSON.stringify(body) };
    const r = await fetch('/__mi/api/' + path, opt);
    if (r.status === 401) {
      location.href = '/__mi/login';
      throw new Error('login');
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Request failed');
    return j;
  }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 1600);
  }

  function copy(text) {
    const done = () => toast('Copied');
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text) && done());
    } else if (fallbackCopy(text)) done();
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {}
    ta.remove();
    if (!ok) toast('Copy failed');
    return ok;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function shortUrl(u) {
    try {
      const x = new URL(u);
      return x.host + x.pathname + x.search;
    } catch (e) {
      return u;
    }
  }

  function quote(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'";
  }

  // Turns a raw HTTP request (as shown in the editor) into a curl command.
  function rawToCurl(raw, origUrl) {
    raw = raw.replace(/\r\n/g, '\n');
    const i = raw.indexOf('\n\n');
    const head = i < 0 ? raw : raw.slice(0, i);
    const body = i < 0 ? '' : raw.slice(i + 2);
    const lines = head.split('\n');
    const first = (lines[0] || '').trim().split(/\s+/);
    const method = (first[0] || 'GET').toUpperCase();
    const target = first[1] || '/';
    const o = new URL(origUrl);
    let host = o.host;
    const headers = [];
    for (const line of lines.slice(1)) {
      const c = line.indexOf(':');
      if (c < 1) continue;
      const k = line.slice(0, c).trim();
      const v = line.slice(c + 1).trim();
      const lk = k.toLowerCase();
      if (lk === 'host') host = v;
      else if (lk !== 'content-length') headers.push(k + ': ' + v);
    }
    const url = /^https?:\/\//i.test(target) ? target : o.protocol + '//' + host + target;
    const parts = ['curl'];
    if (method !== 'GET') parts.push('-X ' + method);
    parts.push(quote(url));
    headers.forEach((h) => parts.push('-H ' + quote(h)));
    if (body && method !== 'GET' && method !== 'HEAD') {
      if (/^\[binary body, \d+ bytes/.test(body)) parts.push('--data-binary @body.bin');
      else parts.push('--data-raw ' + quote(body));
    }
    return parts.join(' ');
  }

  // ---------- browsing ----------

  function toProxy(input) {
    let s = input.trim();
    if (!s) return null;
    const looksLikeUrl = /^https?:\/\//i.test(s) || (!/\s/.test(s) && /^[^\s/]+\.[a-z]{2,}([/:?#]|$)/i.test(s)) || /^localhost(:\d+)?([/?#]|$)/i.test(s);
    if (!looksLikeUrl) s = 'https://www.bing.com/search?q=' + encodeURIComponent(s);
    else if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let u;
    try {
      u = new URL(s);
    } catch (e) {
      return null;
    }
    return '/p/' + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash;
  }

  function fromProxy(path) {
    const m = /^\/p\/(https?)\/([^/?#]+)(.*)$/i.exec(path);
    return m ? m[1] + '://' + m[2] + (m[3] || '/') : null;
  }

  function go(input) {
    const p = toProxy(input);
    if (!p) return toast('That address does not look right');
    $('empty').hidden = true;
    frame.src = p;
    setTab('browse');
    urlInput.blur();
  }

  $('go').addEventListener('submit', (e) => {
    e.preventDefault();
    go(urlInput.value);
  });

  // Proxied pages check this to know they are the main page (they then show their real path).
  window.__miApp = true;

  function frameReal() {
    try {
      const w = frame.contentWindow;
      if (w.__miReal) return w.__miReal();
      const l = w.location;
      return fromProxy(l.pathname + l.search + l.hash);
    } catch (e) {
      return null;
    }
  }

  function syncUrl() {
    const real = frameReal();
    if (real) {
      if (document.activeElement !== urlInput) urlInput.value = real;
      try {
        localStorage.setItem('mi_last', real);
      } catch (e) {}
    }
  }
  frame.addEventListener('load', syncUrl);
  // Apps change their address without reloading, so keep the bar up to date.
  setInterval(() => {
    if (frame.src && !document.hidden) syncUrl();
  }, 1000);

  $('back').addEventListener('click', () => {
    try {
      frame.contentWindow.history.back();
    } catch (e) {}
  });
  $('reload').addEventListener('click', () => {
    try {
      if (frame.src) frame.contentWindow.location.reload();
      else go(urlInput.value);
    } catch (e) {
      go(urlInput.value);
    }
  });

  urlInput.addEventListener('focus', () => setTimeout(() => urlInput.select(), 0));
  urlInput.value = localStorage.getItem('mi_last') || '';

  // ---------- tabs ----------

  function setTab(name) {
    tab = name;
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
    document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.id === name));
    if (name === 'history') loadHistory(true);
    if (name === 'ai') loadAi();
    updateBanner();
  }
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  // ---------- intercept ----------

  icpt.addEventListener('change', async () => {
    $('icptLabel').textContent = icpt.checked ? 'On' : 'Off';
    try {
      await api('settings', { intercept: icpt.checked });
      toast(icpt.checked ? 'Intercept is on' : 'Intercept is off, held requests sent');
    } catch (e) {
      toast(e.message);
    }
  });

  skip.addEventListener('change', () => api('settings', { skipStatic: skip.checked }).catch((e) => toast(e.message)));

  $('fwdAll').addEventListener('click', () => api('forward-all', {}).then(poll).catch((e) => toast(e.message)));
  $('dropAll').addEventListener('click', () => api('drop-all', {}).then(poll).catch((e) => toast(e.message)));

  function makeCard(item) {
    const card = el('div', 'card');
    card.dataset.id = item.id;
    const head = el('div', 'card-head');
    head.append(el('span', 'method', item.method), el('span', 'addr', shortUrl(item.url)), el('span', 'kind', item.dest || ''));
    const ta = el('textarea');
    ta.value = item.raw;
    ta.spellcheck = false;
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('autocorrect', 'off');
    const row = el('div', 'row');
    const fwd = el('button', 'btn primary', 'Forward');
    const drop = el('button', 'btn danger', 'Drop');
    const cp = el('button', 'btn', 'Copy');
    const curl = el('button', 'btn', 'Copy curl');
    fwd.onclick = async () => {
      fwd.disabled = true;
      try {
        await api('forward', { id: item.id, raw: ta.value });
        card.remove();
        poll();
      } catch (e) {
        toast(e.message);
        fwd.disabled = false;
      }
    };
    drop.onclick = async () => {
      drop.disabled = true;
      try {
        await api('drop', { id: item.id });
        card.remove();
        poll();
      } catch (e) {
        toast(e.message);
        drop.disabled = false;
      }
    };
    cp.onclick = () => copy(ta.value);
    curl.onclick = () => copy(rawToCurl(ta.value, item.url));
    row.append(fwd, drop, cp, curl);
    card.append(head, ta, row);
    return card;
  }

  function renderQueue(items) {
    const q = $('queue');
    const ids = items.map((i) => String(i.id));
    q.querySelectorAll('.card').forEach((c) => {
      if (!ids.includes(c.dataset.id)) c.remove();
    });
    const have = new Set([...q.querySelectorAll('.card')].map((c) => c.dataset.id));
    items.forEach((it) => {
      if (!have.has(String(it.id))) q.appendChild(makeCard(it));
    });
    $('queueEmpty').textContent = items.length ? '' : icpt.checked ? 'Waiting for requests. Browse a site and they will show up here.' : 'Intercept is off. Turn it on at the top to hold requests.';
  }

  function updateBanner() {
    const n = pendingIds.length;
    const b = $('held');
    b.hidden = !(n && tab !== 'intercept');
    b.textContent = n === 1 ? '1 request is waiting. Tap to review it.' : n + ' requests are waiting. Tap to review them.';
    const badge = $('badge');
    badge.hidden = !n;
    badge.textContent = n;
  }
  $('held').addEventListener('click', () => setTab('intercept'));

  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const s = await api('state');
      if (document.activeElement !== icpt) {
        icpt.checked = s.intercept;
        $('icptLabel').textContent = s.intercept ? 'On' : 'Off';
      }
      skip.checked = s.skipStatic;
      pendingIds = s.pending.map((p) => p.id);
      renderQueue(s.pending);
      updateBanner();
      if (tab === 'history' && s.historyVersion !== historyVersion) loadHistory();
    } catch (e) {
    } finally {
      polling = false;
    }
  }
  setInterval(poll, 1000);
  poll();

  // ---------- AI ----------

  let aiLoaded = false;
  async function loadAi() {
    if (aiLoaded) return;
    try {
      const j = await api('ai');
      $('aiPrompt').textContent = j.prompt;
      $('aiStart').textContent = j.start;
      $('aiMcp').textContent = j.mcp;
      $('aiOpenapi').textContent = j.openapi;
      $('aiKey').textContent = j.key;
      aiLoaded = true;
    } catch (e) {
      toast(e.message);
    }
  }
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copy($(b.dataset.copy).textContent)));

  // ---------- history ----------

  async function loadHistory(force) {
    try {
      const j = await api('history');
      historyItems = j.items;
      historyVersion = j.historyVersion;
      renderHistory();
    } catch (e) {
      if (force) toast(e.message);
    }
  }

  function renderHistory() {
    const box = $('hist');
    const f = $('filter').value.trim().toLowerCase();
    box.textContent = '';
    const list = f ? historyItems.filter((h) => h.url.toLowerCase().includes(f)) : historyItems;
    if (!list.length) {
      box.append(el('p', 'muted center', f ? 'Nothing matches.' : 'No requests yet.'));
      return;
    }
    list.forEach((h) => {
      const row = el('div', 'hrow');
      const st = el('span', 'st ' + (h.status ? 's' + String(h.status)[0] : 'x'), h.status ? String(h.status) : '—');
      const main = el('div', 'hmain');
      const top = el('span', 'addr');
      top.append(el('span', 'method', h.method + ' '), document.createTextNode(shortUrl(h.url)));
      const meta = [new Date(h.time).toLocaleTimeString()];
      if (h.size != null) meta.push(h.size < 1024 ? h.size + ' B' : (h.size / 1024).toFixed(1) + ' KB');
      if (h.ms != null) meta.push(h.ms + ' ms');
      if (h.note) meta.push(h.note);
      main.append(top, el('div', 'hmeta', meta.join(' · ')));
      row.append(st, main);
      row.onclick = () => openDetail(h.id);
      box.append(row);
    });
  }
  $('filter').addEventListener('input', renderHistory);

  $('clearHist').addEventListener('click', () => api('history/clear', {}).then(() => loadHistory(true)).catch((e) => toast(e.message)));

  async function openDetail(id) {
    try {
      sheetData = await api('history/item', { id });
    } catch (e) {
      return toast(e.message);
    }
    $('sheetTitle').textContent = sheetData.method + ' ' + shortUrl(sheetData.url);
    setSheetView('request');
    $('sheet').hidden = false;
  }

  function setSheetView(v) {
    sheetView = v;
    document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
    $('sheetText').textContent = v === 'request' ? sheetData.request : sheetData.response || 'No response (the request was dropped, failed or is still loading).';
  }
  document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setSheetView(b.dataset.v)));
  $('sheetClose').addEventListener('click', () => ($('sheet').hidden = true));
  $('copyReq').addEventListener('click', () => sheetData && copy(sheetData.request));
  $('copyCurl').addEventListener('click', () => sheetData && copy(rawToCurl(sheetData.request, sheetData.url)));
  $('copyRes').addEventListener('click', () => sheetData && copy(sheetData.response || ''));
})();
