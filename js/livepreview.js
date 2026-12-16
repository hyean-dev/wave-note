// Live Preview: Obsidian's default editing mode. Markdown marks are hidden on lines the cursor is not on,
// links/checkboxes/images/tables/rules are shown as they will look. Lines the cursor touches show the raw text.
import { EditorView, Decoration, WidgetType, StateField, syntaxTree, ensureSyntaxTree } from '../vendor/cm.js';

const hide = Decoration.replace({});
const cls = (c) => Decoration.mark({ class: c });
const line = (c) => Decoration.line({ class: c });

class LinkWidget extends WidgetType {
  constructor(text, raw, resolved, embed, opts) { super(); this.text = text; this.raw = raw; this.resolved = resolved; this.embed = embed; this.opts = opts; }
  eq(o) { return o.text === this.text && o.raw === this.raw && o.resolved === this.resolved; }
  toDOM() {
    const a = document.createElement('span');
    a.className = 'cm-lp-wikilink' + (this.resolved ? '' : ' unresolved') + (this.embed ? ' embed' : '');
    a.textContent = (this.embed ? '↳ ' : '') + this.text;
    a.title = this.raw;
    a.addEventListener('mousedown', (e) => { if (e.button > 1) return; e.preventDefault(); e.stopPropagation(); this.opts.openLink(this.raw, e.ctrlKey || e.metaKey || e.button === 1); });
    return a;
  }
  ignoreEvent() { return true; }
}
class ImageWidget extends WidgetType {
  constructor(target, width, opts) { super(); this.target = target; this.width = width; this.opts = opts; }
  eq(o) { return o.target === this.target && o.width === this.width; }
  toDOM() {
    const img = document.createElement('img'); img.className = 'cm-lp-img'; img.alt = this.target;
    if (this.width) img.style.width = this.width + 'px';
    if (/^(https?:|data:)/i.test(this.target)) img.src = this.target;
    else this.opts.imageUrl(this.target).then((u) => { if (u) img.src = u; else img.classList.add('broken'); }).catch(() => img.classList.add('broken'));
    return img;
  }
  ignoreEvent() { return false; }
}
class CheckboxWidget extends WidgetType {
  constructor(checked, pos) { super(); this.checked = checked; this.pos = pos; }
  eq(o) { return o.checked === this.checked && o.pos === this.pos; }
  toDOM(view) {
    const c = document.createElement('input'); c.type = 'checkbox'; c.className = 'cm-lp-check'; c.checked = this.checked;
    c.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    c.addEventListener('click', (e) => {
      e.preventDefault();
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? ' ' : 'x' } });
    });
    return c;
  }
  ignoreEvent() { return true; }
}
class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement('span'); s.className = 'cm-lp-bullet'; s.textContent = '•'; return s; }
}
class HrWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement('span'); s.className = 'cm-lp-hr'; return s; }
}
class BlockWidget extends WidgetType {
  constructor(html, from, kind) { super(); this.html = html; this.from = from; this.kind = kind; }
  eq(o) { return o.html === this.html && o.from === this.from; }
  toDOM(view) {
    const d = document.createElement('div'); d.className = 'cm-lp-block markdown cm-lp-' + this.kind; d.innerHTML = this.html;
    d.addEventListener('mousedown', (e) => {
      if (e.target.closest('a')) return;
      e.preventDefault(); view.dispatch({ selection: { anchor: this.from } }); view.focus();
    });
    return d;
  }
  ignoreEvent(e) { return e.type !== 'mousedown'; }
}

