'use strict';

// Turns an HTML page into plain text an AI can read, with every link,
// button and form field numbered so it can be clicked or filled in.
// No JavaScript runs: this is a text browser, like Lynx.

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„', bull: '•', middot: '·', laquo: '«', raquo: '»',
  times: '×', divide: '÷', euro: '€', pound: '£', yen: '¥', cent: '¢', deg: '°', plusmn: '±',
  para: '¶', sect: '§', shy: '', zwj: '', zwnj: '', larr: '←', rarr: '→', uarr: '↑', darr: '↓',
  harr: '↔', check: '✓', hearts: '♥', star: '☆', frac12: '½', frac14: '¼', frac34: '¾', iexcl: '¡', iquest: '¿',
};

function decodeEntities(s) {
  if (!s || s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
      } catch {
        return m;
      }
    }
    const v = NAMED[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'keygen']);
const RAW = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
const RCDATA = new Set(['textarea', 'title']);
const SKIP = new Set(['template', 'svg', 'math', 'canvas', 'object', 'video', 'audio', 'datalist', 'map']);
const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'nav', 'main', 'aside', 'ul', 'ol', 'table', 'thead', 'tbody', 'tfoot',
  'tr', 'form', 'fieldset', 'legend', 'blockquote', 'pre', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'details', 'summary',
  'address', 'center', 'hgroup', 'body', 'html', 'caption', 'dialog', 'search', 'menu',
]);
const TEXTLIKE = new Set(['text', 'search', 'email', 'password', 'url', 'tel', 'number', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'range']);

const START_RE = /<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?|\s*\/(?!>))*)\s*(\/?)>/y;
const END_RE = /<\/([a-zA-Z][\w:-]*)[^>]*>/y;
const ATTR_RE = /([^\s"'>/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;

function parseAttrs(s) {
  const out = {};
  if (!s) return out;
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(s))) {
    const k = m[1].toLowerCase();
    if (k in out) continue;
    let v = m[2];
    if (v === undefined) v = '';
    else if (v[0] === '"' || v[0] === "'") v = v.slice(1, -1);
    out[k] = decodeEntities(v);
  }
  return out;
}

function tokenize(html) {
  const toks = [];
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      toks.push({ t: 'text', v: html.slice(i) });
      break;
    }
    if (lt > i) toks.push({ t: 'text', v: html.slice(i, lt) });
    i = lt;
    if (html.startsWith('<!--', i)) {
      const e = html.indexOf('-->', i + 4);
      i = e < 0 ? n : e + 3;
      continue;
    }
    const c = html[i + 1];
    if (c === '!' || c === '?') {
      const e = html.indexOf('>', i);
      i = e < 0 ? n : e + 1;
      continue;
    }
    if (c === '/') {
      END_RE.lastIndex = i;
      const m = END_RE.exec(html);
      if (m) {
        toks.push({ t: 'end', name: m[1].toLowerCase() });
        i = END_RE.lastIndex;
        continue;
      }
    } else if (/[a-zA-Z]/.test(c || '')) {
      START_RE.lastIndex = i;
      const m = START_RE.exec(html);
      if (m) {
        const name = m[1].toLowerCase();
        const tok = { t: 'start', name, a: parseAttrs(m[2]), self: !!m[3] };
        toks.push(tok);
        i = START_RE.lastIndex;
        if ((RAW.has(name) || RCDATA.has(name)) && !tok.self) {
          const close = html.toLowerCase().indexOf('</' + name, i);
          const end = close < 0 ? n : close;
          const content = html.slice(i, end);
          tok.raw = RCDATA.has(name) ? decodeEntities(content) : content;
          toks.push({ t: 'end', name });
          if (close < 0) i = n;
          else {
            const gt = html.indexOf('>', close);
            i = gt < 0 ? n : gt + 1;
          }
        }
        continue;
      }
    }
    toks.push({ t: 'text', v: '<' });
    i++;
  }
  return toks;
}

