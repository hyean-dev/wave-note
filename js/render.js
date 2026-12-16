// Markdown → HTML with Obsidian syntax: [[links]], ![[embeds]], #tags, ==highlight==, callouts, tasks, properties.
import { MarkdownIt, taskLists, mark, footnote } from '../vendor/md.js';
import { splitFrontmatter, parseLinkText } from './vault.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function wikilinkPlugin(md) {
  md.inline.ruler.before('link', 'wikilink', (state, silent) => {
    const src = state.src; let pos = state.pos; let embed = false;
    if (src.charCodeAt(pos) === 0x21 /* ! */) { embed = true; pos++; }
    if (src.charCodeAt(pos) !== 0x5b || src.charCodeAt(pos + 1) !== 0x5b) return false;
    const end = src.indexOf(']]', pos + 2);
    if (end < 0) return false;
    const raw = src.slice(pos + 2, end);
    if (!raw || raw.includes('\n') || raw.includes('[[')) return false;
    if (!silent) { const t = state.push('wikilink', '', 0); t.meta = { raw, embed, ...parseLinkText(raw) }; }
    state.pos = end + 2;
    return true;
  });
  md.renderer.rules.wikilink = (tokens, i, opts, env) => {
    const { target, sub, alias, embed, raw } = tokens[i].meta;
    const resolved = env.resolve ? env.resolve(target, env.path) : null;
    const label = alias || (target ? target.split('/').pop() : '') + (sub ? (target ? ' › ' : '') + sub.replace(/^\^/, '') : '') || raw;
    if (embed) {
      const p = resolved || '';
      if (/\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(p)) {
        const w = alias && /^\d+(x\d+)?$/.test(alias) ? ` style="width:${alias.split('x')[0]}px"` : '';
        return `<img class="embed-img" data-embed="${esc(p)}" alt="${esc(target)}"${w}>`;
      }
      if (/\.md$/i.test(p)) return `<div class="transclude" data-transclude="${esc(p)}" data-sub="${esc(sub || '')}"></div>`;
      if (/\.pdf$/i.test(p)) return `<div class="pdf-embed" data-pdf="${esc(p)}" data-sub="${esc(sub || '')}"></div>`;
      if (p) return `<a class="internal-link file-link" data-href="${esc(p)}">📎 ${esc(label)}</a>`;
      return `<span class="internal-link unresolved" data-target="${esc(target)}">${esc(label)}</span>`;
    }
    const cls = resolved || !target ? 'internal-link' : 'internal-link unresolved';
    return `<a class="${cls}" data-href="${esc(resolved || '')}" data-target="${esc(target)}" data-sub="${esc(sub || '')}">${esc(label)}</a>`;
  };
}

