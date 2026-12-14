'use strict';

// The AI side of Intercept: a text browser and proxy controls that any AI can use.
//  - Plain links:  GET /ai/<tool>?key=KEY&...   (for chat AIs that can only open web addresses)
//  - JSON API:     same addresses with an X-API-Key or Bearer header, or format=json
//  - MCP server:   POST /mcp  (Claude, ChatGPT connectors, Gemini CLI, Grok API, ...)
//  - OpenAPI:      GET /ai/openapi.json  (ChatGPT custom GPT actions, Gemini function calling, ...)

const crypto = require('crypto');
const { parsePage, describe, formPairs, clean } = require('./html');
const { createJsBrowser } = require('./jsbrowser');

const VERSION = '2.0.0';
const BODY_LIMIT = 8 * 1024 * 1024;
const PART = 12000;
const MAX_SESSIONS = 30;
const BACK_MAX = 25;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const NO_SEND = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'accept-encoding', 'proxy-connection']);

const truthy = (v) => v === true || v === 1 || /^(1|true|yes|on|y)$/i.test(String(v == null ? '' : v));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ToolError extends Error {}

function splitParts(text, size) {
  if (text.length <= size) return [text];
  const parts = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + size);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      if (nl > i + size / 2) end = nl + 1;
    }
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}

function parseHeaderArg(h) {
  const out = [];
  if (!h) return out;
  if (typeof h === 'object') {
    for (const [k, v] of Array.isArray(h) ? h : Object.entries(h)) out.push([String(k), String(v)]);
    return out;
  }
  for (const line of String(h).split(/\r?\n|\\n|\|\|/)) {
    const c = line.indexOf(':');
    if (c > 0) out.push([line.slice(0, c).trim(), line.slice(c + 1).trim()]);
  }
  return out;
}

function looksLikeUrl(s) {
  return /^https?:\/\//i.test(s) || (!/\s/.test(s) && /^[^\s/]+\.[a-z]{2,}([/:?#]|$)/i.test(s)) || /^localhost(:\d+)?([/?#]|$)/i.test(s);
}