function isHidden(a) {
  if ('hidden' in a) return true;
  if (a['aria-hidden'] === 'true') return true;
  const st = a.style;
  return !!st && /(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(st);
}

function clean(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function short(s, n) {
  s = clean(s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function absUrl(v, base) {
  try {
    const u = new URL(String(v).trim(), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

// Text output that collapses whitespace like a browser does.
class Out {
  constructor() {
    this.lines = [];
    this.cur = '';
    this.pre = 0;
  }
  write(t) {
    if (!t) return;
    if (this.pre) {
      const parts = t.split('\n');
      this.cur += parts[0];
      for (let i = 1; i < parts.length; i++) {
        this.lines.push(this.cur.replace(/\s+$/, ''));
        this.cur = parts[i];
      }
      return;
    }
    t = t.replace(/\s+/g, ' ');
    if (!this.cur || /\s$/.test(this.cur)) t = t.replace(/^ /, '');
    this.cur += t;
  }
  block() {
    const c = this.cur.trim();
    if (c) this.lines.push(c);
    this.cur = '';
  }
  blank() {
    this.block();
    if (this.lines.length && this.lines[this.lines.length - 1] !== '') this.lines.push('');
  }
  text() {
    this.block();
    return this.lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
}

function describe(el) {
  const name = el.name ? ` name="${el.name}"` : '';
  switch (el.kind) {
    case 'link':
      return `[${el.n}: link "${el.text}"]`;
    case 'button':
      return `[${el.n}: button "${el.text}"${el.form ? '' : ' (no form, needs JavaScript)'}]`;
    case 'input': {
      const v = el.type === 'password' && el.value ? '••••' : el.value;
      const hint = el.label && el.label !== el.name ? ` "${el.label}"` : '';
      return `[${el.n}: ${el.type} box${hint}${name}${v ? ` = "${short(v, 80)}"` : ' (empty)'}]`;
    }
    case 'textarea':
      return `[${el.n}: text area${el.label ? ` "${el.label}"` : ''}${name}${el.value ? ` = "${short(el.value, 80)}"` : ' (empty)'}]`;
    case 'checkbox':
    case 'radio':
      return `[${el.n}: ${el.type}${el.label ? ` "${el.label}"` : ''}${name}${el.type === 'radio' ? ` value="${el.value}"` : ''} ${el.checked ? 'CHECKED' : 'not checked'}]`;
    case 'select': {
      const sel = el.options.filter((o) => o.selected).map((o) => o.label || o.value);
      const opts = el.options.slice(0, 25).map((o) => o.label || o.value);
      const more = el.options.length > 25 ? ` …+${el.options.length - 25} more` : '';
      return `[${el.n}: dropdown${name} = "${sel.join(', ')}" options: ${opts.join(' | ')}${more}]`;
    }
    case 'file':
      return `[${el.n}: file upload${name} (not supported)]`;
    case 'frame':
      return `[${el.n}: embedded frame "${el.text}"]`;
    default:
      return `[${el.n}: ${el.kind}]`;
  }
}

function parsePage(html, pageUrl) {
  const toks = tokenize(html);
  let base = pageUrl;
  for (const t of toks) {
    if (t.t === 'start' && t.name === 'base' && t.a.href) {
      const b = absUrl(t.a.href, pageUrl);
      if (b) base = b;
      break;
    }
  }

  const out = new Out();
  const elements = [];
  const forms = [];
  const formById = {};
  const lateFields = [];
  let title = '';
  let refresh = null;
  let formStack = [];
  let skipName = null;
  let skipDepth = 0;
  let capture = null; // { el, parts } while inside <a> or <button>
  let select = null;
  let optgroup = '';
  let optionOpen = null;
  const listStack = [];

  const curForm = () => formStack[formStack.length - 1] || null;
  const add = (el) => {
    el.n = elements.length + 1;
    elements.push(el);
    return el;
  };
  const emit = (s) => {
    if (capture) capture.parts.push(s);
    else out.write(s);
  };
  const attachField = (field, a) => {
    if (a.form) {
      lateFields.push({ id: a.form, field });
      return null;
    }
    const f = curForm();
    if (f) {
      field.form = f.idx;
      f.fields.push(field);
    }
    return f;
  };

  for (const tok of toks) {
    if (skipName) {
      if (tok.t === 'start' && tok.name === skipName && !tok.self) skipDepth++;
      else if (tok.t === 'end' && tok.name === skipName && --skipDepth === 0) skipName = null;
      continue;
    }

    if (tok.t === 'text') {
      if (select) {
        if (optionOpen) optionOpen.label += tok.v;
        continue;
      }
      emit(decodeEntities(tok.v));
      continue;
    }

    const name = tok.name;
    if (tok.t === 'end') {
      if (select) {
        if (name === 'option' && optionOpen) optionOpen = null;
        if (name === 'optgroup') optgroup = '';
        if (name === 'select') {
          select.options.forEach((o) => (o.label = clean(o.label)));
          if (!select.multiple && !select.options.some((o) => o.selected) && select.options[0]) select.options[0].selected = true;
          emit(' ' + describe(select) + ' ');
          select = null;
        }
        continue;
      }
      if ((name === 'a' || name === 'button') && capture && capture.tag === name) {
        const c = capture;
        capture = null;
        const txt = short(c.parts.join(' '), 120) || c.fallback;
        c.el.text = txt;
        out.write(' ' + describe(c.el) + ' ');
        continue;
      }
      if (capture) continue;
      if (name === 'form') {
        formStack.pop();
        out.blank();
        continue;
      }
      if (name === 'pre') out.pre = Math.max(0, out.pre - 1);
      if (name === 'ul' || name === 'ol') listStack.pop();
      if (/^h[1-6]$/.test(name)) out.blank();
      else if (name === 'p' || name === 'table' || name === 'blockquote') out.blank();
      else if (BLOCK.has(name) || name === 'li') {
        if (!capture) out.block();
      }
      continue;
    }

    // start tag
    const a = tok.a;
    if (name === 'title') {
      if (!title) title = clean(tok.raw);
      continue;
    }
    if (name === 'meta') {
      if ((a['http-equiv'] || '').toLowerCase() === 'refresh' && a.content) {
        const m = /^\s*(\d+)\s*[;,]\s*url\s*=\s*['"]?([^'"]+)/i.exec(a.content);
        if (m) refresh = { delay: Number(m[1]), url: absUrl(m[2], base) };
      }
      continue;
    }
    if (RAW.has(name)) {
      if (name === 'iframe' && a.src && !isHidden(a)) {
        const href = absUrl(a.src, base);
        if (href) {
          const el = add({ kind: 'frame', href, text: short(a.title || a.name || new URL(href).host, 60) });
          out.write(' ' + describe(el) + ' ');
        }
      }
      continue;
    }
    if (select) {
      if (name === 'optgroup') optgroup = a.label || '';
      if (name === 'option') {
        optionOpen = { value: 'value' in a ? a.value : null, label: '', selected: 'selected' in a, disabled: 'disabled' in a, group: optgroup };
        select.options.push(optionOpen);
      }
      continue;
    }
    if (SKIP.has(name) || (name === 'dialog' && !('open' in a)) || (isHidden(a) && !(name === 'input'))) {
      if (!VOID.has(name) && !tok.self) {
        skipName = name;
        skipDepth = 1;
      }
      continue;
    }

    if (capture && !['img', 'input', 'textarea', 'select', 'form', 'a', 'button'].includes(name)) {
      capture.parts.push(' ');
      continue;
    }
    if (name === 'br') {
      if (capture) capture.parts.push(' ');
      else {
        out.block();
      }
      continue;
    }
    if (name === 'hr') {
      out.blank();
      continue;
    }
    if (name === 'img') {
      const alt = clean(a.alt || '');
      if (capture) {
        if (alt) capture.parts.push(alt);
        else if (!capture.fallback && a.title) capture.fallback = a.title;
      } else if (alt && alt.length > 1) out.write(` (image: ${short(alt, 80)}) `);
      continue;
    }
    if (/^h[1-6]$/.test(name)) {
      out.blank();
      out.write('#'.repeat(Number(name[1])) + ' ');
      continue;
    }
    if (name === 'ul' || name === 'ol') {
      listStack.push({ ol: name === 'ol', i: 0 });
      out.block();
      continue;
    }
    if (name === 'li') {
      out.block();
      const l = listStack[listStack.length - 1];
      out.write(l && l.ol ? `${++l.i}. ` : '- ');
      continue;
    }
    if (name === 'td' || name === 'th') {
      if (out.cur.trim()) out.write(' | ');
      continue;
    }
    if (name === 'pre') {
      out.block();
      out.pre++;
      continue;
    }

    if (name === 'form') {
      out.blank();
      const f = {
        idx: forms.length + 1,
        id: a.id || '',
        name: a.name || '',
        action: absUrl(a.action || '', base) || base,
        method: (a.method || 'get').toLowerCase() === 'post' ? 'POST' : 'GET',
        enctype: (a.enctype || '').toLowerCase().includes('multipart') ? 'multipart/form-data' : 'application/x-www-form-urlencoded',
        fields: [],
      };
      forms.push(f);
      if (f.id) formById[f.id] = f;
      formStack.push(f);
      continue;
    }

    if (name === 'a' && a.href !== undefined && !capture) {
      const raw = a.href.trim();
      const href = /^javascript:/i.test(raw) ? null : absUrl(raw, base);
      if (!href) continue; // javascript: links do nothing here; their text still shows
      const el = add({ kind: 'link', href, text: '' });
      let fb = a['aria-label'] || a.title || '';
      if (!fb) {
        try {
          const u = new URL(href);
          fb = u.host + u.pathname;
        } catch {}
      }
      capture = { tag: 'a', el, parts: [], fallback: short(fb, 80) };
      continue;
    }

    if (name === 'button' && !capture) {
      const type = (a.type || 'submit').toLowerCase();
      const f = a.form ? null : curForm();
      const el = add({ kind: 'button', btype: type, name: a.name || '', value: a.value || '', text: '', disabled: 'disabled' in a, formId: a.form || '' });
      if (f && type !== 'button') el.form = f.idx;
      else if (a.form && formById[a.form] && type !== 'button') el.form = formById[a.form].idx;
      if (a.formaction) el.formaction = absUrl(a.formaction, base);
      if (a.formmethod) el.formmethod = a.formmethod.toUpperCase() === 'POST' ? 'POST' : 'GET';
      capture = { tag: 'button', el, parts: [], fallback: short(a['aria-label'] || a.title || a.value || type, 60) };
      continue;
    }

    if (name === 'input') {
      const type = (a.type || 'text').toLowerCase();
      const label = short(a['aria-label'] || a.placeholder || a.title || '', 60);
      const disabled = 'disabled' in a;
      if (type === 'hidden') {
        attachField({ type, name: a.name || '', value: a.value || '' }, a);
        continue;
      }
      if (isHidden(a)) continue;
      if (type === 'submit' || type === 'image' || type === 'button' || type === 'reset') {
        if (type === 'reset') continue;
        const f = a.form ? null : curForm();
        const el = add({ kind: 'button', btype: type === 'button' ? 'button' : 'submit', image: type === 'image', name: a.name || '', value: a.value || '', text: short(a.value || a.alt || label || (type === 'button' ? 'Button' : 'Submit'), 60), disabled, formId: a.form || '' });
        if (f && type !== 'button') el.form = f.idx;
        else if (a.form && formById[a.form] && type !== 'button') el.form = formById[a.form].idx;
        if (a.formaction) el.formaction = absUrl(a.formaction, base);
        emit(' ' + describe(el) + ' ');
        continue;
      }
      let el;
      if (type === 'checkbox' || type === 'radio') {
        el = add({ kind: type, type, name: a.name || '', value: 'value' in a ? a.value : 'on', checked: 'checked' in a, label, disabled });
      } else if (type === 'file') {
        el = add({ kind: 'file', type, name: a.name || '', label, disabled });
      } else {
        el = add({ kind: 'input', type: TEXTLIKE.has(type) ? type : 'text', name: a.name || '', value: a.value || '', label, disabled, required: 'required' in a });
      }
      attachField(el, a);
      emit(' ' + describe(el) + ' ');
      continue;
    }

    if (name === 'textarea') {
      const el = add({ kind: 'textarea', type: 'textarea', name: a.name || '', value: (tok.raw || '').replace(/^\n/, ''), label: short(a['aria-label'] || a.placeholder || '', 60), disabled: 'disabled' in a });
      attachField(el, a);
      emit(' ' + describe(el) + ' ');
      continue;
    }

    if (name === 'select') {
      const el = add({ kind: 'select', type: 'select', name: a.name || '', multiple: 'multiple' in a, options: [], disabled: 'disabled' in a });
      attachField(el, a);
      select = el;
      continue;
    }

    if (BLOCK.has(name) && !capture) out.block();
  }

  if (capture) {
    capture.el.text = short(capture.parts.join(' '), 120) || capture.fallback;
    out.write(' ' + describe(capture.el) + ' ');
  }

  for (const lf of lateFields) {
    const f = formById[lf.id];
    if (f) {
      lf.field.form = f.idx;
      f.fields.push(lf.field);
    }
  }
  for (const el of elements) {
    if (el.kind === 'button' && el.formId && el.btype !== 'button' && formById[el.formId]) el.form = formById[el.formId].idx;
    if (el.kind !== 'link' && el.kind !== 'frame' && el.kind !== 'button' && el.form === undefined) el.form = 0;
  }
  let text = out.text();
  if (refresh && refresh.url) {
    const el = add({ kind: 'link', href: refresh.url, text: `Page redirect after ${refresh.delay}s (meta refresh)` });
    text += '\n\n' + describe(el);
  }

  return { title, base, text, elements, forms, refresh };
}

// Name=value pairs a form sends when submitted with the given button.
function formPairs(form, button) {
  const pairs = [];
  for (const f of form.fields) {
    if (!f.name || f.disabled) continue;
    if (f.type === 'checkbox' || f.type === 'radio') {
      if (f.checked) pairs.push([f.name, f.value]);
    } else if (f.type === 'select') {
      for (const o of f.options) if (o.selected && !o.disabled) pairs.push([f.name, o.value === null ? o.label : o.value]);
    } else if (f.type === 'file') {
      continue;
    } else pairs.push([f.name, f.value || '']);
  }
  if (button && button.name) {
    if (button.image) pairs.push([button.name + '.x', '1'], [button.name + '.y', '1']);
    else pairs.push([button.name, button.value || '']);
  } else if (button && button.image) pairs.push(['x', '1'], ['y', '1']);
  return pairs;
}

module.exports = { parsePage, describe, formPairs, decodeEntities, clean };