function tagPlugin(md) {
  md.inline.ruler.after('wikilink', 'hashtag', (state, silent) => {
    const src = state.src; const pos = state.pos;
    if (src.charCodeAt(pos) !== 0x23) return false;
    if (pos > 0 && !/[\s(]/.test(src[pos - 1])) return false;
    const m = /^#([^\s#!@$%^&*()=+[\]{};:'",.<>/?\\|`~]+)/.exec(src.slice(pos));
    if (!m || /^\d+$/.test(m[1])) return false;
    if (!silent) { const t = state.push('hashtag', '', 0); t.content = m[1]; }
    state.pos += m[0].length;
    return true;
  });
  md.renderer.rules.hashtag = (tokens, i) => `<a class="tag" data-tag="${esc(tokens[i].content)}">#${esc(tokens[i].content)}</a>`;
}

const CALLOUT_ICONS = { note: '✎', info: 'ℹ', tip: '💡', hint: '💡', important: '❗', success: '✓', check: '✓', done: '✓', question: '?', help: '?', faq: '?', warning: '⚠', caution: '⚠', attention: '⚠', failure: '✗', fail: '✗', missing: '✗', danger: '⚡', error: '⚡', bug: '🐞', example: '▤', quote: '❝', cite: '❝', abstract: '≡', summary: '≡', tldr: '≡', todo: '☐' };
function calloutPlugin(md) {
  md.core.ruler.after('inline', 'callout', (state) => {
    const tk = state.tokens;
    for (let i = 0; i < tk.length; i++) {
      if (tk[i].type !== 'blockquote_open') continue;
      const inl = tk[i + 2];
      if (!inl || inl.type !== 'inline') continue;
      const m = /^\[!([\w-]+)\]([+-]?)[ \t]*(.*)/.exec(inl.content);
      if (!m) continue;
      const type = m[1].toLowerCase();
      tk[i].attrSet('class', `callout callout-${type}`);
      tk[i].attrSet('data-callout', type);
      if (m[2] === '-') tk[i].attrJoin('class', 'collapsed');
      // first line becomes the title, the rest of the paragraph stays as body
      const firstLine = inl.content.split('\n')[0];
      const rest = inl.content.slice(firstLine.length + 1);
      const title = m[3] || type.charAt(0).toUpperCase() + type.slice(1);
      const titleTok = new state.Token('html_block', '', 0);
      titleTok.content = `<div class="callout-title"><span class="callout-icon">${CALLOUT_ICONS[type] || '✎'}</span>${md.renderInline(title, state.env)}</div>`;
      if (rest.trim()) {
        const kids = []; md.inline.parse(rest, md, state.env, kids);
        inl.content = rest; inl.children = kids;
        tk.splice(i + 1, 0, titleTok);
      } else {
        tk.splice(i + 1, 3, titleTok); // drop the empty paragraph
      }
    }
  });
}

// $inline$ and $$block$$ math (rendered later with KaTeX)
function mathPlugin(md) {
  md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
    const src = state.src; const pos = state.pos;
    if (src.charCodeAt(pos) !== 0x24) return false;
    if (src.charCodeAt(pos + 1) === 0x24) { // $$...$$ inline
      const end = src.indexOf('$$', pos + 2); if (end < 0) return false;
      if (!silent) { const t = state.push('math_block_inline', '', 0); t.content = src.slice(pos + 2, end); }
      state.pos = end + 2; return true;
    }
    const next = src.charAt(pos + 1); if (!next || /\s/.test(next)) return false;
    let end = pos + 1;
    while ((end = src.indexOf('$', end)) >= 0) { if (src.charAt(end - 1) !== '\\') break; end++; }
    if (end < 0 || /\s/.test(src.charAt(end - 1)) || /\d/.test(src.charAt(end + 1) || '')) return false;
    if (!silent) { const t = state.push('math_inline', '', 0); t.content = src.slice(pos + 1, end); }
    state.pos = end + 1; return true;
  });
  md.block.ruler.before('fence', 'math_block', (state, start, end, silent) => {
    const s0 = state.bMarks[start] + state.tShift[start]; const line0 = state.src.slice(s0, state.eMarks[start]);
    if (!line0.startsWith('$$')) return false;
    const rest = line0.slice(2);
    if (rest.trim().endsWith('$$') && rest.trim().length > 2) { if (!silent) { const t = state.push('math_block', 'div', 0); t.content = rest.trim().slice(0, -2); t.map = [start, start + 1]; } state.line = start + 1; return true; }
    let n = start + 1; let body = rest ? [rest] : [];
    for (; n < end; n++) {
      const l = state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
      if (l.trim().endsWith('$$')) { body.push(l.trim().slice(0, -2)); break; }
      body.push(state.src.slice(state.bMarks[n], state.eMarks[n]));
    }
    if (n >= end) return false;
    if (!silent) { const t = state.push('math_block', 'div', 0); t.content = body.join('\n'); t.map = [start, n + 1]; }
    state.line = n + 1; return true;
  });
  md.renderer.rules.math_inline = (t, i) => `<span class="math math-inline" data-tex="${esc(t[i].content)}">${esc(t[i].content)}</span>`;
  md.renderer.rules.math_block_inline = (t, i) => `<span class="math math-display" data-tex="${esc(t[i].content)}">${esc(t[i].content)}</span>`;
  md.renderer.rules.math_block = (t, i) => `<div class="math math-display" data-tex="${esc(t[i].content)}">${esc(t[i].content)}</div>`;
}

/** data-line on blocks: task toggles, double-click to edit at the same spot */
function lineAttrs(md) {
  md.core.ruler.push('line_attrs', (state) => {
    const off = state.env.lineOffset || 0;
    for (const t of state.tokens) if (t.map && t.nesting === 1) t.attrSet('data-line', String(t.map[0] + off));
  });
}

const md = new MarkdownIt({ html: true, linkify: true, breaks: true, typographer: false })
  .use(wikilinkPlugin).use(tagPlugin).use(mark).use(footnote).use(taskLists, { enabled: true, label: false }).use(calloutPlugin).use(mathPlugin).use(lineAttrs);

const defaultFence = md.renderer.rules.fence;
md.renderer.rules.fence = (tokens, i, opts, env, self) => {
  const t = tokens[i]; const lang = (t.info || '').trim().split(/\s+/)[0].toLowerCase();
  if (lang === 'mermaid') return `<div class="mermaid-src" data-line="${t.map ? t.map[0] + (env.lineOffset || 0) : ''}" data-src="${esc(t.content)}"><pre>${esc(t.content)}</pre></div>`;
  if (lang === 'math') return `<div class="math math-display" data-tex="${esc(t.content)}">${esc(t.content)}</div>`;
  return defaultFence(tokens, i, opts, env, self);
};
md.renderer.rules.table_open = (t, i, o, e, self) => '<div class="table-wrap">' + self.renderToken(t, i, o);
md.renderer.rules.table_close = (t, i, o, e, self) => self.renderToken(t, i, o) + '</div>';

