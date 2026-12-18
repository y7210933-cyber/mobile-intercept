'use strict';

// Proxy address format: /p/<scheme>/<host[:port]>/<path>?<query>
// Example: https://example.com/a/b?x=1  ->  /p/https/example.com/a/b?x=1
// Keeping the real path inside ours means relative links resolve on their own.

const SKIP = /^(#|data:|javascript:|mailto:|tel:|sms:|blob:|about:|file:)/i;

function toProxyPath(u) {
  const scheme = u.protocol.replace(':', '');
  return `/p/${scheme}/${u.host}${u.pathname}${u.search}${u.hash}`;
}

function fromProxyPath(p) {
  const m = /^\/p\/(https?|wss?)\/([^/?#]+)(.*)$/i.exec(p);
  if (!m) return null;
  let rest = m[3] || '/';
  if (!rest.startsWith('/')) rest = '/' + rest;
  try {
    return new URL(`${m[1].toLowerCase()}://${m[2]}${rest}`);
  } catch {
    return null;
  }
}

function rewriteUrl(value, base) {
  const t = String(value).trim();
  if (!t || SKIP.test(t) || t.startsWith('/p/')) return value;
  let abs;
  try {
    abs = new URL(t, base);
  } catch {
    return value;
  }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return value;
  return toProxyPath(abs);
}

function rewriteSrcset(value, base) {
  return String(value)
    .split(',')
    .map((part) => {
      const p = part.trim();
      if (!p) return p;
      const sp = p.search(/\s/);
      const url = sp < 0 ? p : p.slice(0, sp);
      const rest = sp < 0 ? '' : p.slice(sp);
      return rewriteUrl(url, base) + rest;
    })
    .join(', ');
}

function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi, (m, q, u) => `url(${q}${rewriteUrl(u, base)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => `@import ${q}${rewriteUrl(u, base)}${q}`);
}

function decodeAttr(v) {
  return v
    .replace(/&amp;|&#0*38;|&#x0*26;/gi, '&')
    .replace(/&quot;|&#0*34;|&#x0*22;/gi, '"')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'");
}

function encodeAttr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

const URL_ATTRS = new Set(['src', 'href', 'action', 'formaction', 'poster', 'background', 'data', 'longdesc', 'cite', 'ping']);
const TAG_RE = /<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;
const ATTR_RE = /(\s+)([^\s"'>/=]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+))?/g;

function rewriteTag(tag, attrs, base) {
  const lt = tag.toLowerCase();
  return attrs.replace(ATTR_RE, (m, ws, name, eq, rawVal) => {
    const ln = name.toLowerCase();
    if (ln === 'integrity') return '';
    if (rawVal === undefined) return m;
    let val = rawVal;
    if (val[0] === '"' || val[0] === "'") val = val.slice(1, -1);
    val = decodeAttr(val);
    let out = null;
    if (URL_ATTRS.has(ln)) {
      if (ln === 'data' && lt !== 'object') return m;
      out = rewriteUrl(val, base);
    } else if (ln === 'srcset' || ln === 'imagesrcset') {
      out = rewriteSrcset(val, base);
    } else if (ln === 'style') {
      out = rewriteCss(val, base);
    } else if (ln === 'target' && /^_(blank|top|parent)$/i.test(val)) {
      out = '_self';
    } else if (ln === 'content' && lt === 'meta' && /^\s*\d+\s*;\s*url\s*=/i.test(val)) {
      out = val.replace(/(url\s*=\s*['"]?)([^'"]+)/i, (mm, a, u) => a + rewriteUrl(u, base));
    } else {
      return m;
    }
    return `${ws}${name}="${encodeAttr(out)}"`;
  });
}

function rewriteHtml(html, pageUrl) {
  let base = pageUrl;
  const bm = /<base\s[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  if (bm) {
    try {
      base = new URL(decodeAttr(bm[1] ?? bm[2] ?? bm[3]), pageUrl);
    } catch {}
  }

  // Remove CSP meta tags so the page can talk to the proxy.
  html = html.replace(/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy[^>]*>/gi, '');

  // Rewrite url() inside <style> blocks.
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, css, b) => a + rewriteCss(css, base) + b);

  // Rewrite URL attributes in every tag.
  html = html.replace(TAG_RE, (m, tag, attrs, slash) => `<${tag}${rewriteTag(tag, attrs, base)}${slash}>`);

  // Inject the runtime patch as the very first script.
  const inject = `<script>window.__MI_REAL=${JSON.stringify(pageUrl.href).replace(/</g, '\\u003c')};${RUNTIME}</script>`;
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (m) => m + inject);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, (m) => m + inject);
  return inject + html;
}

// Runs inside every proxied page. Sends requests that scripts make
// (fetch, XHR, new elements, history) back through the proxy.
const RUNTIME = `(function(){
if(window.__mi)return;window.__mi=1;
var RE=/^\\/p\\/(https?)\\/([^\\/?#]+)(.*)$/i,SK=/^(#|data:|javascript:|mailto:|tel:|sms:|blob:|about:|file:)/i,O=location.origin;
function toReal(h){try{var x=new URL(h);var m=RE.exec(x.pathname);return m?m[1]+'://'+m[2]+(m[3]||'/')+x.search+x.hash:null}catch(e){return null}}
var RH=history.replaceState,PH=history.pushState,REAL0=window.__MI_REAL||toReal(location.href),MASK=null;
/* Only the page in the app's browser frame (or a tab opened by hand) is "the current site". Popups and ads are not. */
var TOP=false;try{TOP=window.parent===window?!window.opener:!!window.parent.__miApp}catch(e){}
function pth(u){return u.pathname+u.search+u.hash}
/* Show the page its real path (/a?d=1, not /p/https/site/a?d=1) so apps that route by path work.
   The server finds the site again from the mi_site cookie. */
if(TOP&&REAL0){try{var R0=new URL(REAL0);MASK=R0.origin;document.cookie='mi_site='+encodeURIComponent(MASK)+'; path=/; SameSite=Lax';
 if(pth(location)!==pth(R0))RH.call(history,history.state,'',pth(R0));
 addEventListener('pagehide',function(){try{RH.call(history,history.state,'','/p/'+MASK.replace('://','/')+pth(location))}catch(e){}});
 addEventListener('pageshow',function(ev){if(ev.persisted){document.cookie='mi_site='+encodeURIComponent(MASK)+'; path=/; SameSite=Lax';var r=toReal(location.href);if(r){try{RH.call(history,history.state,'',pth(new URL(r)))}catch(e){}}}});
}catch(e){MASK=null}}
function realNow(){return MASK?MASK+pth(location):(toReal(location.href)||REAL0)}
/* Turn a proxy address back into the real one, so page scripts that read links see what they expect. */
function unrw(v,rel){if(v==null)return v;var s=String(v);if(s.indexOf('/p/')===0)s=O+s;
 if(s.indexOf(O+'/p/')===0){var r=toReal(s);if(!r)return v;if(rel&&MASK&&r.indexOf(MASK+'/')===0)return r.slice(MASK.length);return r}
 if(!rel&&MASK&&s.indexOf(O+'/')===0&&s.indexOf(O+'/__mi/')!==0)return MASK+s.slice(O.length);return v}
window.__miReal=realNow;
function base(){return toReal(document.baseURI)||realNow()}
function rw(u){
 if(u==null)return u;var s=String(u&&u.href!==undefined&&typeof u==='object'?u.href:u),t=s.trim();
 if(!t||SK.test(t)||t.indexOf('/p/')===0||t.indexOf('/__mi/')===0)return s;
 if(t.indexOf(O+'/')===0){var op=t.slice(O.length);if(op.indexOf('/p/')===0||op.indexOf('/__mi/')===0)return op;t=op}
 var a;try{a=new URL(t,base())}catch(e){return s}
 if(a.protocol!=='http:'&&a.protocol!=='https:')return s;
 /* Scripts that build addresses from location.hostname point at us: send them to the real site. */
 if(a.hostname===location.hostname){if(/^\\/(p|__mi)\\//.test(a.pathname))return pth(a);try{a=new URL(pth(a),base())}catch(e){return s}}
 return '/p/'+a.protocol.slice(0,-1)+'/'+a.host+a.pathname+a.search+a.hash}
function rs(v){return String(v).split(',').map(function(p){p=p.trim();var i=p.search(/\\s/);return i<0?rw(p):rw(p.slice(0,i))+p.slice(i)}).join(', ')}
window.__miRewrite=rw;
var F=window.fetch;if(F)window.fetch=function(i,o){try{if(typeof i==='string'||(window.URL&&i instanceof URL))i=rw(i);else if(i&&i.url)i=new Request(rw(i.url),i)}catch(e){}return F.call(this,i,o)};
var XO=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=rw(u);return XO.apply(this,arguments)};
if(navigator.sendBeacon){var SB=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=function(u,d){return SB(rw(u),d)}}
var WO=window.open;window.open=function(u,n,f){return WO.call(window,u?rw(u):u,n==='_top'||n==='_parent'?'_self':n,f)};
['pushState','replaceState'].forEach(function(k){var f=k==='pushState'?PH:RH;history[k]=function(st,ti,u){if(u!=null){if(MASK){try{var a=new URL(String(unrw(u)),base());if(a.origin===MASK)u=pth(a);else u=rw(u)}catch(e){}}else u=rw(u)}return f.call(history,st,ti,u)}});
if(window.WebSocket){var WS=window.WebSocket;var W2=function(u,p){var s=String(u);try{var b=base().replace(/^http/,'ws'),a=new URL(s,b);if(a.host===location.host&&!/^\\/p\\//.test(a.pathname)){var rb=new URL(b);a=new URL(pth(a),rb.protocol+'//'+rb.host)}if(/^wss?:$/.test(a.protocol)&&!/^\\/p\\//.test(a.pathname))s=(location.protocol==='https:'?'wss://':'ws://')+location.host+'/p/'+a.protocol.slice(0,-1)+'/'+a.host+a.pathname+a.search}catch(e){}return p===undefined?new WS(s):new WS(s,p)};W2.prototype=WS.prototype;['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){W2[k]=WS[k]});window.WebSocket=W2}
if(window.EventSource){var ES=window.EventSource;window.EventSource=function(u,c){return new ES(rw(u),c)};window.EventSource.prototype=ES.prototype}
[['HTMLAnchorElement','href'],['HTMLAreaElement','href'],['HTMLLinkElement','href'],['HTMLImageElement','src'],['HTMLScriptElement','src'],['HTMLIFrameElement','src'],['HTMLFormElement','action'],['HTMLSourceElement','src'],['HTMLMediaElement','src'],['HTMLEmbedElement','src'],['HTMLInputElement','src'],['HTMLButtonElement','formAction'],['HTMLInputElement','formAction'],['HTMLImageElement','srcset','s'],['HTMLSourceElement','srcset','s']].forEach(function(p){try{var C=window[p[0]];if(!C)return;var d=Object.getOwnPropertyDescriptor(C.prototype,p[1]);if(!d||!d.set)return;Object.defineProperty(C.prototype,p[1],{configurable:true,enumerable:d.enumerable,get:p[2]?d.get:function(){return unrw(d.get.call(this))},set:function(v){d.set.call(this,p[2]?rs(v):rw(v))}})}catch(e){}});
var UA={src:1,href:1,action:1,formaction:1,poster:1};
var SA=Element.prototype.setAttribute,GA=Element.prototype.getAttribute;
Element.prototype.getAttribute=function(n){var v=GA.call(this,n);if(v&&UA[String(n).toLowerCase()])return unrw(v,1);return v};Element.prototype.setAttribute=function(n,v){var l=String(n).toLowerCase();if(UA[l])v=rw(v);else if(l==='srcset')v=rs(v);else if(l==='target'&&/^_(top|parent|blank)$/i.test(v))v='_self';return SA.call(this,n,v)};
function fix(el){if(!el||el.nodeType!==1)return;for(var k in UA){var v=GA.call(el,k);if(v!=null){var r=rw(v);if(r!==v)SA.call(el,k,r)}}var ss=GA.call(el,'srcset');if(ss){var r2=rs(ss);if(r2!==ss)SA.call(el,'srcset',r2)}var tg=GA.call(el,'target');if(tg&&/^_(top|parent|blank)$/i.test(tg))SA.call(el,'target','_self')}
try{new MutationObserver(function(ms){ms.forEach(function(m){if(m.type==='attributes'){fix(m.target);return}m.addedNodes.forEach(function(n){if(n.nodeType!==1)return;fix(n);if(n.querySelectorAll)n.querySelectorAll('[src],[href],[action],[srcset],[formaction],[poster],[target]').forEach(fix)})})}).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','href','action','srcset','formaction','poster','target']})}catch(e){}
})();`;

module.exports = { toProxyPath, fromProxyPath, rewriteUrl, rewriteHtml, rewriteCss };
