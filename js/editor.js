// Source editor (CodeMirror 6) with Obsidian touches: [[ completion, Ctrl+click links, link/tag colouring.
import {
  EditorView, keymap, drawSelection, highlightActiveLine, Decoration, ViewPlugin, MatchDecorator, dropCursor, highlightSpecialChars,
  EditorState, Compartment, EditorSelection,
  markdown, markdownLanguage,
  autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, startCompletion,
  defaultKeymap, history, historyKeymap, indentWithTab, deleteLine,
  searchKeymap, highlightSelectionMatches, openSearchPanel,
  syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching, foldKeymap, foldGutter, tags,
} from '../vendor/cm.js';
import { livePreview } from './livepreview.js';

// ---- Obsidian-style editing commands ----
/** toggle `mark` around the selection (Ctrl+B / Ctrl+I / Ctrl+/ comment) */
const wrapWith = (before, after = before) => (view) => {
  view.dispatch(view.state.changeByRange((r) => {
    const doc = view.state.doc;
    const outer = doc.sliceString(r.from - before.length, r.to + after.length);
    if (outer.startsWith(before) && outer.endsWith(after) && r.from - before.length >= 0) {
      return { changes: [{ from: r.from - before.length, to: r.from }, { from: r.to, to: r.to + after.length }], range: EditorSelection.range(r.from - before.length, r.to - before.length) };
    }
    const inner = doc.sliceString(r.from, r.to);
    if (inner.length >= before.length + after.length && inner.startsWith(before) && inner.endsWith(after)) {
      return { changes: { from: r.from, to: r.to, insert: inner.slice(before.length, inner.length - after.length) }, range: EditorSelection.range(r.from, r.to - before.length - after.length) };
    }
    return { changes: [{ from: r.from, insert: before }, { from: r.to, insert: after }], range: EditorSelection.range(r.from + before.length, r.to + before.length) };
  }));
  return true;
};
/** Ctrl+K: [selection](|) */
const insertMdLink = (view) => {
  view.dispatch(view.state.changeByRange((r) => {
    const sel = view.state.sliceDoc(r.from, r.to);
    const text = `[${sel}]()`;
    const cursor = sel ? r.from + text.length - 1 : r.from + 1;
    return { changes: { from: r.from, to: r.to, insert: text }, range: EditorSelection.cursor(cursor) };
  }));
  return true;
};
/** Ctrl+L: plain line → "- [ ] ", list item → checkbox, checkbox → checked/unchecked */
const toggleCheckbox = (view) => {
  const st = view.state; const changes = []; const seen = new Set();
  for (const r of st.selection.ranges) {
    for (let n = st.doc.lineAt(r.from).number; n <= st.doc.lineAt(r.to).number; n++) {
      if (seen.has(n)) continue; seen.add(n);
      const line = st.doc.line(n); const t = line.text;
      let m;
      if ((m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])\]/.exec(t))) changes.push({ from: line.from + m[1].length, to: line.from + m[1].length + 1, insert: m[2] === ' ' ? 'x' : ' ' });
      else if ((m = /^(\s*(?:[-*+]|\d+[.)])\s+)/.exec(t))) changes.push({ from: line.from + m[1].length, insert: '[ ] ' });
      else { const ind = /^\s*/.exec(t)[0].length; changes.push({ from: line.from + ind, insert: '- [ ] ' }); }
    }
  }
  view.dispatch({ changes });
  return true;
};

const hl = HighlightStyle.define([
  { tag: tags.heading1, class: 'cm-h1' }, { tag: tags.heading2, class: 'cm-h2' }, { tag: tags.heading3, class: 'cm-h3' },
  { tag: [tags.heading4, tags.heading5, tags.heading6], class: 'cm-h4' },
  { tag: tags.strong, fontWeight: '700' }, { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.link, class: 'cm-link' }, { tag: tags.url, class: 'cm-url' },
  { tag: tags.monospace, class: 'cm-code' }, { tag: tags.quote, class: 'cm-quote' },
  { tag: [tags.processingInstruction, tags.meta], class: 'cm-meta' },
  { tag: tags.contentSeparator, class: 'cm-hr' },
]);

const linkDeco = new MatchDecorator({
  regexp: /!?\[\[[^\]\n]+\]\]|(?<=^|[\s(])#[^\s#!@$%^&*()=+[\]{};:'",.<>/?\\|`~]+|==[^=\n]+==/g,
  decoration: (m) => Decoration.mark({ class: m[0].startsWith('#') ? 'cm-tag' : m[0].startsWith('==') ? 'cm-mark' : 'cm-wikilink' }),
});
const linkPlugin = ViewPlugin.fromClass(class {
  constructor(v) { this.d = linkDeco.createDeco(v); }
  update(u) { this.d = linkDeco.updateDeco(u, this.d); }
}, { decorations: (p) => p.d });