function build(state, opts) {
  const doc = state.doc; const decos = [];
  const sel = state.selection.ranges;
  const activeLines = new Set();
  for (const r of sel) for (let n = doc.lineAt(r.from).number; n <= doc.lineAt(r.to).number; n++) activeLines.add(n);
  const isActive = (pos) => activeLines.has(doc.lineAt(pos).number);
  const touches = (a, b) => sel.some((r) => r.from <= b && r.to >= a);
  const replaced = []; // [from, to] ranges already replaced, to avoid overlaps
  const free = (a, b) => !replaced.some(([x, y]) => a < y && b > x);
  const rep = (a, b, deco) => { if (a >= b || !free(a, b)) return false; replaced.push([a, b]); decos.push(deco.range(a, b)); return true; };

  // YAML frontmatter at the very top: leave it as dimmed source
  let fmEnd = 0;
  const fm = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?=\r?\n|$)/.exec(doc.sliceString(0, Math.min(doc.length, 20000)));
  if (fm) {
    fmEnd = fm[0].length;
    if (!touches(0, fmEnd) && opts.renderBlock) {
      // properties shown like reading view; clicking them reveals the YAML
      rep(0, doc.lineAt(fmEnd).to, Decoration.replace({ widget: new BlockWidget(opts.renderBlock(doc.sliceString(0, fmEnd) + '\n'), 4, 'props'), block: true }));
    } else for (let n = 1; n <= doc.lineAt(fmEnd).number; n++) decos.push(line('cm-lp-fm').range(doc.line(n).from));
  }

  const tree = ensureSyntaxTree(state, doc.length, 300) || syntaxTree(state);
  const code = []; // inline/fenced code ranges (no link parsing inside)
  tree.iterate({
    enter: (node) => {
      const { name, from, to } = node;
      if (from < fmEnd) return name === 'Document';
      switch (name) {
        case 'FencedCode': case 'CodeBlock': {
          code.push([from, to]);
          for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) decos.push(line('cm-lp-codeblock').range(doc.line(n).from));
          return false;
        }
        case 'InlineCode': code.push([from, to]); if (!isActive(from)) decos.push(cls('cm-lp-code').range(from, to)); return true;
        case 'CodeMark': if (node.node.parent?.name === 'InlineCode' && !isActive(from)) rep(from, to, hide); return false;
        case 'HeaderMark': {
          if (isActive(from)) return false;
          const after = doc.sliceString(to, to + 1) === ' ' ? to + 1 : to;
          if (node.node.parent?.name?.startsWith('ATXHeading')) rep(from, after, hide);
          else rep(from, to, hide); // setext underline
          return false;
        }
        case 'EmphasisMark': case 'StrikethroughMark': if (!isActive(from)) rep(from, to, hide); return false;
        case 'QuoteMark': {
          if (!isActive(from)) rep(from, doc.sliceString(to, to + 1) === ' ' ? to + 1 : to, hide);
          return false;
        }
        case 'Blockquote': {
          for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) decos.push(line('cm-lp-quote').range(doc.line(n).from));
          return true;
        }
        case 'HorizontalRule': if (!isActive(from)) rep(from, to, Decoration.replace({ widget: new HrWidget() })); return false;
        case 'ListMark': {
          if (isActive(from)) return false;
          const mark = doc.sliceString(from, to);
          const rest = doc.sliceString(to, to + 5);
          if (/^ \[[ xX]\]/.test(rest)) rep(from, to + 1, hide);         // task: the checkbox stands in for the bullet
          else if (/^[-*+]$/.test(mark)) rep(from, to, Decoration.replace({ widget: new BulletWidget() }));
          return false;
        }
        case 'TaskMarker': {
          const checked = /x/i.test(doc.sliceString(from, to));
          if (!touches(from, to)) rep(from, to, Decoration.replace({ widget: new CheckboxWidget(checked, from) }));
          const ln = doc.lineAt(from);
          if (checked) decos.push(cls('cm-lp-done').range(to, ln.to > to ? ln.to : to));
          return false;
        }
        case 'Image': {
          if (isActive(from)) return false;
          const m = /^!\[([^\]]*)\]\(([^)\s]+)/.exec(doc.sliceString(from, to));
          if (m) rep(from, to, Decoration.replace({ widget: new ImageWidget(decodeURI(m[2]), /^\d+$/.test(m[1]) ? +m[1] : 0, opts) }));
          return false;
        }
        case 'Link': {
          if (isActive(from)) return false;
          const n = node.node; const marks = []; let url = null;
          for (let c = n.firstChild; c; c = c.nextSibling) { if (c.name === 'LinkMark') marks.push(c); if (c.name === 'URL') url = doc.sliceString(c.from, c.to); }
          if (marks.length >= 2 && url != null) {
            const textFrom = marks[0].to, textTo = marks[1].from;
            if (textTo > textFrom && free(from, to)) {
              replaced.push([from, to]);
              decos.push(hide.range(from, textFrom));
              decos.push(Decoration.mark({ class: 'cm-lp-link', attributes: { 'data-url': url } }).range(textFrom, textTo));
              decos.push(hide.range(textTo, to));
            }
          }
          return false;
        }
        case 'Table': {
          if (touches(from, to) || !opts.renderBlock) return false;
          const a = doc.lineAt(from).from, b = doc.lineAt(to).to;
          rep(a, b, Decoration.replace({ widget: new BlockWidget(opts.renderBlock(doc.sliceString(a, b)), a, 'table'), block: true }));
          return false;
        }
        default: return true;
      }
    },
  });

  // things the markdown parser doesn't know: [[links]], ==highlight==, #tags, callout headers
  const inCode = (p) => code.some(([a, b]) => p >= a && p < b);
  const startLine = fmEnd ? doc.lineAt(fmEnd).number + 1 : 1;
  for (let n = startLine; n <= doc.lines; n++) {
    const ln = doc.line(n); const text = ln.text; const act = activeLines.has(n);
    if (!text) continue;
    let m;
    const wiki = /(!?)\[\[([^\]\n]+?)\]\]/g;
    while ((m = wiki.exec(text))) {
      const a = ln.from + m.index, b = a + m[0].length;
      if (inCode(a)) continue;
      if (act) { decos.push(cls('cm-wikilink').range(a, b)); continue; }
      const raw = m[2];
      const bar = raw.indexOf('|'); const target0 = (bar >= 0 ? raw.slice(0, bar) : raw).replace(/\\$/, '');
      const alias = bar >= 0 ? raw.slice(bar + 1) : null;
      const hash = target0.indexOf('#'); const target = (hash >= 0 ? target0.slice(0, hash) : target0).trim(); const sub = hash >= 0 ? target0.slice(hash + 1) : null;
      const resolved = target ? opts.resolveLink(target) : true;
      if (m[1] && resolved && /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(resolved)) {
        rep(a, b, Decoration.replace({ widget: new ImageWidget(resolved, alias && /^\d+$/.test(alias) ? +alias : 0, { imageUrl: opts.imageUrl, resolved: true }) }));
        continue;
      }
      const label = alias || (target ? target.split('/').pop() : '') + (sub ? (target ? ' › ' : '') + sub.replace(/^\^/, '') : '');
      rep(a, b, Decoration.replace({ widget: new LinkWidget(label, raw, !!resolved, !!m[1], opts) }));
    }
    const hl = /==([^=\n]+)==/g;
    while ((m = hl.exec(text))) {
      const a = ln.from + m.index, b = a + m[0].length;
      if (inCode(a) || !free(a, b)) continue;
      if (!act) { rep(a, a + 2, hide); rep(b - 2, b, hide); }
      decos.push(cls('cm-mark').range(a, b));
    }
    const tag = /(^|[\s(])(#[^\s#!@$%^&*()=+[\]{};:'",.<>/?\\|`~]+)/g;
    while ((m = tag.exec(text))) {
      const a = ln.from + m.index + m[1].length, b = a + m[2].length;
      if (inCode(a) || /^#\d+$/.test(m[2]) || !free(a, b)) continue;
      if (/^#{1,6}$/.test(m[2])) continue;
      decos.push(cls('cm-tag').range(a, b));
    }
    const co = /^((?:>\s*)+)\[!([\w-]+)\]([+-]?)\s?(.*)$/.exec(text);
    if (co) {
      decos.push(line('cm-lp-callout cm-lp-callout-' + co[2].toLowerCase()).range(ln.from));
      const a = ln.from + co[1].length; const b = a + co[2].length + 3 + co[3].length;
      if (!act) { rep(a, Math.min(b + (text[b - ln.from] === ' ' ? 1 : 0), ln.to), hide); const ts = Math.min(b + 1, ln.to); if (co[4] && ts < ln.to) decos.push(cls('cm-lp-callout-title').range(ts, ln.to)); }
    }
  }
  return Decoration.set(decos.filter((d) => d.from < d.to || d.value.point), true);
}

export function livePreview(opts) {
  const field = StateField.define({
    create: (state) => build(state, opts),
    update: (deco, tr) => (tr.docChanged || tr.selection || tr.reconfigured ? build(tr.state, opts) : deco),
    provide: (f) => EditorView.decorations.from(f),
  });
  const clicks = EditorView.domEventHandlers({
    mousedown: (e) => {
      const a = e.target.closest?.('.cm-lp-link');
      if (!a || e.button > 1) return false;
      e.preventDefault(); opts.openUrl(a.dataset.url, e.ctrlKey || e.metaKey || e.button === 1);
      return true;
    },
  });
  return [field, clicks, EditorView.editorAttributes.of({ class: 'cm-live-preview' })];
}