// links: external opens outside, relative markdown links become internal
const defaultLink = md.renderer.rules.link_open || ((t, i, o, e, s) => s.renderToken(t, i, o));
md.renderer.rules.link_open = (tokens, i, opts, env, self) => {
  const href = tokens[i].attrGet('href') || '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) { tokens[i].attrSet('class', 'external-link'); tokens[i].attrSet('data-external', href); }
  else {
    const target = decodeURI(href).replace(/#.*$/, '');
    const r = env.resolve ? env.resolve(target, env.path) : null;
    tokens[i].attrSet('class', r ? 'internal-link' : 'internal-link unresolved');
    tokens[i].attrSet('data-href', r || ''); tokens[i].attrSet('data-target', target);
    tokens[i].attrSet('href', '#');
  }
  return defaultLink(tokens, i, opts, env, self);
};
md.renderer.rules.image = (tokens, i, opts, env) => {
  const t = tokens[i]; const src = t.attrGet('src') || ''; const alt = t.content;
  if (/^(https?:|data:)/i.test(src)) return `<img src="${esc(src)}" alt="${esc(alt)}">`;
  const r = env.resolve ? env.resolve(decodeURI(src), env.path) : null;
  return `<img class="embed-img" data-embed="${esc(r || '')}" alt="${esc(alt)}">`;
};

// ---------------- sanitize (notes can come from anywhere: Drive sync, Claude, the web) ----------------
const DROP = new Set(['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'STYLE', 'BASE', 'FORM']);
function sanitize(root) {
  const walk = (el) => {
    for (const c of [...el.children]) {
      if (DROP.has(c.tagName)) { c.remove(); continue; }
      for (const a of [...c.attributes]) {
        const n = a.name.toLowerCase();
        if (n.startsWith('on') || ((n === 'href' || n === 'src' || n === 'xlink:href') && /^\s*(javascript|vbscript):/i.test(a.value))) c.removeAttribute(a.name);
      }
      walk(c);
    }
  };
  walk(root);
}

function propsHtml(fm, fmText) {
  if (!fm) return fmText ? `<pre class="props-raw">${esc(fmText)}</pre>` : '';
  const rows = Object.entries(fm).map(([k, v]) => {
    const vals = Array.isArray(v) ? v : [v];
    const cell = vals.map((x) => {
      if (x == null) return '';
      if (x instanceof Date) return esc(x.toISOString().slice(0, 10));
      if (typeof x === 'object') return `<code>${esc(JSON.stringify(x))}</code>`;
      const s = String(x);
      if (/\[\[[^\]]+\]\]/.test(s)) return md.renderInline(s, propsHtml.env);
      if (k === 'tags' || k === 'tag') return `<a class="tag" data-tag="${esc(s.replace(/^#/, ''))}">#${esc(s.replace(/^#/, ''))}</a>`;
      return esc(s);
    }).map((c) => `<span class="prop-val">${c}</span>`).join('');
    return `<div class="prop"><div class="prop-key">${esc(k)}</div><div class="prop-vals">${cell}</div></div>`;
  }).join('');
  return `<div class="properties">${rows}</div>`;
}

/** render a whole note into `el`. env: { path, resolve } */
export function renderNote(el, text, env) {
  const { fm, fmText, body, bodyOffset } = splitFrontmatter(text);
  const lineOffset = text.slice(0, bodyOffset).split('\n').length - 1;
  const e = { ...env, lineOffset };
  propsHtml.env = e;
  el.innerHTML = propsHtml(fm, fmText) + md.render(body, e);
  sanitize(el);
  return el;
}

/** a section of a note (heading or ^block) for transclusion */
export function renderSection(el, text, sub, env) {
  let { body } = splitFrontmatter(text);
  if (sub) {
    if (sub.startsWith('^')) {
      const id = sub.slice(1); const line = body.split('\n').find((l) => l.trim().endsWith('^' + id));
      body = line ? line.replace(new RegExp('\\s*\\^' + id + '\\s*$'), '') : '';
    } else {
      const lines = body.split('\n'); let start = -1, level = 0;
      for (let i = 0; i < lines.length; i++) {
        const h = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]);
        if (!h) continue;
        if (start < 0 && h[2].trim() === sub.trim()) { start = i; level = h[1].length; continue; }
        if (start >= 0 && h[1].length <= level) { body = lines.slice(start, i).join('\n'); start = -2; break; }
      }
      if (start >= 0) body = lines.slice(start).join('\n');
      else if (start === -1) body = '';
    }
  }
  el.innerHTML = md.render(body, { ...env, lineOffset: 0 });
  sanitize(el);
}

export const renderInline = (s, env) => md.renderInline(s, env || {});
export { esc };