/** link text under a document position, if any */
function linkAt(state, pos) {
  const line = state.doc.lineAt(pos); const re = /\[\[([^\]\n]+)\]\]/g; let m;
  while ((m = re.exec(line.text))) {
    const a = line.from + m.index, b = a + m[0].length;
    if (pos >= a && pos <= b) return m[1];
  }
  const md = /\[[^\]]*\]\(([^)\s]+)\)/g;
  while ((m = md.exec(line.text))) {
    const a = line.from + m.index, b = a + m[0].length;
    if (pos >= a && pos <= b) return { url: m[1] };
  }
  return null;
}

export function createEditor(host, { onChange, onSave, onOpenLink, getTargets, getHeadings, fontSize, linkFor, lp, blockTargets, onFiles }) {
  const wrapComp = new Compartment(); const themeComp = new Compartment(); const lpComp = new Compartment();
  let lpOn = lp ? lp.enabled !== false : false;
  const lpExt = lp ? livePreview(lp) : [];
  let silent = false; let curFont = fontSize || 16;
  const fontTheme = (px) => EditorView.theme({ '&': { fontSize: px + 'px' } });

  const wikiComplete = (ctx) => {
    const before = ctx.matchBefore(/!?\[\[[^\]\n]*$/);
    if (!before) return null;
    const startIdx = before.text.indexOf('[[') + 2;
    const typed = before.text.slice(startIdx);
    const from = before.from + startIdx;
    // after "#": headings of that note
    const hash = typed.indexOf('#');
    const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2);
    const close = after === ']]' ? '' : ']]';
    if (hash >= 0 && typed[hash + 1] === '^' && blockTargets) {
      // [[note#^ → paragraphs of that note; picking one without an id gives it one
      const note = typed.slice(0, hash);
      const bt = blockTargets(note); if (!bt) return null;
      return {
        from: from + hash + 2, filter: true,
        options: bt.items.map((b) => ({
          label: b.text.slice(0, 80) || '(빈 줄)', detail: b.id ? '^' + b.id : '', type: 'block', boost: b.id ? 50 : 0,
          apply: async (view, _c, a, b2) => {
            const id = b.id || await bt.assign(b);
            const tail = view.state.sliceDoc(b2, b2 + 2) === ']]' ? '' : ']]';
            view.dispatch({ changes: { from: a, to: b2, insert: id + tail }, selection: { anchor: a + id.length + tail.length } });
          },
        })),
      };
    }
    if (hash >= 0) {
      const note = typed.slice(0, hash);
      const hs = getHeadings(note) || [];
      return { from: from + hash + 1, options: hs.map((h) => ({ label: h.text, detail: 'H' + h.level, apply: h.text + close })), validFor: /^[^\]|]*$/ };
    }
    const q = typed.toLowerCase();
    const opts = getTargets().filter((t) => !q || t.label.toLowerCase().includes(q) || t.path.toLowerCase().includes(q))
      .sort((a, b) => {
        const as = a.label.toLowerCase().startsWith(q) ? 0 : 1, bs = b.label.toLowerCase().startsWith(q) ? 0 : 1;
        return as - bs || (a.alias ? 1 : 0) - (b.alias ? 1 : 0) || a.label.length - b.label.length;
      }).slice(0, 80)
      .map((t) => ({ label: t.label, detail: t.alias ? '별칭 → ' + t.path.split('/').pop().replace(/\.md$/, '') : t.path.includes('/') ? t.path.slice(0, t.path.lastIndexOf('/')) : '', apply: t.insert + close, type: t.file ? 'file' : 'note' }));
    return { from, options: opts, filter: false };
  };

  const extensions = [
        highlightSpecialChars(), history(), drawSelection(), dropCursor(), indentOnInput(), bracketMatching(),
        closeBrackets(), highlightActiveLine(), highlightSelectionMatches(),
        markdown({ base: markdownLanguage }), syntaxHighlighting(hl), linkPlugin, lpComp.of(lpOn ? lpExt : []),
        autocompletion({ override: [wikiComplete], activateOnTyping: true, icons: false }),
        wrapComp.of(EditorView.lineWrapping),
        themeComp.of(fontTheme(curFont)),
        foldGutter({ openText: '▾', closedText: '▸' }),
        keymap.of([
          { key: 'Mod-s', run: () => { onSave(); return true; } },
          // Obsidian: Alt+Enter follow link, Ctrl+Enter / Ctrl+Alt+Enter open it in a new tab
          { key: 'Alt-Enter', run: (v) => { const l = linkAt(v.state, v.state.selection.main.head); if (l) onOpenLink(l, false); return !!l; } },
          { key: 'Mod-Enter', run: (v) => { const l = linkAt(v.state, v.state.selection.main.head); if (l) onOpenLink(l, true); return !!l; } },
          { key: 'Mod-Alt-Enter', run: (v) => { const l = linkAt(v.state, v.state.selection.main.head); if (l) onOpenLink(l, true); return !!l; } },
          { key: 'Mod-b', run: wrapWith('**') }, { key: 'Mod-i', run: wrapWith('*') },
          { key: 'Mod-/', run: wrapWith('%%') }, { key: 'Mod-k', run: insertMdLink },
          { key: 'Mod-l', run: toggleCheckbox }, { key: 'Mod-d', run: deleteLine },
          { key: 'Mod-h', run: openSearchPanel },
          ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && !silent) onChange(u);
          // typing "[[" opens completion (closeBrackets makes it "[[]]")
          if (u.docChanged) {
            const pos = u.state.selection.main.head;
            if (u.state.sliceDoc(pos - 2, pos) === '[[') startCompletion(view);
          }
        }),
        EditorView.domEventHandlers({
          // pasted / dropped image files → saved to the vault, ![[link]] inserted
          paste: (e, v) => {
            const files = [...(e.clipboardData?.files || [])];
            if (!files.length || !onFiles) return false;
            e.preventDefault();
            onFiles(files).then((text) => { if (text) { const r = v.state.selection.main; v.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: EditorSelection.cursor(r.from + text.length) }); } });
            return true;
          },
          // drag a note from the file tree → [[link]]
          dragover: (e) => { if (e.dataTransfer?.types.includes('text/x-path') || e.dataTransfer?.types.includes('Files')) { e.preventDefault(); return true; } return false; },
          drop: (e, v) => {
            const files = [...(e.dataTransfer?.files || [])];
            if (files.length && onFiles) {
              e.preventDefault();
              const pos = v.posAtCoords({ x: e.clientX, y: e.clientY }) ?? v.state.selection.main.head;
              onFiles(files).then((text) => { if (text) v.dispatch({ changes: { from: pos, insert: text }, selection: EditorSelection.cursor(pos + text.length) }); });
              return true;
            }
            const p = e.dataTransfer?.getData('text/x-path'); if (!p || !linkFor) return false;
            e.preventDefault();
            const pos = v.posAtCoords({ x: e.clientX, y: e.clientY }) ?? v.state.selection.main.head;
            const text = linkFor(p);
            v.dispatch({ changes: { from: pos, insert: text }, selection: EditorSelection.cursor(pos + text.length) }); v.focus();
            return true;
          },
          mousedown: (e, v) => {
            if (!(e.ctrlKey || e.metaKey)) return false;
            const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos == null) return false;
            const l = linkAt(v.state, pos);
            if (!l) return false;
            e.preventDefault(); onOpenLink(l, e.shiftKey || e.button === 1);
            return true;
          },
        }),
        EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
  ];
  let view = null;
  view = new EditorView({ parent: host, state: EditorState.create({ doc: '', extensions }) });

  return {
    view,
    get value() { return view.state.doc.toString(); },
    set(text, { line = null, keepHistory = false } = {}) {
      silent = true;
      if (keepHistory) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
      else { view.setState(EditorState.create({ doc: text, extensions })); view.dispatch({ effects: [themeComp.reconfigure(fontTheme(curFont)), lpComp.reconfigure(lpOn ? lpExt : [])] }); } // fresh history per note
      silent = false;
      if (line != null) this.gotoLine(line);
    },
    get silent() { return silent; },
    gotoLine(line) {
      const l = view.state.doc.line(Math.min(Math.max(1, line + 1), view.state.doc.lines));
      view.dispatch({ selection: EditorSelection.cursor(l.from), effects: EditorView.scrollIntoView(l.from, { y: 'start', yMargin: 60 }) });
    },
    focus() { view.focus(); },
    setLivePreview(on) { lpOn = on; view.dispatch({ effects: lpComp.reconfigure(on ? lpExt : []) }); },
    get livePreview() { return lpOn; },
    openSearch() { openSearchPanel(view); },
    setFontSize(px) { curFont = px; view.dispatch({ effects: themeComp.reconfigure(fontTheme(px)) }); },
    topLine() {
      const top = view.lineBlockAtHeight(view.scrollDOM.scrollTop);
      return view.state.doc.lineAt(top.from).number - 1;
    },
    cursorLine() { return view.state.doc.lineAt(view.state.selection.main.head).number - 1; },
    insertAtCursor(text) { const r = view.state.selection.main; view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: EditorSelection.cursor(r.from + text.length) }); view.focus(); },
  };
}

