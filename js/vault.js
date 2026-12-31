// Vault index: file list, note contents, links, backlinks, tags, aliases, search.
import { yaml } from '../vendor/md.js';

export const HIDDEN = /(^|\/)(\.obsidian|\.trash|\.git|\.stfolder|node_modules)(\/|$)|(^|\/)\.[^/]*$/;
export const isNote = (p) => /\.md$/i.test(p);
export const baseName = (p) => p.split('/').pop();
export const stem = (p) => baseName(p).replace(/\.md$/i, '');
export const dirName = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };

const FENCE = /^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm;
const INLINE_CODE = /`[^`\n]+`/g;
const WIKI = /(!?)\[\[([^\]\n]+?)\]\]/g;
const TAG = /(^|[\s(])#([^\s#!@$%^&*()=+[\]{};:'",.<>/?\\|`~]+)/g;

/** split "---\nyaml\n---\nbody" */
export function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  if (!m) return { fm: null, fmText: '', body: text, bodyOffset: 0 };
  let fm = null;
  try { fm = yaml.load(m[1]); if (typeof fm !== 'object' || Array.isArray(fm)) fm = null; } catch { fm = null; }
  return { fm, fmText: m[1], body: text.slice(m[0].length), bodyOffset: m[0].length };
}

/** "Note#Heading|Alias" → { target, sub, alias } */
export function parseLinkText(raw) {
  let s = raw; let alias = null;
  const bar = s.indexOf('|');
  if (bar >= 0) { alias = s.slice(bar + 1).trim(); s = s.slice(0, bar).replace(/\\$/, ''); }
  let sub = null;
  const hash = s.indexOf('#');
  if (hash >= 0) { sub = s.slice(hash + 1).trim(); s = s.slice(0, hash); }
  return { target: s.replace(/\\$/, '').trim(), sub: sub && sub.replace(/\\$/, ''), alias };
}

