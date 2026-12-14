'use strict';

// JavaScript mode: a real headless Chromium for pages that build themselves with
// JavaScript. Pages are snapshotted to HTML with each clickable thing numbered
// (data-mi-n), then read with the same text renderer as the normal mode.
// Kept small for Render's free plan: one browser, a few tabs, no images or fonts,
// and the browser closes after a few idle minutes.

const IDLE_MS = 4 * 60 * 1000;
const MAX_TABS = 3;
const NAV_TIMEOUT = 30000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LOG_TYPES = new Set(['document', 'xhr', 'fetch', 'other', 'eventsource', 'websocket', 'ping']);
const BLOCK_TYPES = new Set(['image', 'media', 'font']);

// Runs inside the page: numbers what can be clicked or typed into, marks what is
// hidden, and copies live values into attributes so the HTML snapshot shows them.
const ANNOTATE = `(() => {
  for (const a of ['data-mi-n', 'data-mi-hide', 'data-mi-value', 'data-mi-checked', 'data-mi-sel']) document.querySelectorAll('[' + a + ']').forEach((e) => e.removeAttribute(a));
  const vis = (e) => (e.checkVisibility ? e.checkVisibility({ visibilityProperty: true, opacityProperty: false }) : !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length));
  const all = document.body ? document.body.querySelectorAll('*') : [];
  for (const e of all) {
    if (!vis(e) && (!e.parentElement || vis(e.parentElement)) && e.tagName !== 'OPTION' && e.tagName !== 'OPTGROUP') e.setAttribute('data-mi-hide', '1');
  }
  const SEL = 'a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=radio],[role=option],[role=combobox],[role=textbox],[role=searchbox],[onclick],[ondblclick],[onmousedown],[contenteditable=""],[contenteditable=true]';
  const FIELD = /^(INPUT|TEXTAREA|SELECT)$/;
  const cand = new Set(document.querySelectorAll(SEL));
  for (const e of all) {
    if (cand.has(e) || !e.parentElement) continue;
    try {
      if (getComputedStyle(e).cursor === 'pointer' && getComputedStyle(e.parentElement).cursor !== 'pointer' && (e.innerText || e.getAttribute('aria-label') || '').trim()) cand.add(e);
    } catch (x) {}
  }
  const list = [...cand].sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & 4 ? -1 : 1));
  let n = 0;
  for (const e of list) {
    if (e.closest('[data-mi-hide]')) continue;
    if (e.tagName === 'INPUT' && e.type === 'hidden') continue;
    if (!FIELD.test(e.tagName) && e.parentElement && e.parentElement.closest('[data-mi-n]')) continue;
    if (!vis(e)) continue;
    e.setAttribute('data-mi-n', String(++n));
  }
  document.querySelectorAll('input,textarea').forEach((e) => {
    if (e.type === 'checkbox' || e.type === 'radio') e.setAttribute('data-mi-checked', e.checked ? '1' : '0');
    else if (e.type !== 'file') e.setAttribute('data-mi-value', e.value || '');
  });
  document.querySelectorAll('[contenteditable=""],[contenteditable=true]').forEach((e) => e.setAttribute('data-mi-value', e.innerText.slice(0, 2000)));
  document.querySelectorAll('select').forEach((s) => [...s.options].forEach((o) => o.setAttribute('data-mi-sel', o.selected ? '1' : '0')));
  return n;
})()`;

