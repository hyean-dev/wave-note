// Source editor (CodeMirror 6) with Obsidian touches: [[ completion, Ctrl+click links, link/tag colouring.
import {
  EditorView, keymap, drawSelection, highlightActiveLine, Decoration, ViewPlugin, MatchDecorator, dropCursor, highlightSpecialChars,
  EditorState, Compartment, EditorSelection,
  markdown, markdownLanguage,
  autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, startCompletion,
  defaultKeymap, history, historyKeymap, indentWithTab,
  searchKeymap, highlightSelectionMatches,
  syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching, tags,
} from '../vendor/cm.js';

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

export function createEditor(host, { onChange, onSave, onOpenLink, getTargets, getHeadings, fontSize }) {
  const wrapComp = new Compartment(); const themeComp = new Compartment();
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
        markdown({ base: markdownLanguage }), syntaxHighlighting(hl), linkPlugin,
        autocompletion({ override: [wikiComplete], activateOnTyping: true, icons: false }),
        wrapComp.of(EditorView.lineWrapping),
        themeComp.of(fontTheme(curFont)),
        keymap.of([
          { key: 'Mod-s', run: () => { onSave(); return true; } },
          { key: 'Mod-Enter', run: (v) => { const l = linkAt(v.state, v.state.selection.main.head); if (l) onOpenLink(l, false); return !!l; } },
          ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab,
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
      else { view.setState(EditorState.create({ doc: text, extensions })); view.dispatch({ effects: themeComp.reconfigure(fontTheme(curFont)) }); } // fresh history per note
      silent = false;
      if (line != null) this.gotoLine(line);
    },
    get silent() { return silent; },
    gotoLine(line) {
      const l = view.state.doc.line(Math.min(Math.max(1, line + 1), view.state.doc.lines));
      view.dispatch({ selection: EditorSelection.cursor(l.from), effects: EditorView.scrollIntoView(l.from, { y: 'start', yMargin: 60 }) });
    },
    focus() { view.focus(); },
    setFontSize(px) { curFont = px; view.dispatch({ effects: themeComp.reconfigure(fontTheme(px)) }); },
    topLine() {
      const top = view.lineBlockAtHeight(view.scrollDOM.scrollTop);
      return view.state.doc.lineAt(top.from).number - 1;
    },
    cursorLine() { return view.state.doc.lineAt(view.state.selection.main.head).number - 1; },
    insertAtCursor(text) { const r = view.state.selection.main; view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: EditorSelection.cursor(r.from + text.length) }); view.focus(); },
  };
}