function createAgent(ctx) {
  const sessions = new Map();
  const failures = new Map();
  const jsb = createJsBrowser({ ...ctx, ToolError, blocked: (u) => blocked(u) });

  function session(name) {
    name = String(name || 'main').slice(0, 40) || 'main';
    let s = sessions.get(name);
    if (!s) {
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      s = { name, page: null, back: [], jsMode: false };
      sessions.set(name, s);
    }
    return s;
  }

  // ---------- links shown to the AI ----------

  function link(env, tool, params = {}) {
    if (env.mode === 'mcp') {
      const args = Object.entries(params)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(', ');
      return `${tool}(${args})`;
    }
    const q = new URLSearchParams();
    if (env.key) q.set('key', env.key);
    if (env.s && env.s !== 'main') q.set('s', env.s);
    for (const [k, v] of Object.entries(params)) q.set(k, String(v));
    const qs = q.toString();
    return `${env.base}/ai/${tool}${qs ? '?' + qs : ''}`;
  }

  // ---------- fetching ----------

  function blocked(u) {
    const h = u.hostname.toLowerCase();
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http and https addresses work.';
    if (!process.env.ALLOW_LOCAL && (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '[::1]' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)))
      return 'Local and private addresses are blocked.';
    if (ctx.isOwnHost && ctx.isOwnHost(u.host.toLowerCase())) return 'That is this tool itself. Use the /ai tools directly.';
    return null;
  }

  async function readLimited(r, limit) {
    if (!r.body) return { buf: Buffer.alloc(0), truncated: false };
    const reader = r.body.getReader();
    const chunks = [];
    let n = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > limit) {
        chunks.push(Buffer.from(value.subarray(0, value.length - (n - limit))));
        truncated = true;
        try {
          await reader.cancel();
        } catch {}
        break;
      }
      chunks.push(Buffer.from(value));
    }
    return { buf: Buffer.concat(chunks), truncated };
  }

  function buildHeaders(given, u, referer, method, useJar) {
    const map = new Map();
    const put = (k, v) => map.set(k.toLowerCase(), [k, v]);
    put('User-Agent', UA);
    put('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
    put('Accept-Language', 'en-US,en;q=0.9');
    if (referer) {
      put('Referer', referer);
      if (method !== 'GET' && method !== 'HEAD') {
        try {
          put('Origin', new URL(referer).origin);
        } catch {}
      }
    }
    for (const [k, v] of given) {
      if (!NO_SEND.has(k.toLowerCase())) put(k, v);
    }
    if (useJar && !map.has('cookie')) {
      const c = ctx.jar.header(u);
      if (c) put('Cookie', c);
    }
    return [...map.values()];
  }

  async function request({ method = 'GET', url, headers = [], body = null, referer = null, follow = true, useJar = true }) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new ToolError(`"${url}" is not a full web address.`);
    }
    method = String(method || 'GET').toUpperCase();
    const hops = [];
    for (let i = 0; i <= 10; i++) {
      const why = blocked(u);
      if (why) throw new ToolError(why);
      const hdrs = buildHeaders(headers, u, referer, method, useJar);
      const hasBody = body != null && body.length && method !== 'GET' && method !== 'HEAD';
      const item = { id: ctx.nextId(), time: Date.now(), method, url: u.href, headers: hdrs, body: hasBody ? body : null, notes: ['AI'] };
      const h = ctx.addHistory(item);
      const started = Date.now();
      let r;
      try {
        r = await fetch(u, { method, headers: hdrs, body: hasBody ? body : undefined, redirect: 'manual', signal: AbortSignal.timeout(30000) });
      } catch (e) {
        const msg = e.name === 'TimeoutError' ? 'no answer after 30 seconds' : (e.cause && e.cause.message) || e.message;
        h.note = [h.note, 'Error: ' + msg].filter(Boolean).join(', ');
        h.ms = Date.now() - started;
        ctx.bump();
        throw new ToolError(`Could not reach ${u.host}: ${msg}`);
      }
      const setCookies = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
      if (useJar) ctx.jar.store(setCookies, u);
      const resHeaders = [];
      r.headers.forEach((v, k) => {
        if (k !== 'set-cookie') resHeaders.push([k, v]);
      });
      for (const c of setCookies) resHeaders.push(['set-cookie', c]);
      h.status = r.status;
      h.statusText = r.statusText || '';
      h.resHeaders = resHeaders;
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      const loc = r.headers.get('location');
      const redirect = follow && loc && [301, 302, 303, 307, 308].includes(r.status);
      const { buf, truncated } = redirect ? { buf: Buffer.alloc(0), truncated: false } : await readLimited(r, BODY_LIMIT);
      if (redirect) {
        try {
          await r.body?.cancel();
        } catch {}
      }
      h.size = buf.length;
      h.ms = Date.now() - started;
      h.resBody = ctx.isTextType(ct) || /html/.test(ct) ? ctx.decodeText(buf.subarray(0, 64 * 1024), ctx.charsetOf(ct, null)) : `[${ct || 'binary'} body, ${buf.length} bytes]`;
      ctx.bump();
      if (redirect) {
        const next = new URL(loc, u);
        hops.push(`${r.status} → ${next.href}`);
        if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === 'POST')) {
          method = 'GET';
          body = null;
          headers = headers.filter(([k]) => !/^content-type$/i.test(k));
        }
        u = next;
        continue;
      }
      return { status: r.status, statusText: r.statusText || '', headers: resHeaders, url: u.href, body: buf, ct, hops, truncated, method };
    }
    throw new ToolError('Too many redirects (more than 10).');
  }

  function bodyAsText(res) {
    const t = ctx.decodeText(res.body, ctx.charsetOf(res.ct, /html/.test(res.ct) ? res.body : null));
    if (/json/.test(res.ct) && t.length < 600000) {
      try {
        return JSON.stringify(JSON.parse(t), null, 2);
      } catch {}
    }
    return t;
  }

  // ---------- pages ----------

  async function loadPage(sess, opts, depth = 0) {
    const res = await request(opts);
    const kind = /text\/html|application\/xhtml/.test(res.ct) || (!res.ct && /^\s*</.test(res.body.subarray(0, 200).toString())) ? 'html' : ctx.isTextType(res.ct) || !res.ct ? 'text' : 'bin';
    let page;
    if (kind === 'html') {
      const html = bodyAsText(res);
      const p = parsePage(html, res.url);
      page = { url: res.url, status: res.status, contentType: res.ct, kind, title: p.title, text: p.text, elements: p.elements, forms: p.forms, html: html.slice(0, 3 * 1024 * 1024) };
      if (p.refresh && p.refresh.url && p.refresh.delay <= 3 && p.refresh.url !== res.url && depth < 3) {
        return loadPage(sess, { method: 'GET', url: p.refresh.url, referer: res.url }, depth + 1);
      }
    } else if (kind === 'text') {
      const t = bodyAsText(res);
      page = { url: res.url, status: res.status, contentType: res.ct, kind, title: '', text: t, elements: [], forms: [], html: t.slice(0, 3 * 1024 * 1024) };
    } else {
      page = { url: res.url, status: res.status, contentType: res.ct, kind, title: '', text: `[This is a ${res.ct || 'binary'} file, ${res.body.length} bytes${res.truncated ? ' or more' : ''}. It can not be shown as text.]`, elements: [], forms: [], html: '' };
    }
    page.hops = res.hops;
    page.method = res.method;
    page.truncated = res.truncated;
    if (sess.page) {
      sess.back.push(sess.page);
      if (sess.back.length > BACK_MAX) sess.back.shift();
    }
    sess.page = page;
    return page;
  }

  function jsPage(sess, snap, status) {
    const p = parsePage(snap.html, snap.url, { js: true });
    const page = {
      url: snap.url,
      status: status || (sess.page && sess.page.js ? sess.page.status : 200),
      contentType: 'text/html',
      kind: 'html',
      js: true,
      title: snap.title || p.title,
      text: p.text,
      mainText: p.mainText,
      elements: p.elements,
      forms: p.forms,
      html: snap.html.slice(0, 3 * 1024 * 1024),
      dialogs: snap.dialogs || [],
      method: 'GET',
      hops: [],
    };
    if (sess.page && sess.page.url !== page.url) {
      sess.back.push(sess.page);
      if (sess.back.length > BACK_MAX) sess.back.shift();
    }
    sess.page = page;
    return page;
  }

  function needJs(sess, env, what) {
    const page = needPage(sess, env);
    if (!page.js) throw new ToolError(`${what} only works in JavaScript mode. Open the page with js=1 first: ${link(env, 'open', { url: page.url, js: 1 })}`);
    return page;
  }

  function needPage(sess, env) {
    if (!sess.page) throw new ToolError(`No page is open${sess.name !== 'main' ? ` in session "${sess.name}"` : ''} yet. Open one first: ${link(env, 'open', { url: 'example.com' })}`);
    return sess.page;
  }

  function getEl(page, n, env) {
    const i = Number(n);
    const el = Number.isInteger(i) ? page.elements.find((e) => e.n === i) : null;
    if (!el) throw new ToolError(`There is no item [${n}] on this page.${page.elements.length ? ` Items go from 1 to ${Math.max(...page.elements.map((e) => e.n))}.` : ''} See the page again: ${link(env, 'page')}`);
    return el;
  }

  function formButtons(page, form) {
    return page.elements.filter((e) => e.kind === 'button' && e.form === form.idx && e.btype !== 'button');
  }

  function nextSteps(env, page) {
    if (env.mode === 'mcp') {
      return `NEXT: click(n) a link or button · type(n, text, submit=true) into a box · back() · find(q) · ask(q) · page(part, main) for more text · fetch(url) for raw HTTP.${page && page.js ? ' JavaScript mode: scroll(dir) · key(key) · wait(seconds) · js(code) · screenshot().' : ' Page needs JavaScript? open(url, js=true).'}`;
    }
    const L = [
      'WHAT YOU CAN DO NEXT (open one of these addresses, change the CAPITAL words):',
      `- Click item N: ${link(env, 'click', { n: 'N' })}`,
      `- Type into box N: ${link(env, 'type', { n: 'N', text: 'YOUR_TEXT' })}  (add &submit=1 to also send the form)`,
      `- Open another site: ${link(env, 'open', { url: 'ADDRESS' })}`,
      `- Back: ${link(env, 'back')}   - Find words: ${link(env, 'find', { q: 'WORDS' })}`,
      `- Ask how to do something: ${link(env, 'ask', { q: 'how do I log in' })}`,
      `- Full guide: ${link(env, 'help')}`,
    ];
    if (page && page.js) L.push(`- JavaScript mode is on: scroll ${link(env, 'scroll', { dir: 'down' })} · press a key ${link(env, 'key', { key: 'Enter' })} · wait ${link(env, 'wait', { seconds: 3 })} · run code ${link(env, 'js', { code: 'document.title' })} · picture ${link(env, 'screenshot')}`);
    else if (page && page.kind === 'html') L.push(`- Page looks empty or broken? Open it with JavaScript: ${link(env, 'open', { url: page.url, js: 1 })}`);
    if (page && page.elements.length && !env.urls) L.push(`- Want a ready link for every item? Add &urls=1: ${link(env, 'page', { urls: 1 })}`);
    return L.join('\n');
  }

  function elementLinks(env, page, text) {
    const nums = [...new Set([...text.matchAll(/\[(\d+): /g)].map((m) => Number(m[1])))];
    const out = ['ITEM LINKS (open one to use that item):'];
    for (const n of nums) {
      const el = page.elements.find((e) => e.n === n);
      if (!el) continue;
      if (el.kind === 'input' || el.kind === 'textarea') out.push(`[${n}] type: ${link(env, 'type', { n, text: '' })}YOUR_TEXT   (send too: ${link(env, 'type', { n, submit: 1, text: '' })}YOUR_TEXT)`);
      else if (el.kind === 'select') out.push(`[${n}] choose: ${link(env, 'type', { n, text: '' })}OPTION`);
      else out.push(`[${n}] ${clean(el.text || el.label || el.name || el.kind).slice(0, 50)}: ${link(env, 'click', { n })}`);
    }
    return out.join('\n');
  }

  function renderPage(page, env, args, note) {
    const size = clamp(Number(args.max) || PART, 2000, 60000);
    const useMain = truthy(args.main) && page.mainText;
    const parts = splitParts((useMain ? page.mainText : page.text) || '', size);
    const part = clamp(Number(args.part) || 1, 1, parts.length);
    const text = parts[part - 1] || '';
    const L = [];
    if (note) L.push(note, '');
    L.push(`PAGE: ${page.title || '(no title)'}`);
    L.push(`URL: ${page.url}`);
    const info = [`status ${page.status}`];
    if (page.kind !== 'html') info.push(page.contentType || 'no content type');
    if (page.kind === 'html') info.push(`${page.elements.length} numbered items${page.js ? '' : `, ${page.forms.length} forms`}`);
    if (page.js) info.push('JavaScript mode');
    if (useMain) info.push('main content only');
    if (parts.length > 1) info.push(`part ${part} of ${parts.length}`);
    if (page.hops && page.hops.length) info.push(`redirected ${page.hops.length}x`);
    L.push(info.join(' · '));
    if (page.status >= 400) L.push(`NOTE: the site answered with error ${page.status}.`);
    if (!page.js && page.kind === 'html' && page.text.length < Math.min(400, page.html.length / 40) && /<script/i.test(page.html)) {
      L.push('NOTE: very little text. This page probably builds itself with JavaScript. Open it in JavaScript mode: ' + link(env, 'open', { url: page.url, js: 1 }));
    }
    if (page.dialogs && page.dialogs.length) L.push('The page showed a popup message (it was accepted): ' + page.dialogs.join(' | '));
    if (!useMain && page.mainText && part === 1 && page.text.length > page.mainText.length + 1500) L.push(`TIP: skip menus and show only the main content: ${link(env, 'page', { main: 1 })}`);
    L.push('', text.trim() || '(this page has no readable text)', '');
    if (part < parts.length) L.push(`--- There is more text. Next part: ${link(env, 'page', useMain ? { part: part + 1, main: 1 } : { part: part + 1 })} ---`, '');
    if (env.urls && page.elements.length) L.push(elementLinks(env, page, text), '');
    L.push(nextSteps(env, page));
    return {
      text: L.join('\n'),
      data: {
        page: {
          url: page.url,
          title: page.title,
          status: page.status,
          part,
          parts: parts.length,
          items: page.elements.map(publicEl),
        },
      },
    };
  }

  function publicEl(e) {
    const o = { n: e.n, kind: e.kind };
    for (const k of ['text', 'href', 'name', 'type', 'value', 'label', 'checked', 'form']) if (e[k] !== undefined && e[k] !== '') o[k] = e[k];
    if (o.type === 'password' && o.value) o.value = '••••';
    if (e.options) o.options = e.options.map((x) => x.label || x.value);
    return o;
  }

  function encodeMultipart(pairs) {
    const boundary = '----InterceptAI' + crypto.randomBytes(8).toString('hex');
    let s = '';
    for (const [k, v] of pairs) s += `--${boundary}\r\nContent-Disposition: form-data; name="${k.replace(/"/g, '%22')}"\r\n\r\n${v}\r\n`;
    s += `--${boundary}--\r\n`;
    return { body: Buffer.from(s, 'utf8'), type: `multipart/form-data; boundary=${boundary}` };
  }

  async function submitForm(sess, page, form, button, env, args) {
    if (button && button.disabled) throw new ToolError(`Button [${button.n}] is disabled on the page.`);
    const pairs = formPairs(form, button);
    const extra = args && args._extra ? args._extra : [];
    for (const p of extra) pairs.push(p);
    const action = (button && button.formaction) || form.action;
    const method = (button && button.formmethod) || form.method;
    let p;
    if (method === 'GET') {
      const u = new URL(action);
      u.search = new URLSearchParams(pairs).toString();
      u.hash = '';
      p = await loadPage(sess, { method: 'GET', url: u.href, referer: page.url });
    } else if (form.enctype === 'multipart/form-data') {
      const mp = encodeMultipart(pairs);
      p = await loadPage(sess, { method: 'POST', url: action, referer: page.url, body: mp.body, headers: [['Content-Type', mp.type]] });
    } else {
      p = await loadPage(sess, { method: 'POST', url: action, referer: page.url, body: Buffer.from(new URLSearchParams(pairs).toString()), headers: [['Content-Type', 'application/x-www-form-urlencoded']] });
    }
    const shown = pairs.map(([k, v]) => `${k}=${/pass/i.test(k) ? '••••' : String(v).slice(0, 40)}`).join('&');
    return renderPage(p, env, args || {}, `Sent form ${form.idx} (${method} ${action}) with: ${shown || '(no fields)'}`);
  }

  // ---------- help text ----------

  function sections(env) {
    const L = (t, p) => link(env, t, p);
    const http = env.mode !== 'mcp';
    return [
      {
        title: 'What this tool is',
        keys: 'what is this tool about intro start begin overview browser proxy',
        body: `A text web browser and an intercepting proxy (like Burp Suite) that you control by ${http ? 'opening web addresses' : 'calling tools'}. It opens pages for you and shows them as plain text. Every link, button and form field gets a number like [5: link "Sign in"]. You click and type by number. Cookies are kept between steps, so logins stay logged in. It does NOT run JavaScript, so it works best on normal websites, search results, forms, docs, wikis and APIs.`,
      },
      {
        title: 'Open a page or search the web',
        keys: 'open go visit url website address load page search google find web query',
        body: `Open a site: ${L('open', { url: 'example.com' })}\nSearch the web (Bing): ${L('search', { q: 'best pizza recipe' })}\nOpening words that are not an address also searches. Long pages come in parts: ${L('page', { part: 2 })}. Show the open page again: ${L('page')}.`,
      },
      {
        title: 'Click links and buttons',
        keys: 'click press tap link button follow navigate next submit',
        body: `Click item 5: ${L('click', { n: 5 })}\nLinks open the new page. A button inside a form sends that form. Clicking a checkbox turns it on or off, clicking a radio button picks it (nothing is sent until you press the form's button).`,
      },
      {
        title: 'Type into boxes and send forms',
        keys: 'type write fill enter text input box field form send submit textarea value',
        body: `Type into box 3: ${L('type', { n: 3, text: 'hello world' })}\nType and send right away (like pressing Enter): ${L('type', { n: 3, text: 'hello', submit: 1 })}\nOr press the form's button with ${L('click', { n: 'N' })}. You can also fill many fields by name at once and send: ${L('submit', { n: 3, fields: 'user=me&pass=secret' })} (fields uses the form's name= values; URL-encode it).${http ? ' In addresses, write spaces as + or %20, and encode & as %26 inside text.' : ''}`,
      },
      {
        title: 'Checkboxes, radio buttons and dropdowns',
        keys: 'checkbox check tick radio option dropdown select choose menu pick',
        body: `Checkbox or radio: click it, ${L('click', { n: 'N' })}. Dropdown: type the option's text or value, ${L('type', { n: 'N', text: 'Blue' })}.`,
      },
      {
        title: 'Log in to a website',
        keys: 'login log in sign in signin account password username email auth session cookie',
        body: `1) Open the login page. 2) Type the username into its box: ${L('type', { n: 'N', text: 'USERNAME' })}. 3) Type the password: ${L('type', { n: 'M', text: 'PASSWORD', submit: 1 })}. 4) Check the page that comes back. The site's cookies are saved, so later pages stay logged in. Only log in with accounts the user gave you. Logins that need JavaScript, captchas or passkeys will not work here.`,
      },
      {
        title: 'Long pages, menus and parts',
        keys: 'long page parts more next menu main content article skip navigation wikipedia',
        body: `Long pages come in parts: ${L('page', { part: 2 })}. To skip menus, sidebars and footers and read only the main content: ${L('page', { main: 1 })} (main=1 also works on open).`,
      },
      {
        title: 'Find things on the page, or ask for help',
        keys: 'find search text word page look where locate ask help how question',
        body: `Find words on the open page: ${L('find', { q: 'price' })}\nAsk how to do something (this guide plus matching parts of the page): ${L('ask', { q: 'how do I log in' })}\nSee the page's HTML: ${L('source')}`,
      },
      {
        title: 'Pages that need JavaScript (apps, modern sites)',
        keys: 'javascript js empty blank app spa react loading nothing shows dynamic real browser chrome chromium scroll key wait screenshot',
        body: `Normal mode is fast but does not run JavaScript. If a page is empty, broken, or its buttons "need JavaScript", open it in JavaScript mode, a real Chrome browser: ${L('open', { url: 'example.com', js: 1 })}. The tab stays in JavaScript mode until you open with js=0. Then click and type work like a person (typing fires the page's events, submit=1 presses Enter), and you also get: scroll ${L('scroll', { dir: 'down' })}, press a key ${L('key', { key: 'Escape' })}, wait for loading ${L('wait', { seconds: 3 })}, run code in the page ${L('js', { code: 'document.title' })}, and a picture ${L('screenshot')}. Every request the page makes is saved in History (marked "AI js"), which shows you the site's hidden API. JavaScript mode is slower, does not load images, and closes after 4 idle minutes.`,
      },
      {
        title: 'Raw HTTP requests: fetch, send, replay',
        keys: 'http request api raw curl fetch post put delete json headers body send replay repeater burp',
        body: `fetch sends one request and shows the full response (status, headers, body):\n${L('fetch', { url: 'https://httpbin.org/post', method: 'POST', headers: 'Content-Type: application/json', body: '{"a":1}' })}\nSeparate several headers with a new line (%0A). Cookies from the jar are added unless you send a Cookie header or cookies=0.\nsend takes a raw HTTP request text (like Burp Repeater): ${L('send', { raw: 'GET /get HTTP/1.1%0AHost: httpbin.org' })}\nReplay a request from History by number, optionally changed: ${L('send', { id: 42 })}`,
      },
      {
        title: 'Intercept requests from the user\'s phone',
        keys: 'intercept hold pending queue forward drop edit modify tamper burp phone browser proxy',
        body: `The user browses on their phone in the Intercept app. With intercept on, each request their browser makes waits until someone decides. Turn on: ${L('intercept', { on: 1 })} (off: on=0, which also sends everything waiting).\nSee waiting requests (waits up to 25 seconds for one to arrive): ${L('pending', { wait: 20 })}\nSend one as is: ${L('forward', { id: 'ID' })} or changed: ${L('forward', { id: 'ID', raw: 'EDITED_RAW_REQUEST' })}\nBlock one: ${L('drop', { id: 'ID' })}. id=all works for both. Decide fast: the phone gives up after about a minute. Your own browsing here is never held.`,
      },
      {
        title: 'History of requests',
        keys: 'history log requests list previous traffic responses status',
        body: `List recent requests (yours are marked AI, the phone's are not): ${L('history', { n: 30 })}. Filter: ${L('history', { q: 'login' })}. Full request and response: ${L('request', { id: 'ID' })}.`,
      },
      {
        title: 'Cookies',
        keys: 'cookie cookies session token jar logout clear set',
        body: `See cookies for a site: ${L('cookies', { host: 'example.com' })}. Clear them (log out): ${L('cookies', { host: 'example.com', clear: 1 })}. Set one: ${L('cookies', { url: 'https://example.com', set: 'name=value' })}. The phone app and you share the same cookie jar.`,
      },
      {
        title: 'Several tabs at once',
        keys: 'tab tabs session sessions multiple parallel window',
        body: `Add s=NAME to keep separate pages, like tabs: ${L('open', { url: 'example.com', s: 'tab2' })}. Without s you use the tab called "main". Cookies are shared by all tabs.`,
      },
      ...(http
        ? [
            {
              title: 'Tips for chat AIs that can only open links',
              keys: 'tips chat chatgpt grok gemini link open url cached same answer cannot open error',
              body: `Every answer ends with ready-made links for the next step. If you can only open links you have already seen, add &urls=1 to get a link for every item on the page. If you get the same old answer again, your tool may have cached it: add &t=2 (then t=3, ...) to make the address new. If the first request is slow, the server was asleep: try again after a minute.`,
            },
          ]
        : []),
      {
        title: 'Other ways to connect',
        keys: 'connect mcp openapi schema json api key header bearer gpt actions function calling integrate',
        body: `JSON instead of text: add format=json, or send the key in an X-API-Key or "Authorization: Bearer" header. MCP server (streamable HTTP): ${env.base}/mcp${env.key ? '?key=' + env.key : ''}. OpenAPI schema for GPT actions / function calling: ${env.base}/ai/openapi.json. Every tool also accepts POST with a JSON body of the same parameters.`,
      },
      {
        title: 'Be careful',
        keys: 'rules safety permission allowed legal careful',
        body: 'Only test, intercept or change requests on sites the user owns or has permission to test. Do not buy, delete, post or send messages unless the user asked for it.',
      },
    ];
  }

  function guide(env) {
    const intro =
      env.mode === 'mcp'
        ? 'INTERCEPT FOR AI: a text web browser and intercepting proxy.'
        : `INTERCEPT FOR AI: a text web browser and intercepting proxy you use by opening web addresses.${env.key ? '' : '\nYou need the key: add ?key=YOUR_KEY to every address (the user can copy it from the AI tab of the Intercept app).'}`;
    const quick =
      env.mode === 'mcp'
        ? ''
        : `\nQUICK START: open ${link(env, 'open', { url: 'example.com', s: 'YOURNAME' })} then click items by number with ${link(env, 'click', { n: 1, s: 'YOURNAME' })}\nPut your own name in s= (like s=grok) so other AIs using this tool do not click on your page. The links in each answer keep it for you.\n`;
    return [intro, quick, ...sections(env).map((s) => `## ${s.title}\n${s.body}`)].join('\n\n');
  }

  function words(s) {
    return String(s || '')
      .toLowerCase()
      .split(/[^a-z0-9֐-׿]+/)
      .filter((w) => w.length > 1 && !['the', 'do', 'how', 'to', 'can', 'is', 'it', 'on', 'in', 'of', 'and', 'or', 'an', 'my', 'me', 'this', 'that', 'what', 'with', 'for', 'you', 'page', 'site'].includes(w));
  }

  // ---------- tools ----------

  const S = { s: { type: 'string', desc: 'Tab name, to keep several pages open (default "main")' } };
  const VIEW = {
    part: { type: 'integer', desc: 'Which part of a long page to show (1, 2, ...)' },
    main: { type: 'boolean', desc: 'Show only the main content, without menus and footers' },
    urls: { type: 'boolean', desc: 'Also list a ready-made link for every item (for AIs that can only open links they were given)' },
  };

  const TOOLS = [
    {
      name: 'help',
      desc: 'The full guide: how to browse, click, type, log in, intercept and send raw requests. Read this first.',
      params: { q: { type: 'string', desc: 'Optional topic to look up' } },
      run(a, env) {
        if (a.q) return TOOLS_BY.ask.run(a, env);
        return { text: guide(env) };
      },
    },
    {
      name: 'open',
      desc: 'Open a web page and read it as text. Links, buttons and fields are numbered so you can click or type into them. Words that are not an address are searched on the web. js=true uses a real browser that runs JavaScript.',
      params: {
        url: { type: 'string', desc: 'Address like example.com or https://..., a path like /about on the open site, or search words', required: true },
        js: { type: 'boolean', desc: 'true: real browser with JavaScript (for apps and modern sites, slower). false: fast text mode. Stays on for this tab until you set it again.' },
        ...S,
        ...VIEW,
      },
      async run(a, env, sess) {
        let s = String(a.url || '').trim();
        if (!s) throw new ToolError('Give an address: ' + link(env, 'open', { url: 'example.com' }));
        let url;
        if (sess.page && /^(\/|\.\/|\.\.\/|\?|#)/.test(s)) url = new URL(s, sess.page.url).href;
        else if (looksLikeUrl(s)) url = /^https?:\/\//i.test(s) ? s : 'https://' + s;
        else url = 'https://www.bing.com/search?q=' + encodeURIComponent(s);
        if (a.js !== undefined && a.js !== '') sess.jsMode = truthy(a.js);
        if (sess.jsMode) {
          const snap = await jsb.open(sess.name, url);
          return renderPage(jsPage(sess, snap, snap.status), env, a, 'Opened in JavaScript mode (a real browser).');
        }
        const p = await loadPage(sess, { method: 'GET', url });
        return renderPage(p, env, a);
      },
    },
    {
      name: 'search',
      desc: 'Search the web (Bing) and show the results as a page you can click.',
      params: { q: { type: 'string', desc: 'What to search for', required: true }, ...S, ...VIEW },
      async run(a, env, sess) {
        if (!a.q) throw new ToolError('Say what to search for: ' + link(env, 'search', { q: 'WORDS' }));
        const bing = 'https://www.bing.com/search?q=' + encodeURIComponent(a.q) + '&setlang=en';
        if (sess.jsMode && jsb.has(sess.name)) return renderPage(jsPage(sess, await jsb.open(sess.name, bing)), env, a);
        let p;
        try {
          p = await loadPage(sess, { method: 'GET', url: bing });
        } catch (e) {
          p = await loadPage(sess, { method: 'GET', url: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(a.q) });
        }
        return renderPage(p, env, a);
      },
    },
    {
      name: 'page',
      desc: 'Show the open page again (another part of a long page, or with item links).',
      params: { ...S, ...VIEW, max: { type: 'integer', desc: 'Characters per part (2000-60000, default 12000)' } },
      run(a, env, sess) {
        return renderPage(needPage(sess, env), env, a);
      },
    },
    {
      name: 'click',
      desc: 'Click item number n on the open page: follow a link, press a button (sends its form), or tick a checkbox or radio button.',
      params: { n: { type: 'integer', desc: 'The item number shown like [5: ...]', required: true }, double: { type: 'boolean', desc: 'JavaScript mode: double-click' }, ...S, ...VIEW },
      async run(a, env, sess) {
        const page = needPage(sess, env);
        const el = getEl(page, a.n, env);
        if (page.js) {
          const snap = await jsb.click(sess.name, el.n, truthy(a.double));
          return renderPage(jsPage(sess, snap), env, a, `${truthy(a.double) ? 'Double-clicked' : 'Clicked'} [${el.n}] "${clean(el.text || el.label || el.name || el.kind)}".`);
        }
        if (el.kind === 'link' || el.kind === 'frame') {
          const p = await loadPage(sess, { method: 'GET', url: el.href, referer: page.url });
          return renderPage(p, env, a, `Clicked [${el.n}] "${el.text}".`);
        }
        if (el.kind === 'button') {
          if (!el.form) {
            throw new ToolError(
              `Button [${el.n}] "${el.text}" is not part of a form, so it only works with JavaScript, which this text browser does not run. Try a link instead, look at the HTML (${link(env, 'source')}), or call the site's API with fetch. More: ${link(env, 'ask', { q: 'javascript' })}`
            );
          }
          return submitForm(sess, page, page.forms[el.form - 1], el, env, a);
        }
        if (el.kind === 'checkbox') {
          el.checked = !el.checked;
          return { text: `${describe(el)}\nNothing was sent yet. Press the form's button to send.${submitHint(page, el, env)}` };
        }
        if (el.kind === 'radio') {
          const group = el.form ? page.forms[el.form - 1].fields : page.elements;
          for (const f of group) if (f.type === 'radio' && f.name === el.name) f.checked = false;
          el.checked = true;
          return { text: `${describe(el)}\nNothing was sent yet.${submitHint(page, el, env)}` };
        }
        if (el.kind === 'input' || el.kind === 'textarea') throw new ToolError(`[${el.n}] is a text box. Type into it: ${link(env, 'type', { n: el.n, text: 'YOUR_TEXT' })}`);
        if (el.kind === 'select') throw new ToolError(`[${el.n}] is a dropdown. Choose an option by typing it: ${link(env, 'type', { n: el.n, text: 'OPTION' })}`);
        throw new ToolError(`[${el.n}] is a file upload, which is not supported.`);
      },
    },
    {
      name: 'type',
      desc: 'Type text into box n (or choose a dropdown option by its text). With submit=true the form is sent right away, like pressing Enter.',
      params: {
        n: { type: 'integer', desc: 'The box number', required: true },
        text: { type: 'string', desc: 'What to type (replaces what is in the box)', required: true },
        submit: { type: 'boolean', desc: 'Send the form after typing' },
        ...S,
        ...VIEW,
      },
      async run(a, env, sess) {
        const page = needPage(sess, env);
        const el = getEl(page, a.n, env);
        const text = a.text == null ? '' : String(a.text);
        if (page.js) {
          if (!['input', 'textarea', 'select', 'checkbox'].includes(el.kind) && !(el.kind === 'button' && el.btype === 'js'))
            throw new ToolError(`[${el.n}] is a ${el.kind}, you can not type into it. Click it: ${link(env, 'click', { n: el.n })}`);
          const snap = await jsb.type(sess.name, el.n, text, truthy(a.submit));
          const before = page.url;
          const np = jsPage(sess, snap);
          if (truthy(a.submit)) return renderPage(np, env, a, `Typed into [${el.n}] and pressed Enter.`);
          if (np.url !== before) return renderPage(np, env, a, `Typing into [${el.n}] made the page go to a new address.`);
          const now = np.elements.find((e) => e.n === el.n);
          return { text: `Typed. Now: ${now ? describe(now) : `[${el.n}]`}\nNothing was sent yet. Press Enter with submit=1, or click the button. See the page: ${link(env, 'page')}` };
        }
        if (el.kind === 'input' || el.kind === 'textarea') el.value = text;
        else if (el.kind === 'select') {
          const t = text.toLowerCase().trim();
          const o =
            el.options.find((x) => (x.value || '') === text || x.label === text) ||
            el.options.find((x) => x.label.toLowerCase() === t || String(x.value || '').toLowerCase() === t) ||
            el.options.find((x) => x.label.toLowerCase().includes(t));
          if (!o) throw new ToolError(`No option "${text}" in [${el.n}]. Options: ${el.options.map((x) => x.label || x.value).join(' | ')}`);
          if (!el.multiple) el.options.forEach((x) => (x.selected = false));
          o.selected = true;
        } else if (el.kind === 'checkbox') el.checked = truthy(text);
        else throw new ToolError(`[${el.n}] is a ${el.kind}, you can not type into it.${el.kind === 'link' || el.kind === 'button' ? ' Click it: ' + link(env, 'click', { n: el.n }) : ''}`);
        if (truthy(a.submit)) {
          if (!el.form) throw new ToolError(`Typed into [${el.n}], but it is not inside a form, so it can not be sent without JavaScript.`);
          const form = page.forms[el.form - 1];
          return submitForm(sess, page, form, formButtons(page, form)[0] || null, env, a);
        }
        return { text: `Typed. Now: ${describe(el)}\nNothing was sent yet.${submitHint(page, el, env)}` };
      },
    },
    {
      name: 'submit',
      desc: 'Send a form. Pick it by any item number inside it (n) or by form number. Optionally fill fields by their name= first.',
      params: {
        n: { type: 'integer', desc: 'Any item in the form (if it is a button, that button is pressed)' },
        form: { type: 'integer', desc: 'Form number (1 = first form on the page)' },
        fields: { type: 'string', desc: 'Fields to set first, as name=value&name2=value2 (URL-encoded) or a JSON object' },
        ...S,
        ...VIEW,
      },
      async run(a, env, sess) {
        const page = needPage(sess, env);
        if (page.js) throw new ToolError(`In JavaScript mode, fill boxes with type and press the button with click (or type with submit=1 to press Enter).`);
        let form;
        let button = null;
        if (a.n) {
          const el = getEl(page, a.n, env);
          if (!el.form) throw new ToolError(`[${el.n}] is not inside a form.`);
          form = page.forms[el.form - 1];
          if (el.kind === 'button') button = el;
        } else if (a.form) {
          form = page.forms[Number(a.form) - 1];
          if (!form) throw new ToolError(`There is no form ${a.form}. This page has ${page.forms.length} forms.`);
        } else if (page.forms.length === 1) form = page.forms[0];
        else throw new ToolError(`Say which form: give n (an item in it) or form (1 to ${page.forms.length}).`);
        let pairs = [];
        if (a.fields) {
          if (typeof a.fields === 'object') pairs = Object.entries(a.fields).map(([k, v]) => [k, String(v)]);
          else {
            let f = String(a.fields).trim();
            if (f.startsWith('{')) {
              try {
                pairs = Object.entries(JSON.parse(f)).map(([k, v]) => [k, String(v)]);
              } catch {
                throw new ToolError('fields is not valid JSON.');
              }
            } else pairs = [...new URLSearchParams(f)];
          }
        }
        const extra = [];
        for (const [k, v] of pairs) {
          const fs = form.fields.filter((x) => x.name === k);
          if (!fs.length) extra.push([k, v]);
          for (const fld of fs) {
            if (fld.type === 'checkbox') fld.checked = truthy(v) || v === fld.value;
            else if (fld.type === 'radio') fld.checked = fld.value === v;
            else if (fld.type === 'select') fld.options.forEach((o) => (o.selected = (o.value ?? o.label) === v || o.label === v));
            else fld.value = v;
          }
        }
        if (!button) button = formButtons(page, form)[0] || null;
        return submitForm(sess, page, form, button, env, { ...a, _extra: extra });
      },
    },
    {
      name: 'back',
      desc: 'Go back to the previous page.',
      params: { reload: { type: 'boolean', desc: 'Load it again from the site instead of from memory' }, ...S, ...VIEW },
      async run(a, env, sess) {
        if (sess.page && sess.page.js && jsb.has(sess.name)) {
          const snap = await jsb.back(sess.name);
          const p = jsPage(sess, snap);
          sess.back.pop();
          return renderPage(p, env, a, 'Went back.');
        }
        if (!sess.back.length) throw new ToolError('There is no previous page.');
        const prev = sess.back.pop();
        if (truthy(a.reload) && prev.method === 'GET') {
          sess.page = null;
          const p = await loadPage(sess, { method: 'GET', url: prev.url });
          return renderPage(p, env, a, 'Went back (loaded again).');
        }
        sess.page = prev;
        return renderPage(prev, env, a, 'Went back (from memory, add reload=1 to load it again).');
      },
    },
    {
      name: 'scroll',
      desc: 'JavaScript mode: scroll the page (loads more on endless pages) and show it again.',
      params: { dir: { type: 'string', desc: 'down (default), up, top or bottom' }, ...S, ...VIEW },
      async run(a, env, sess) {
        needJs(sess, env, 'Scrolling');
        const d = ['up', 'top', 'bottom'].includes(String(a.dir)) ? String(a.dir) : 'down';
        return renderPage(jsPage(sess, await jsb.scroll(sess.name, d)), env, a, `Scrolled ${d}.`);
      },
    },
    {
      name: 'key',
      desc: 'JavaScript mode: press a key, like Enter, Escape, Tab, ArrowDown, PageDown.',
      params: { key: { type: 'string', desc: 'Key name', required: true }, ...S, ...VIEW },
      async run(a, env, sess) {
        needJs(sess, env, 'Pressing keys');
        let snap;
        try {
          snap = await jsb.key(sess.name, String(a.key || 'Enter'));
        } catch (e) {
          if (e instanceof ToolError) throw e;
          throw new ToolError(`Unknown key "${a.key}". Use names like Enter, Escape, Tab, ArrowDown, Backspace.`);
        }
        return renderPage(jsPage(sess, snap), env, a, `Pressed ${a.key}.`);
      },
    },
    {
      name: 'wait',
      desc: 'JavaScript mode: wait a few seconds for the page to finish loading, then show it.',
      params: { seconds: { type: 'integer', desc: '1 to 20 (default 3)' }, ...S, ...VIEW },
      async run(a, env, sess) {
        needJs(sess, env, 'Waiting');
        const sec = clamp(Number(a.seconds) || 3, 1, 20);
        return renderPage(jsPage(sess, await jsb.wait(sess.name, sec)), env, a, `Waited ${sec} seconds.`);
      },
    },
    {
      name: 'js',
      desc: 'JavaScript mode: run JavaScript code in the page and get the result (for reading data or doing things the buttons cannot).',
      params: { code: { type: 'string', desc: 'Code, like document.title or return [...document.links].map(a => a.href)', required: true }, ...S },
      async run(a, env, sess) {
        needJs(sess, env, 'Running code');
        if (!a.code) throw new ToolError('Give code to run.');
        const out = await jsb.run(sess.name, a.code);
        jsPage(sess, out.snap);
        const r = String(out.result);
        return { text: `RESULT:\n${r.length > 20000 ? r.slice(0, 20000) + '\n…(cut)' : r}\n\nSee the page: ${link(env, 'page')}`, data: { result: r.slice(0, 100000) } };
      },
    },
    {
      name: 'screenshot',
      desc: 'JavaScript mode: a picture (JPEG) of the page as it looks now. Images on the page are not loaded, to save memory.',
      params: { full: { type: 'boolean', desc: 'Whole page instead of only the visible part' }, ...S },
      async run(a, env, sess) {
        needJs(sess, env, 'Screenshots');
        const img = await jsb.screenshot(sess.name, truthy(a.full));
        return { text: `Screenshot of ${sess.page.url}`, image: img };
      },
    },
    {
      name: 'find',
      desc: 'Find words on the open page. Shows matching lines and items.',
      params: { q: { type: 'string', desc: 'Words to find', required: true }, ...S },
      run(a, env, sess) {
        const page = needPage(sess, env);
        const q = String(a.q || '').toLowerCase().trim();
        if (!q) throw new ToolError('Say what to find.');
        const lines = page.text.split('\n');
        const hits = [];
        lines.forEach((l, i) => {
          if (l.toLowerCase().includes(q)) hits.push(`line ${i + 1}: ${l.slice(0, 300)}`);
        });
        const els = page.elements.filter((e) => [e.text, e.label, e.name, e.href, e.value].some((x) => x && String(x).toLowerCase().includes(q)));
        const L = [`Found "${a.q}" on ${page.url}: ${hits.length} lines, ${els.length} items.`];
        if (hits.length) L.push('', ...hits.slice(0, 40), hits.length > 40 ? `…and ${hits.length - 40} more lines` : '');
        if (els.length) L.push('', 'Items:', ...els.slice(0, 40).map((e) => describe(e) + (e.href ? ' → ' + e.href : '')));
        if (!hits.length && !els.length) L.push('Nothing matched. Try other words, or check the HTML: ' + link(env, 'source'));
        return { text: L.join('\n') };
      },
    },
    {
      name: 'ask',
      desc: 'Ask how to do something. Answers from this guide and points to matching parts of the open page.',
      params: { q: { type: 'string', desc: 'Your question, like "how do I log in"', required: true }, ...S },
      run(a, env, sess) {
        const qw = words(a.q);
        const scored = sections(env)
          .map((s) => {
            const hay = (s.keys + ' ' + s.title).toLowerCase();
            const sc = qw.reduce((n, w) => n + (hay.includes(w) ? 2 : 0) + (s.body.toLowerCase().includes(w) ? 1 : 0), 0);
            return { s, sc };
          })
          .filter((x) => x.sc > 0)
          .sort((x, y) => y.sc - x.sc)
          .slice(0, 3);
        const L = [`QUESTION: ${a.q || ''}`, ''];
        if (scored.length) for (const { s } of scored) L.push(`## ${s.title}`, s.body, '');
        else L.push('No guide section matched. The full guide: ' + link(env, 'help'), '');
        const page = sess.page;
        if (page && qw.length) {
          const els = page.elements
            .map((e) => {
              const t = [e.text, e.label, e.name, e.href].filter(Boolean).join(' ').toLowerCase();
              return { e, sc: qw.filter((w) => t.includes(w)).length };
            })
            .filter((x) => x.sc)
            .sort((x, y) => y.sc - x.sc)
            .slice(0, 12);
          const lines = page.text
            .split('\n')
            .map((l) => ({ l, sc: qw.filter((w) => l.toLowerCase().includes(w)).length }))
            .filter((x) => x.sc)
            .sort((x, y) => y.sc - x.sc)
            .slice(0, 8);
          L.push(`ON THE OPEN PAGE (${page.url}):`);
          if (!els.length && !lines.length) L.push('Nothing on this page matches those words.');
          for (const { e } of els) L.push(describe(e));
          if (lines.length) L.push('', 'Matching text:', ...lines.map((x) => '> ' + x.l.slice(0, 250)));
        }
        return { text: L.join('\n') };
      },
    },
    {
      name: 'source',
      desc: 'Show the raw HTML (or raw text) of the open page, in parts.',
      params: { part: { type: 'integer', desc: 'Part number' }, ...S },
      run(a, env, sess) {
        const page = needPage(sess, env);
        const parts = splitParts(page.html || '', 20000);
        const part = clamp(Number(a.part) || 1, 1, parts.length);
        return { text: `SOURCE of ${page.url} · part ${part} of ${parts.length}\n\n${parts[part - 1] || '(empty)'}${part < parts.length ? `\n\n--- Next part: ${link(env, 'source', { part: part + 1 })}` : ''}` };
      },
    },
    {
      name: 'fetch',
      desc: 'Send one raw HTTP request (any method, headers, body) and see the full response. Good for APIs. Uses the shared cookie jar.',
      params: {
        url: { type: 'string', desc: 'Full address', required: true },
        method: { type: 'string', desc: 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS (default GET)' },
        headers: { type: 'string', desc: 'Headers, one "Name: value" per line' },
        body: { type: 'string', desc: 'Request body' },
        follow: { type: 'boolean', desc: 'Follow redirects (default false, so you see them)' },
        cookies: { type: 'boolean', desc: 'Add cookies from the jar (default true)' },
        part: { type: 'integer', desc: 'Part of a long response body' },
      },
      async run(a, env, sess) {
        let url = String(a.url || '').trim();
        if (!url) throw new ToolError('Give a url.');
        if (!/^https?:\/\//i.test(url)) url = sess.page && url.startsWith('/') ? new URL(url, sess.page.url).href : 'https://' + url;
        const body = a.body == null || a.body === '' ? null : Buffer.from(typeof a.body === 'object' ? JSON.stringify(a.body) : String(a.body));
        const res = await request({ method: a.method || 'GET', url, headers: parseHeaderArg(a.headers), body, follow: truthy(a.follow), useJar: a.cookies === undefined || truthy(a.cookies) });
        return renderResponse(res, env, a, 'fetch');
      },
    },
    {
      name: 'send',
      desc: 'Send a raw HTTP request written as text (like Burp Repeater), or replay a request from History by its id (optionally with a changed raw text).',
      params: {
        raw: { type: 'string', desc: 'Raw request: "METHOD /path HTTP/1.1", a Host: header, other headers, a blank line, then the body' },
        id: { type: 'integer', desc: 'History id to replay' },
        scheme: { type: 'string', desc: 'https (default) or http' },
        follow: { type: 'boolean', desc: 'Follow redirects (default false)' },
        part: { type: 'integer', desc: 'Part of a long response body' },
      },
      async run(a, env) {
        let orig;
        if (a.id) {
          const h = ctx.history.find((x) => x.id === Number(a.id));
          if (!h) throw new ToolError(`No request #${a.id} in History.`);
          orig = { url: h.url, method: h.method, headers: h.reqHeaders, body: h.reqBody && !/^\[binary body/.test(h.reqBody) ? Buffer.from(h.reqBody) : null };
          if (!a.raw) {
            const res = await request({ method: orig.method, url: orig.url, headers: orig.headers.filter(([k]) => !/^cookie$/i.test(k)), body: orig.body, follow: truthy(a.follow) });
            return renderResponse(res, env, a, 'send');
          }
        }
        if (!a.raw) throw new ToolError('Give raw (a request as text) or id (from History).');
        const raw = String(a.raw).replace(/\\r\\n|\\n/g, '\n');
        if (!orig) {
          const hm = /^host:\s*(\S+)/im.exec(raw);
          const first = raw.split('\n')[0] || '';
          const absm = /^\s*\S+\s+(https?:\/\/[^\s/]+)/i.exec(first);
          if (!hm && !absm) throw new ToolError('The raw request needs a Host: header (or a full address in the first line).');
          const scheme = String(a.scheme || 'https').toLowerCase() === 'http' ? 'http' : 'https';
          orig = { url: absm ? absm[1] + '/' : `${scheme}://${hm[1]}/`, method: 'GET', headers: [], body: null };
        }
        let item;
        try {
          item = ctx.parseRaw(raw, orig);
        } catch (e) {
          throw new ToolError(e.message);
        }
        const res = await request({ method: item.method, url: item.url, headers: item.headers, body: item.body, follow: truthy(a.follow), useJar: !item.headers.some(([k]) => /^cookie$/i.test(k)) });
        return renderResponse(res, env, a, 'send');
      },
    },
    {
      name: 'intercept',
      desc: "Turn intercepting of the user's phone browser on or off, or see if it is on. While on, their requests wait for forward or drop.",
      params: {
        on: { type: 'boolean', desc: 'true to hold requests, false to stop (also sends all waiting ones)' },
        static: { type: 'boolean', desc: 'Let images, CSS, fonts and scripts pass without holding (default true)' },
      },
      run(a, env) {
        if (a.static !== undefined && a.static !== '') ctx.settings.skipStatic = truthy(a.static);
        if (a.on !== undefined && a.on !== '') {
          ctx.settings.intercept = truthy(a.on);
          if (!ctx.settings.intercept) ctx.releaseAll('forward');
        }
        const st = ctx.settings;
        return {
          text: `Intercept is ${st.intercept ? 'ON' : 'OFF'}. Images/CSS/fonts/scripts ${st.skipStatic ? 'pass without holding' : 'are held too'}. Waiting now: ${ctx.pending.size}.\n${st.intercept ? `See waiting requests: ${link(env, 'pending', { wait: 20 })}` : `Turn on: ${link(env, 'intercept', { on: 1 })}`}\n(This holds requests from the user's phone in the Intercept app. Your own requests are never held.)`,
          data: { intercept: st.intercept, skipStatic: st.skipStatic, pending: ctx.pending.size },
        };
      },
    },
    {
      name: 'pending',
      desc: 'List requests that are waiting in Intercept, with their raw text. Can wait for one to arrive.',
      params: { wait: { type: 'integer', desc: 'Seconds to wait for a request if none is waiting (0-25)' } },
      async run(a, env) {
        const wait = clamp(Number(a.wait) || 0, 0, 25);
        const until = Date.now() + wait * 1000;
        while (!ctx.pending.size && Date.now() < until) await sleep(400);
        const items = [...ctx.pending.values()].map(ctx.publicItem);
        if (!items.length) {
          return { text: `Nothing is waiting.${ctx.settings.intercept ? ' Intercept is on: when the user browses, requests show up here.' : ' Intercept is OFF: ' + link(env, 'intercept', { on: 1 })}`, data: { items: [] } };
        }
        const L = [`${items.length} waiting. Forward: ${link(env, 'forward', { id: 'ID' })} · Drop: ${link(env, 'drop', { id: 'ID' })} · Change it: add raw=EDITED_TEXT to forward.`];
        for (const it of items.slice(0, 20)) L.push('', `=== #${it.id} ${it.method} ${it.url} (${it.dest || 'request'}) ===`, it.raw.slice(0, 6000));
        return { text: L.join('\n'), data: { items } };
      },
    },
    {
      name: 'forward',
      desc: 'Let a waiting request go, as it is or with a changed raw text. id=all forwards everything.',
      params: { id: { type: 'string', desc: 'Request id, or all', required: true }, raw: { type: 'string', desc: 'Changed raw request text (optional)' } },
      run(a, env) {
        if (String(a.id) === 'all') {
          const n = ctx.pending.size;
          ctx.releaseAll('forward');
          return { text: `Forwarded ${n} requests.` };
        }
        const r = ctx.decide(Number(a.id), 'forward', a.raw == null ? undefined : String(a.raw).replace(/\\r\\n|\\n/g, '\n'));
        if (r.error) throw new ToolError(r.error + `. Waiting now: ${link(env, 'pending')}`);
        return { text: `Forwarded #${a.id}${a.raw ? ' (changed)' : ''}. Its response will be in History: ${link(env, 'request', { id: a.id })}` };
      },
    },
    {
      name: 'drop',
      desc: 'Block a waiting request so it is never sent. id=all drops everything.',
      params: { id: { type: 'string', desc: 'Request id, or all', required: true } },
      run(a, env) {
        if (String(a.id) === 'all') {
          const n = ctx.pending.size;
          ctx.releaseAll('drop');
          return { text: `Dropped ${n} requests.` };
        }
        const r = ctx.decide(Number(a.id), 'drop');
        if (r.error) throw new ToolError(r.error + `. Waiting now: ${link(env, 'pending')}`);
        return { text: `Dropped #${a.id}.` };
      },
    },
    {
      name: 'history',
      desc: 'List recent requests (yours and the phone browser\'s) with status and size.',
      params: { q: { type: 'string', desc: 'Only addresses containing this' }, n: { type: 'integer', desc: 'How many (default 30, max 300)' }, ai: { type: 'boolean', desc: 'true: only yours, false: only the phone\'s' } },
      run(a, env) {
        const n = clamp(Number(a.n) || 30, 1, 300);
        const q = String(a.q || '').toLowerCase();
        let list = ctx.history.slice().reverse();
        if (q) list = list.filter((h) => h.url.toLowerCase().includes(q) || h.method.toLowerCase() === q);
        if (a.ai !== undefined && a.ai !== '') list = list.filter((h) => /\bAI\b/.test(h.note || '') === truthy(a.ai));
        list = list.slice(0, n);
        const L = [`${list.length} requests (newest first). Details: ${link(env, 'request', { id: 'ID' })} · Replay: ${link(env, 'send', { id: 'ID' })}`, ''];
        for (const h of list) L.push(`#${h.id} ${h.method} ${h.status ?? '—'} ${h.url.slice(0, 200)}${h.size != null ? ` · ${h.size} B` : ''}${h.ms != null ? ` · ${h.ms} ms` : ''}${h.note ? ` · ${h.note}` : ''}`);
        return { text: L.join('\n'), data: { items: list.map(ctx.historySummary) } };
      },
    },
    {
      name: 'request',
      desc: 'Show one request from History in full: the raw request and the response.',
      params: { id: { type: 'integer', desc: 'History id', required: true }, part: { type: 'integer', desc: 'Part of a long response' } },
      run(a, env) {
        const h = ctx.history.find((x) => x.id === Number(a.id));
        if (!h) throw new ToolError(`No request #${a.id} in History. List: ${link(env, 'history')}`);
        const d = ctx.historyDetail(h);
        const parts = splitParts(d.response || '', 20000);
        const part = clamp(Number(a.part) || 1, 1, parts.length);
        return {
          text: `REQUEST #${h.id}${h.note ? ` (${h.note})` : ''}\n${d.request}\n\nRESPONSE${parts.length > 1 ? ` part ${part} of ${parts.length}` : ''}${h.ms != null ? ` (${h.ms} ms)` : ''}\n${parts[part - 1] || '(no response: dropped, failed or still loading)'}${part < parts.length ? `\n\n--- Next part: ${link(env, 'request', { id: h.id, part: part + 1 })}` : ''}\n\nReplay it: ${link(env, 'send', { id: h.id })}`,
          data: d,
        };
      },
    },
    {
      name: 'cookies',
      desc: 'See, set or clear cookies in the shared cookie jar.',
      params: {
        host: { type: 'string', desc: 'Site, like example.com (empty = all)' },
        clear: { type: 'boolean', desc: 'Delete the cookies for host' },
        set: { type: 'string', desc: 'Set a cookie, as name=value (needs url)' },
        url: { type: 'string', desc: 'Site address for set, like https://example.com' },
      },
      run(a, env) {
        if (a.set) {
          if (!a.url) throw new ToolError('Setting a cookie needs url, like url=https://example.com');
          const i = String(a.set).indexOf('=');
          if (i < 1) throw new ToolError('set must look like name=value');
          let u;
          try {
            u = new URL(/^https?:/i.test(a.url) ? a.url : 'https://' + a.url);
          } catch {
            throw new ToolError('url is not a valid address.');
          }
          ctx.jar.set(u, a.set.slice(0, i), a.set.slice(i + 1));
          return { text: `Set cookie ${a.set.slice(0, i)} for ${u.host}.` };
        }
        if (truthy(a.clear)) return { text: `Deleted ${ctx.jar.clear(a.host || '')} cookies${a.host ? ' for ' + a.host : ''}.` };
        const list = ctx.jar.list(a.host || '');
        const L = [`${list.length} cookies${a.host ? ' for ' + a.host : ''}:`];
        for (const c of list.slice(0, 200)) L.push(`${c.domain}${c.path} · ${c.name}=${c.value.length > 120 ? c.value.slice(0, 120) + '…' : c.value}${c.secure ? ' · secure' : ''}${c.expires ? ' · expires ' + new Date(c.expires).toISOString() : ''}`);
        return { text: L.join('\n'), data: { cookies: list } };
      },
    },
  ];
  const TOOLS_BY = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

  function submitHint(page, el, env) {
    if (!el.form) return '';
    const form = page.forms[el.form - 1];
    const btns = formButtons(page, form);
    if (btns.length) return ` Form ${form.idx} buttons: ${btns.map((b) => `[${b.n}: "${b.text}"] ${link(env, 'click', { n: b.n })}`).join(' , ')}`;
    return ` Send form ${form.idx}: ${link(env, 'submit', { n: el.n })}`;
  }

  function renderResponse(res, env, a, tool) {
    const head = [`HTTP ${res.status} ${res.statusText}`.trim(), ...res.headers.map(([k, v]) => `${k}: ${v}`)].join('\n');
    const isText = ctx.isTextType(res.ct) || /html/.test(res.ct) || !res.ct;
    const body = isText ? bodyAsText(res) : `[${res.ct} body, ${res.body.length} bytes]`;
    const parts = splitParts(body, 20000);
    const part = clamp(Number(a.part) || 1, 1, parts.length);
    const L = [`${res.method} ${res.url}`];
    if (res.hops.length) L.push('Redirects: ' + res.hops.join(' , '));
    L.push('', head, '', parts[part - 1] || '(empty body)');
    if (res.truncated) L.push('[body cut at 8 MB]');
    if (part < parts.length) L.push('', `--- Body part ${part} of ${parts.length}. Next: add part=${part + 1} to the same ${tool} call ---`);
    return { text: L.join('\n'), data: { status: res.status, url: res.url, headers: res.headers, body: parts[part - 1], part, parts: parts.length } };
  }

  async function runTool(name, args, env) {
    const t = TOOLS_BY[name];
    if (!t) throw new ToolError(`There is no tool "${name}". Tools: ${TOOLS.map((x) => x.name).join(', ')}. Guide: ${link(env, 'help')}`);
    const sess = session(args.s);
    env.s = sess.name;
    env.urls = truthy(args.urls);
    return t.run(args, env, sess);
  }

  // ---------- auth ----------

  function keyFrom(req, url) {
    const q = url.searchParams.get('key');
    if (q) return { key: q, via: 'query' };
    const h = req.headers['x-api-key'];
    if (h) return { key: String(h), via: 'header' };
    const m = /^Bearer\s+(\S+)/i.exec(req.headers.authorization || '');
    if (m) return { key: m[1], via: 'header' };
    return { key: null, via: null };
  }

  function check(req, url) {
    const ip = ctx.clientIp(req);
    const f = failures.get(ip);
    if (f && f.n >= 20 && Date.now() - f.t < 15 * 60 * 1000) return { ok: false, status: 429, msg: 'Too many wrong keys. Wait 15 minutes.' };
    const k = keyFrom(req, url);
    if (k.key) {
      if (ctx.checkKey(k.key)) {
        failures.delete(ip);
        return { ok: true, ...k };
      }
      const g = f && Date.now() - f.t < 15 * 60 * 1000 ? f : { n: 0, t: Date.now() };
      g.n++;
      failures.set(ip, g);
      return { ok: false, status: 401, msg: 'Wrong key.' };
    }
    if (ctx.isAuthed(req)) return { ok: true, key: null, via: 'cookie' };
    return { ok: false, status: 401, msg: 'Missing key.' };
  }

  function baseUrl(req) {
    const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
    return `${proto}://${req.headers.host}`;
  }

  async function readArgs(req, url) {
    const args = {};
    for (const [k, v] of url.searchParams) if (k !== 'key') args[k] = v;
    if (req.method === 'POST' || req.method === 'PUT') {
      const buf = await ctx.readBody(req, 20 * 1024 * 1024);
      const s = buf ? buf.toString('utf8').trim() : '';
      if (s) {
        if (s[0] === '{') {
          try {
            Object.assign(args, JSON.parse(s));
          } catch {
            throw new ToolError('The body is not valid JSON.');
          }
        } else for (const [k, v] of new URLSearchParams(s)) args[k] = v;
      }
    }
    delete args.key;
    return args;
  }

  function send(res, status, body, type) {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'access-control-allow-origin': '*' });
    res.end(body);
  }

  // ---------- HTTP: /ai/... ----------

  async function http(req, res, url) {
    const p = url.pathname.replace(/\/+$/, '') || '/ai';
    const env = { mode: 'http', base: baseUrl(req), key: null };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, x-api-key', 'access-control-allow-methods': 'GET, POST, OPTIONS' });
      return res.end();
    }
    if (p === '/ai/openapi.json') return send(res, 200, JSON.stringify(openapi(env.base), null, 1), 'application/json; charset=utf-8');

    const auth = check(req, url);
    const wantJson = url.searchParams.get('format') === 'json' || (url.searchParams.get('format') !== 'text' && (auth.via === 'header' || /application\/json/.test(req.headers['content-type'] || '')));
    if (!auth.ok && auth.msg === 'Missing key.' && p === '/ai' && !wantJson) return send(res, 200, guide(env), 'text/plain; charset=utf-8');
    if (!auth.ok) {
      const text = `${auth.msg} Add ?key=YOUR_KEY to the address (or send an X-API-Key header). The user finds the key in the AI tab of the Intercept app.${p === '/ai' ? '\n\n' + guide(env) : ''}`;
      return wantJson ? send(res, auth.status, JSON.stringify({ ok: false, error: auth.msg }), 'application/json; charset=utf-8') : send(res, auth.status, text, 'text/plain; charset=utf-8');
    }
    env.key = auth.via === 'query' ? auth.key : null;
    const tool = p === '/ai' ? 'help' : p.slice(4);
    let out;
    try {
      const args = await readArgs(req, url);
      out = await runTool(tool, args, env);
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : 'Something broke: ' + e.message;
      if (!(e instanceof ToolError)) console.error(e);
      return wantJson ? send(res, 400, JSON.stringify({ ok: false, error: msg }), 'application/json; charset=utf-8') : send(res, 200, 'ERROR: ' + msg, 'text/plain; charset=utf-8');
    }
    if (out.image) {
      if (wantJson) return send(res, 200, JSON.stringify({ ok: true, tool, text: out.text, image: 'data:image/jpeg;base64,' + out.image.toString('base64') }), 'application/json; charset=utf-8');
      return send(res, 200, out.image, 'image/jpeg');
    }
    if (wantJson) return send(res, 200, JSON.stringify({ ok: true, tool, ...(out.data || {}), text: out.text }), 'application/json; charset=utf-8');
    return send(res, 200, out.text, 'text/plain; charset=utf-8');
  }

  // ---------- MCP: POST /mcp ----------

  function schema(t) {
    const props = {};
    const required = [];
    for (const [k, v] of Object.entries(t.params)) {
      props[k] = { type: v.type, description: v.desc };
      if (v.required) required.push(k);
    }
    return { type: 'object', properties: props, ...(required.length ? { required } : {}) };
  }

  const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

  async function mcp(req, res, url) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, x-api-key, mcp-session-id, mcp-protocol-version', 'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS' });
      return res.end();
    }
    const auth = check(req, url);
    if (!auth.ok) return send(res, auth.status, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: auth.msg + ' Add ?key=YOUR_KEY to the MCP address or send Authorization: Bearer YOUR_KEY.' } }), 'application/json');
    if (req.method === 'GET') {
      res.writeHead(405, { allow: 'POST, DELETE' });
      return res.end();
    }
    if (req.method === 'DELETE') return send(res, 200, '', 'text/plain');
    if (req.method !== 'POST') return send(res, 405, '', 'text/plain');
    let msg;
    try {
      msg = JSON.parse(((await ctx.readBody(req, 20 * 1024 * 1024)) || '').toString() || 'null');
    } catch {
      return send(res, 400, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }), 'application/json');
    }
    const env = { mode: 'mcp', base: baseUrl(req), key: auth.via === 'query' ? auth.key : null };
    const batch = Array.isArray(msg);
    const replies = [];
    for (const m of batch ? msg : [msg]) {
      const r = await mcpOne(m, env);
      if (r) replies.push(r);
    }
    if (!replies.length) {
      res.writeHead(202, { 'access-control-allow-origin': '*' });
      return res.end();
    }
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' };
    if (!batch && msg && msg.method === 'initialize') headers['mcp-session-id'] = crypto.randomUUID();
    res.writeHead(200, headers);
    res.end(JSON.stringify(batch ? replies : replies[0]));
  }

  async function mcpOne(m, env) {
    if (!m || typeof m !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    const { id, method, params = {} } = m;
    if (id === undefined || id === null) return null; // notification
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'intercept', title: 'Intercept web browser and proxy', version: VERSION },
          instructions: 'A text web browser and intercepting proxy. Start with open(url). Pages come back as text where links, buttons and fields are numbered like [5: link "Sign in"]; use click(n) and type(n, text, submit). Call help() for the full guide. No JavaScript runs.',
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS.map((t) => ({ name: t.name, description: t.desc, inputSchema: schema(t) })) });
      case 'tools/call': {
        try {
          const out = await runTool(params.name, params.arguments || {}, { ...env });
          const content = [{ type: 'text', text: out.text }];
          if (out.image) content.push({ type: 'image', data: out.image.toString('base64'), mimeType: 'image/jpeg' });
          return ok({ content, isError: false });
        } catch (e) {
          if (!(e instanceof ToolError)) console.error(e);
          return ok({ content: [{ type: 'text', text: 'ERROR: ' + (e instanceof ToolError ? e.message : 'Something broke: ' + e.message) }], isError: true });
        }
      }
      case 'resources/list':
        return ok({ resources: [] });
      case 'prompts/list':
        return ok({ prompts: [] });
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
    }
  }

  // ---------- OpenAPI ----------

  function openapi(base) {
    const paths = {};
    for (const t of TOOLS) {
      paths[`/ai/${t.name}`] = {
        get: {
          operationId: t.name,
          summary: t.desc.slice(0, 280),
          parameters: Object.entries(t.params).map(([k, v]) => ({ name: k, in: 'query', required: !!v.required, description: v.desc, schema: { type: v.type } })),
          responses: {
            200: {
              description: 'Result. "text" holds the readable answer with next steps.',
              content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, additionalProperties: true } } },
            },
          },
        },
      };
    }
    return {
      openapi: '3.1.0',
      info: { title: 'Intercept for AI', version: VERSION, description: 'A text web browser and intercepting proxy. Start with open, then click and type by item number. Call help for the guide.' },
      servers: [{ url: base }],
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' }, apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } }, schemas: {} },
      security: [{ bearer: [] }, { apiKey: [] }],
      paths,
    };
  }

  return { http, mcp, guide, TOOLS };
}

module.exports = { createAgent };