function createJsBrowser(ctx) {
  let browser = null;
  let launching = null;
  let idleTimer = null;
  const tabs = new Map(); // session name -> { page, used }
  let mods = null;

  async function load() {
    if (mods) return mods;
    try {
      const pp = require('puppeteer-core');
      const chromium = (await import('@sparticuz/chromium')).default;
      mods = { pp, chromium };
      return mods;
    } catch (e) {
      throw new ctx.ToolError('JavaScript mode is not installed on this server (run npm install). ' + e.message);
    }
  }

  function touch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => shutdown().catch(() => {}), IDLE_MS);
  }

  async function shutdown() {
    const b = browser;
    browser = null;
    tabs.clear();
    if (b) await b.close().catch(() => {});
  }

  async function getBrowser() {
    if (browser && browser.connected) return browser;
    if (launching) return launching;
    launching = (async () => {
      const { pp, chromium } = await load();
      chromium.setGraphicsMode = false;
      const args = [
        ...new Set([
          ...chromium.args,
          '--single-process',
          '--no-zygote',
          '--renderer-process-limit=1',
          '--js-flags=--max-old-space-size=160',
          '--disable-extensions',
          '--disable-background-networking',
          '--mute-audio',
          '--blink-settings=imagesEnabled=false',
        ]),
      ];
      const b = await pp.launch({ executablePath: await chromium.executablePath(), args, headless: true, defaultViewport: { width: 1280, height: 900 } });
      b.on('disconnected', () => {
        if (browser === b) {
          browser = null;
          tabs.clear();
        }
      });
      browser = b;
      return b;
    })();
    try {
      return await launching;
    } catch (e) {
      throw e instanceof ctx.ToolError ? e : new ctx.ToolError('Could not start the JavaScript browser: ' + e.message);
    } finally {
      launching = null;
    }
  }

  function logRequest(req) {
    try {
      if (!LOG_TYPES.has(req.resourceType())) return;
      const res = req.response();
      const failure = req.failure();
      const item = {
        id: ctx.nextId(),
        time: Date.now(),
        method: req.method(),
        url: req.url(),
        headers: Object.entries(req.headers()),
        body: req.postData() ? Buffer.from(req.postData()) : null,
        notes: ['AI js'],
      };
      if (!/^https?:/.test(item.url)) return;
      const h = ctx.addHistory(item);
      if (failure) {
        h.note += ', Error: ' + failure.errorText;
        return ctx.bump();
      }
      if (!res) return ctx.bump();
      h.status = res.status();
      h.statusText = res.statusText() || '';
      h.resHeaders = Object.entries(res.headers());
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (ctx.isTextType(ct) && req.resourceType() !== 'document') {
        res
          .text()
          .then((t) => {
            h.resBody = t.slice(0, 64 * 1024);
            h.size = t.length;
            ctx.bump();
          })
          .catch(() => ctx.bump());
      } else {
        h.size = Number(res.headers()['content-length']) || null;
        h.resBody = `[${ct || 'body'} not kept]`;
        ctx.bump();
      }
    } catch {}
  }

  async function tab(sessName, create) {
    let t = tabs.get(sessName);
    if (t && !t.page.isClosed()) {
      t.used = Date.now();
      touch();
      return t.page;
    }
    if (!create) throw new ctx.ToolError('The JavaScript tab for this session is closed (it closes after a few idle minutes). Open the page again with js=1.');
    const b = await getBrowser();
    if (tabs.size >= MAX_TABS) {
      const [oldest] = [...tabs.entries()].sort((x, y) => x[1].used - y[1].used);
      tabs.delete(oldest[0]);
      await oldest[1].page.close().catch(() => {});
    }
    const page = await b.newPage();
    await page.setUserAgent(UA);
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      let bad = false;
      try {
        bad = /^https?:/.test(r.url()) && !!ctx.blocked(new URL(r.url()));
      } catch {}
      if (bad || BLOCK_TYPES.has(r.resourceType())) r.abort().catch(() => {});
      else r.continue().catch(() => {});
    });
    page.on('requestfinished', logRequest);
    page.on('requestfailed', logRequest);
    page.on('dialog', (d) => {
      t2.dialogs.push(`${d.type()}: ${d.message()}`);
      d.accept().catch(() => {});
    });
    page.on('popup', async (p) => {
      // Open popups / new tabs in the same tab instead.
      const u = p.url();
      await p.close().catch(() => {});
      if (u && /^https?:/.test(u)) page.goto(u, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
    });
    const t2 = { page, used: Date.now(), dialogs: [] };
    tabs.set(sessName, t2);
    touch();
    return page;
  }

  async function pushCookies(page, url) {
    try {
      const u = new URL(url);
      const list = ctx.jar.list(u.hostname);
      if (!list.length) return;
      await page.setCookie(
        ...list.map((c) => ({
          name: c.name || '',
          value: c.value,
          domain: c.hostOnly ? c.domain : '.' + c.domain,
          path: c.path,
          secure: !!c.secure,
          ...(c.expires ? { expires: Math.floor(c.expires / 1000) } : {}),
        }))
      );
    } catch {}
  }

  async function pullCookies(page) {
    try {
      for (const c of await page.cookies()) {
        ctx.jar.upsert({
          name: c.name,
          value: c.value,
          domain: c.domain.replace(/^\./, '').toLowerCase(),
          hostOnly: !c.domain.startsWith('.'),
          path: c.path || '/',
          expires: c.expires && c.expires > 0 ? Math.round(c.expires * 1000) : null,
          secure: !!c.secure,
        });
      }
    } catch {}
  }

  async function settle(page, ms = 6000) {
    await page.waitForNetworkIdle({ idleTime: 600, timeout: ms }).catch(() => {});
  }

  const navErr = (e) => /context was destroyed|navigat|Target closed|detached|Cannot find context/i.test(String(e && e.message));

  // Runs a page action; if the page navigated in the middle, waits for the new page instead of failing.
  async function safe(page, fn) {
    try {
      return await fn();
    } catch (e) {
      if (!navErr(e)) throw e;
      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
      await settle(page, 4000);
      return undefined;
    }
  }

  async function snapshot(sessName) {
    const page = await tab(sessName, false);
    let html = '';
    for (let i = 0; i < 4; i++) {
      try {
        await page.evaluate(ANNOTATE);
        html = await page.content();
        break;
      } catch (e) {
        if (!navErr(e) || i === 3) throw new ctx.ToolError('The page kept changing and could not be read. Try wait, then page again.');
        await new Promise((r) => setTimeout(r, 800));
        await settle(page, 3000);
      }
    }
    await pullCookies(page);
    const t = tabs.get(sessName);
    const dialogs = t ? t.dialogs.splice(0) : [];
    return { html, url: page.url(), title: await page.title().catch(() => ''), dialogs };
  }

  async function open(sessName, url) {
    const why = ctx.blocked(new URL(url));
    if (why) throw new ctx.ToolError(why);
    const page = await tab(sessName, true);
    await pushCookies(page, url);
    let status = 0;
    try {
      const r = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
      status = r ? r.status() : 0;
    } catch (e) {
      if (!/timeout/i.test(e.message)) throw new ctx.ToolError(`Could not open ${url}: ${e.message.split('\n')[0]}`);
    }
    await settle(page);
    return { ...(await snapshot(sessName)), status };
  }

  async function el(page, n) {
    const h = await page.$(`[data-mi-n="${Number(n)}"]`);
    if (!h) throw new ctx.ToolError(`Item [${n}] is gone from the page (it changed). Look at the page again.`);
    return h;
  }

  async function afterAction(page) {
    await Promise.race([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 4000 }).catch(() => {}), new Promise((r) => setTimeout(r, 1200))]);
    await settle(page, 5000);
  }

  async function click(sessName, n, double) {
    const page = await tab(sessName, false);
    const h = await el(page, n);
    await h.evaluate((e) => e.scrollIntoView({ block: 'center' })).catch(() => {});
    await safe(page, async () => {
      try {
        await h.click({ delay: 30, count: double ? 2 : 1 });
      } catch (e) {
        if (navErr(e)) throw e;
        await h.evaluate((x, d) => {
          x.click();
          if (d) x.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        }, !!double);
      }
    });
    await afterAction(page);
    return snapshot(sessName);
  }

  async function type(sessName, n, text, submit) {
    const page = await tab(sessName, false);
    const h = await el(page, n);
    const tag = await h.evaluate((e) => e.tagName);
    const done = await safe(page, async () => {
    if (tag === 'SELECT') {
      const ok = await h.evaluate((e, t) => {
        const tl = t.toLowerCase().trim();
        const o = [...e.options].find((x) => x.value === t || x.text.trim() === t) || [...e.options].find((x) => x.text.trim().toLowerCase().includes(tl));
        if (!o) return false;
        e.value = o.value;
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, text);
      if (!ok) throw new ctx.ToolError(`No option "${text}" in [${n}].`);
    } else {
      await h.evaluate((e) => e.scrollIntoView({ block: 'center' })).catch(() => {});
      await h.click({ clickCount: 3 }).catch(() => h.focus());
      await h.evaluate((e) => {
        if ('value' in e && e.select) e.select();
        else if (e.isContentEditable) document.execCommand('selectAll');
      });
      await page.keyboard.press('Backspace');
      if (text) await page.keyboard.type(text, { delay: 8 });
    }
    return true;
    });
    if (done === undefined) return snapshot(sessName); // the page navigated while typing
    if (submit) {
      await safe(page, () => page.keyboard.press('Enter'));
      await afterAction(page);
    } else await new Promise((r) => setTimeout(r, 400));
    return snapshot(sessName);
  }

  async function key(sessName, k) {
    const page = await tab(sessName, false);
    await safe(page, () => page.keyboard.press(k));
    await afterAction(page);
    return snapshot(sessName);
  }

  async function scroll(sessName, dir) {
    const page = await tab(sessName, false);
    await page.evaluate((d) => {
      if (d === 'top') window.scrollTo(0, 0);
      else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
      else window.scrollBy(0, d === 'up' ? -window.innerHeight * 0.9 : window.innerHeight * 0.9);
    }, dir);
    await settle(page, 4000);
    return snapshot(sessName);
  }

  async function back(sessName) {
    const page = await tab(sessName, false);
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
    await settle(page, 4000);
    return snapshot(sessName);
  }

  async function wait(sessName, seconds) {
    const page = await tab(sessName, false);
    await new Promise((r) => setTimeout(r, seconds * 1000));
    return snapshot(sessName);
  }

  async function run(sessName, code) {
    const page = await tab(sessName, false);
    let result;
    try {
      result = await page.evaluate(async (src) => {
        // eslint-disable-next-line no-new-func
        const v = await new Function('return (async () => {' + (/\breturn\b/.test(src) ? src : 'return (' + src + ')') + '})()')();
        try {
          return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
        } catch (e) {
          return String(v);
        }
      }, String(code));
    } catch (e) {
      throw new ctx.ToolError('The script failed: ' + e.message.split('\n')[0]);
    }
    await settle(page, 3000);
    return { result: result === undefined ? 'undefined' : result, snap: await snapshot(sessName) };
  }

  async function screenshot(sessName, full) {
    const page = await tab(sessName, false);
    return page.screenshot({ type: 'jpeg', quality: 60, fullPage: !!full, captureBeyondViewport: false });
  }

  function has(sessName) {
    const t = tabs.get(sessName);
    return !!(t && !t.page.isClosed() && browser);
  }

  return { open, click, type, key, scroll, back, wait, run, screenshot, has, shutdown };
}

module.exports = { createJsBrowser };
