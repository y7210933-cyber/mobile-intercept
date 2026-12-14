'use strict';

// A small server-side cookie jar. Cookies that sites set are kept here
// (per domain and path) and sent back on later requests to that site.

const MAX_COOKIES = 3000;

function defaultPath(url) {
  const p = url.pathname;
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

function pathMatch(reqPath, cookiePath) {
  if (reqPath === cookiePath) return true;
  if (!reqPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || reqPath[cookiePath.length] === '/';
}

class CookieJar {
  constructor() {
    this.cookies = [];
  }

  store(setCookies, url) {
    const host = url.hostname.toLowerCase();
    for (const sc of setCookies || []) {
      const parts = sc.split(';');
      const first = parts.shift();
      const eq = first.indexOf('=');
      const name = eq < 0 ? '' : first.slice(0, eq).trim();
      const value = eq < 0 ? first.trim() : first.slice(eq + 1).trim();
      const c = { name, value, domain: host, hostOnly: true, path: defaultPath(url), expires: null, secure: false };
      let maxAge = null;
      let ok = true;
      for (const attr of parts) {
        const i = attr.indexOf('=');
        const k = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
        const v = i < 0 ? '' : attr.slice(i + 1).trim();
        if (k === 'domain' && v) {
          const d = v.replace(/^\./, '').toLowerCase();
          if (!d.includes('.') && d !== host) ok = false;
          else if (host === d || host.endsWith('.' + d)) {
            c.domain = d;
            c.hostOnly = false;
          } else ok = false;
        } else if (k === 'path' && v.startsWith('/')) c.path = v;
        else if (k === 'max-age' && /^-?\d+$/.test(v)) maxAge = Number(v);
        else if (k === 'expires' && maxAge === null) {
          const t = Date.parse(v);
          if (!Number.isNaN(t)) c.expires = t;
        } else if (k === 'secure') c.secure = true;
      }
      if (!ok) continue;
      if (maxAge !== null) c.expires = Date.now() + maxAge * 1000;
      this.cookies = this.cookies.filter((x) => !(x.name === c.name && x.domain === c.domain && x.path === c.path));
      if (c.expires !== null && c.expires <= Date.now()) continue;
      this.cookies.push(c);
      if (this.cookies.length > MAX_COOKIES) this.cookies.shift();
    }
  }

  list(host) {
    const now = Date.now();
    this.cookies = this.cookies.filter((c) => c.expires === null || c.expires > now);
    const h = (host || '').toLowerCase().replace(/^\./, '');
    return this.cookies.filter((c) => !h || c.domain === h || h.endsWith('.' + c.domain) || c.domain.endsWith('.' + h));
  }

  clear(host) {
    const gone = new Set(this.list(host));
    this.cookies = this.cookies.filter((c) => !gone.has(c));
    return gone.size;
  }

  upsert(c) {
    this.cookies = this.cookies.filter((x) => !(x.name === c.name && x.domain === c.domain && x.path === c.path));
    if (c.expires !== null && c.expires <= Date.now()) return;
    this.cookies.push(c);
    if (this.cookies.length > MAX_COOKIES) this.cookies.shift();
  }

  set(url, name, value) {
    this.store([`${name}=${value}; Path=/`], url);
  }

  header(url) {
    const now = Date.now();
    const host = url.hostname.toLowerCase();
    this.cookies = this.cookies.filter((c) => c.expires === null || c.expires > now);
    return this.cookies
      .filter(
        (c) =>
          (c.hostOnly ? host === c.domain : host === c.domain || host.endsWith('.' + c.domain)) &&
          pathMatch(url.pathname, c.path) &&
          (!c.secure || url.protocol === 'https:')
      )
      .sort((a, b) => b.path.length - a.path.length)
      .map((c) => (c.name ? `${c.name}=${c.value}` : c.value))
      .join('; ');
  }
}

module.exports = { CookieJar };