export function parseNote(text) {
  const { fm, body } = splitFrontmatter(text);
  const clean = body.replace(FENCE, '').replace(INLINE_CODE, '');
  const links = []; let m;
  WIKI.lastIndex = 0;
  // links in frontmatter values count too (Obsidian does)
  const scan = (src, fromFm) => {
    WIKI.lastIndex = 0;
    while ((m = WIKI.exec(src))) { const l = parseLinkText(m[2]); if (l.target || l.sub) links.push({ ...l, embed: m[1] === '!', fm: fromFm }); }
  };
  scan(clean, false);
  if (fm) scan(JSON.stringify(fm), true);
  const tags = new Set();
  TAG.lastIndex = 0;
  while ((m = TAG.exec(clean))) if (!/^\d+$/.test(m[2])) tags.add(m[2]);
  const fmTags = fm && (fm.tags || fm.tag);
  for (const t of [].concat(fmTags || [])) if (t != null) tags.add(String(t).replace(/^#/, ''));
  const aliases = [].concat((fm && (fm.aliases || fm.alias)) || []).filter((a) => a != null).map(String);
  const headings = [];
  const lines = body.split('\n'); let inFence = false;
  for (const line of lines) {
    if (/^(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) headings.push({ level: h[1].length, text: h[2] });
  }
  return { fm, links, tags: [...tags], aliases, headings };
}

export class Vault {
  constructor(fs) {
    this.fs = fs;
    this.entries = new Map();   // path → { path, dir, mtime, size }
    this.notes = new Map();     // path → { text, mtime, parsed }
    this.byName = new Map();    // lowercase stem / file name → [paths]
    this.listeners = new Set();
    this.missing = new Set();   // notes whose text could not be read yet (no connection)
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const f of this.listeners) f(ev); }

  files() { return [...this.entries.values()].filter((e) => !e.dir); }
  noteList() { return [...this.notes.keys()]; }
  exists(p) { return this.entries.has(p); }

  async load(progress) {
    const list = (await this.fs.list()).filter((e) => !HIDDEN.test(e.path));
    this.entries = new Map(list.map((e) => [e.path, e]));
    const notes = list.filter((e) => !e.dir && isNote(e.path));
    let done = 0;
    const queue = [...notes];
    const worker = async () => {
      while (queue.length) {
        const e = queue.shift();
        try { this._setNote(e.path, await this.fs.read(e.path), e.mtime); } catch (err) { this.missing.add(e.path); console.warn('read fail', err); }
        if (++done % 25 === 0 && progress) progress(done, notes.length);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    this._rebuildNames();
  }

  _setNote(path, text, mtime) {
    this.notes.set(path, { text, mtime, parsed: parseNote(text) });
  }
  _rebuildNames() {
    this.byName.clear();
    const add = (k, p) => { k = k.toLowerCase(); if (!this.byName.has(k)) this.byName.set(k, []); this.byName.get(k).push(p); };
    for (const e of this.entries.values()) {
      if (e.dir) continue;
      add(baseName(e.path), e.path);
      if (isNote(e.path)) add(stem(e.path), e.path);
    }
  }

  /** check the disk for changes made elsewhere (Drive sync, Claude). Returns changed paths. */
  async refresh() {
    let list;
    try { if (this.fs.hasChanges && !(await this.fs.hasChanges())) return { changed: await this._readMissing(), added: [], removed: [] }; } catch { return null; }
    try { list = (await this.fs.list()).filter((e) => !HIDDEN.test(e.path)); } catch { return null; }
    const now = new Map(list.map((e) => [e.path, e]));
    const changed = [], added = [], removed = [];
    for (const [p, e] of now) {
      const old = this.entries.get(p);
      if (!old) added.push(p);
      else if (!e.dir && (old.mtime !== e.mtime || old.size !== e.size)) changed.push(p);
    }
    for (const p of this.entries.keys()) if (!now.has(p)) removed.push(p);
    if (!changed.length && !added.length && !removed.length) return { changed, added, removed };
    this.entries = now;
    for (const p of removed) this.notes.delete(p);
    for (const p of [...changed, ...added]) {
      const e = now.get(p);
      if (e.dir || !isNote(p)) continue;
      const known = this.notes.get(p);
      if (known && known.mtime === e.mtime) continue;
      try { this._setNote(p, await this.fs.read(p), e.mtime); } catch { this.missing.add(p); }
    }
    this._rebuildNames();
    this.emit({ type: 'refresh', changed, added, removed });
    return { changed, added, removed };
  }

  /** try again the notes that could not be read before */
  async _readMissing() {
    const got = [];
    for (const p of [...this.missing]) {
      const e = this.entries.get(p); if (!e) { this.missing.delete(p); continue; }
      try { this._setNote(p, await this.fs.read(p), e.mtime); this.missing.delete(p); got.push(p); } catch { break; }
    }
    return got;
  }

  /** Obsidian-style link resolution */
  resolve(target, from = '') {
    if (!target) return from || null;
    let t = target.replace(/\\/g, '/').replace(/^\.?\//, '');
    try { t = decodeURIComponent(t); } catch {}
    const tries = /\.md$/i.test(t) ? [t] : [t + '.md', t];
    // 1) exact vault path   2) relative to the current folder
    for (const c of tries) if (this.entries.has(c) && !this.entries.get(c).dir) return c;
    const here = dirName(from);
    if (here) for (const c of tries) { const p = here + '/' + c; if (this.entries.has(p)) return p; }
    // 3) by name, anywhere (path suffix if the link has folders)
    const name = baseName(t).toLowerCase();
    const cands = (this.byName.get(name) || []).filter((p) => !t.includes('/') || p.toLowerCase().endsWith(t.toLowerCase()) || p.toLowerCase().endsWith((t + '.md').toLowerCase()));
    if (!cands.length) return null;
    if (cands.length === 1) return cands[0];
    const same = cands.find((p) => dirName(p) === here);
    return same || cands.sort((a, b) => a.length - b.length)[0];
  }

  /** notes that link to `path` */
  backlinks(path) {
    const out = [];
    for (const [p, n] of this.notes) {
      if (p === path) continue;
      const hits = n.parsed.links.filter((l) => this.resolve(l.target, p) === path);
      if (hits.length) out.push({ path: p, count: hits.length, contexts: this.contexts(n.text, path, p) });
    }
    return out.sort((a, b) => stem(a.path).localeCompare(stem(b.path), 'ko'));
  }
  /** lines of `text` that hold a link to `target` */
  contexts(text, target, from) {
    const out = [];
    for (const line of text.split('\n')) {
      WIKI.lastIndex = 0; let m; let hit = false;
      while ((m = WIKI.exec(line))) if (this.resolve(parseLinkText(m[2]).target, from) === target) { hit = true; break; }
      if (hit) out.push(line.trim().slice(0, 240));
      if (out.length >= 3) break;
    }
    return out;
  }
  /** plain mentions of the note's name without a link */
  unlinked(path) {
    const name = stem(path); if (name.length < 2) return [];
    const out = []; const low = name.toLowerCase();
    for (const [p, n] of this.notes) {
      if (p === path) continue;
      if (n.parsed.links.some((l) => this.resolve(l.target, p) === path)) continue;
      const body = splitFrontmatter(n.text).body;
      const i = body.toLowerCase().indexOf(low);
      if (i >= 0) out.push({ path: p, contexts: [body.slice(Math.max(0, i - 60), i + name.length + 60).replace(/\n/g, ' ')] });
    }
    return out;
  }

  outgoing(path) {
    const n = this.notes.get(path); if (!n) return [];
    const seen = new Map();
    for (const l of n.parsed.links) {
      const key = l.target || stem(path);
      if (seen.has(key)) continue;
      seen.set(key, { target: key, resolved: this.resolve(l.target, path) });
    }
    return [...seen.values()];
  }

  tags() {
    const m = new Map();
    for (const [p, n] of this.notes) for (const t of n.parsed.tags) { if (!m.has(t)) m.set(t, []); m.get(t).push(p); }
    return [...m].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], 'ko'));
  }

  /** names for [[ completion and quick open: notes (with aliases) + other files */
  linkTargets() {
    const out = [];
    for (const e of this.entries.values()) {
      if (e.dir) continue;
      if (isNote(e.path)) {
        out.push({ path: e.path, label: stem(e.path), insert: stem(e.path) });
        for (const a of this.notes.get(e.path)?.parsed.aliases || []) out.push({ path: e.path, label: a, insert: stem(e.path) + '|' + a, alias: true });
      } else out.push({ path: e.path, label: baseName(e.path), insert: baseName(e.path), file: true });
    }
    return out;
  }

  /** full-text search. terms separated by spaces must all match; "quoted phrase" kept together; tag:x, path:x */
  search(q, limit = 200) {
    const terms = []; const re = /(\w+):("([^"]+)"|\S+)|"([^"]+)"|(\S+)/g; let m;
    while ((m = re.exec(q))) {
      if (m[1]) terms.push({ kind: m[1].toLowerCase(), v: (m[3] || m[2]).toLowerCase() });
      else terms.push({ kind: 'text', v: (m[4] || m[5]).toLowerCase() });
    }
    if (!terms.length) return [];
    const out = [];
    for (const [p, n] of this.notes) {
      const low = n.text.toLowerCase(); const pl = p.toLowerCase();
      let ok = true;
      for (const t of terms) {
        if (t.kind === 'tag') { if (!n.parsed.tags.some((x) => x.toLowerCase() === t.v.replace(/^#/, '') || x.toLowerCase().startsWith(t.v.replace(/^#/, '') + '/'))) { ok = false; break; } }
        else if (t.kind === 'path' || t.kind === 'file') { if (!pl.includes(t.v)) { ok = false; break; } }
        else if (!low.includes(t.v) && !pl.includes(t.v)) { ok = false; break; }
      }
      if (!ok) continue;
      const textTerms = terms.filter((t) => t.kind === 'text').map((t) => t.v);
      const snippets = [];
      if (textTerms.length) {
        const lines = n.text.split('\n');
        for (let i = 0; i < lines.length && snippets.length < 4; i++) {
          const ll = lines[i].toLowerCase();
          if (textTerms.some((t) => ll.includes(t))) snippets.push({ line: i, text: lines[i].trim().slice(0, 200) });
        }
      }
      const score = (textTerms.some((t) => stem(p).toLowerCase().includes(t)) ? 100 : 0) + snippets.length;
      out.push({ path: p, snippets, score });
    }
    return out.sort((a, b) => b.score - a.score || stem(a.path).localeCompare(stem(b.path), 'ko')).slice(0, limit);
  }

  // ---------------- writes ----------------
  async write(path, text) {
    const mtime = await this.fs.write(path, text, this.notes.get(path)?.mtime);
    const st = (!this.fs.queue && (await this.fs.stat(path))) || { mtime: mtime || Date.now(), size: text.length };
    return this._written(path, text, st);
  }
  /** phone: keep the edit on the phone now; it is uploaded in the background */
  async queue(path, text, base) { return this._written(path, text, { mtime: await this.fs.queue(path, text, base), size: text.length }); }
  _written(path, text, st) {
    const isNew = !this.entries.has(path);
    this.entries.set(path, { path, dir: false, mtime: st.mtime, size: st.size });
    for (let d = dirName(path); d; d = dirName(d)) if (!this.entries.has(d)) this.entries.set(d, { path: d, dir: true, mtime: 0, size: 0 });
    this._setNote(path, text, st.mtime);
    if (isNew) this._rebuildNames();
    return st.mtime;
  }
  async writeBytes(path, bytes) {
    const mtime = await this.fs.writeBytes(path, bytes);
    this.entries.set(path, { path, dir: false, mtime: mtime || Date.now(), size: bytes.length });
    for (let d = dirName(path); d; d = dirName(d)) if (!this.entries.has(d)) this.entries.set(d, { path: d, dir: true, mtime: 0, size: 0 });
    this._rebuildNames();
  }
  async mkdir(path) {
    await this.fs.mkdir(path);
    for (let d = path; d; d = dirName(d)) if (!this.entries.has(d)) this.entries.set(d, { path: d, dir: true, mtime: 0, size: 0 });
  }

  /** rename/move a note or folder and rewrite links that pointed to it */
  async rename(from, to, { updateLinks = true } = {}) {
    if (this.entries.has(to)) throw new Error('같은 이름이 이미 있어요');
    const isDir = this.entries.get(from)?.dir;
    // which notes resolve to which old path, captured before the move
    const moved = isDir ? [...this.entries.keys()].filter((p) => p.startsWith(from + '/')) : [from];
    const plan = [];
    if (updateLinks) {
      for (const [p, n] of this.notes) {
        const reps = [];
        WIKI.lastIndex = 0; let m;
        while ((m = WIKI.exec(n.text))) {
          const l = parseLinkText(m[2]);
          const r = this.resolve(l.target, p);
          if (r && moved.includes(r)) reps.push({ start: m.index, end: m.index + m[0].length, embed: m[1], l, oldPath: r, escPipe: m[2].includes('\\|') });
        }
        if (reps.length) plan.push({ path: p, reps });
      }
    }
    await this.fs.rename(from, to);
    const mapPath = (p) => (p === from ? to : to + p.slice(from.length));
    const newEntries = new Map();
    for (const [p, e] of this.entries) {
      if (p === from || p.startsWith(from + '/')) { const np = mapPath(p); newEntries.set(np, { ...e, path: np }); }
      else newEntries.set(p, e);
    }
    this.entries = newEntries;
    for (const p of moved) if (this.notes.has(p)) { const n = this.notes.get(p); this.notes.delete(p); this.notes.set(mapPath(p), n); }
    this._rebuildNames();
    let count = 0;
    for (const item of plan) {
      const path = moved.includes(item.path) ? mapPath(item.path) : item.path;
      let text = this.notes.get(path).text;
      for (const r of item.reps.sort((a, b) => b.start - a.start)) {
        const np = mapPath(r.oldPath);
        // keep the short form when the new name is unique, otherwise write the path
        const short = isNote(np) ? stem(np) : baseName(np);
        const target = (this.byName.get(short.toLowerCase()) || []).length > 1 ? np.replace(/\.md$/i, '') : short;
        const inner = target + (r.l.sub ? '#' + r.l.sub : '') + (r.l.alias != null ? (r.escPipe ? '\\|' : '|') + r.l.alias : '');
        text = text.slice(0, r.start) + r.embed + '[[' + inner + ']]' + text.slice(r.end);
        count++;
      }
      await this.write(path, text);
    }
    return { links: count, files: plan.length };
  }

  /** move to the vault's .trash folder (like Obsidian's "move to Obsidian trash") */
  async trash(path) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    await this.fs.mkdir('.trash');
    let dest = '.trash/' + baseName(path);
    if (await this.fs.stat(dest)) dest = '.trash/' + stamp + ' ' + baseName(path);
    await this.fs.rename(path, dest);
    for (const p of [...this.entries.keys()]) if (p === path || p.startsWith(path + '/')) { this.entries.delete(p); this.notes.delete(p); }
    this._rebuildNames();
  }
}
