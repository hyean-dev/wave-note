// Storage backends. Every backend speaks vault-relative paths with "/" separators.
//   list()            → [{ path, dir, mtime, size }]
//   read(path)        → text          readBytes(path) → Uint8Array
//   write(path, text) → mtime         mkdir(path)     rename(from, to)
//   stat(path)        → { mtime, size } | null
//   openExternal(path)  (system default app)

const T = window.__TAURI__;
export const isTauri = !!(T && T.core);
const invoke = isTauri ? T.core.invoke : null;

const joinAbs = (root, rel) => {
  const sep = root.includes('\\') ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  return rel ? base + sep + rel.split('/').join(sep) : base;
};

// ---------------- Windows app (Tauri) ----------------
export class TauriFS {
  constructor(root) { this.root = root; this.kind = 'tauri'; }
  get name() { return this.root.split(/[\\/]/).filter(Boolean).pop() || this.root; }
  abs(rel) { return joinAbs(this.root, rel); }
  async list() { return invoke('list_vault', { root: this.root }); }
  async read(rel) { return invoke('read_text', { path: this.abs(rel) }); }
  async readBytes(rel) { return new Uint8Array(await invoke('read_bytes', { path: this.abs(rel) })); }
  async write(rel, text) { return invoke('write_text', { path: this.abs(rel), text }); }
  async writeBytes(rel, bytes) {
    try { return await invoke('write_bytes', bytes, { headers: { path: encodeURIComponent(this.abs(rel)) } }); }
    catch (e) { if (/not found|unknown|write_bytes/i.test(String(e))) throw new Error('이미지 저장은 Wave Note 앱을 새로 설치해야 쓸 수 있어요'); throw e; }
  }
  async reveal(rel) { return invoke('reveal_path', { path: this.abs(rel) }); }
  async mkdir(rel) { return invoke('make_dir', { path: this.abs(rel) }); }
  async rename(from, to) { return invoke('rename_path', { from: this.abs(from), to: this.abs(to) }); }
  async stat(rel) { return invoke('stat_path', { path: this.abs(rel) }); }
  async openExternal(rel) { return invoke('open_path', { path: this.abs(rel) }); }
  static async pick() { return invoke('pick_folder'); }
}

// ---------------- Browser (Chrome on PC): File System Access API ----------------
const idb = (op) => new Promise((res, rej) => {
  const r = indexedDB.open('wavenote', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => { const tx = r.result.transaction('kv', 'readwrite'); const q = op(tx.objectStore('kv')); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); };
  r.onerror = () => rej(r.error);
});
export const hasFSA = typeof window.showDirectoryPicker === 'function';

export class BrowserFS {
  constructor(handle) { this.h = handle; this.kind = 'browser'; }
  get name() { return this.h.name; }
  static async saved() { try { return await idb((s) => s.get('vault')); } catch { return null; } }
  static async pick() { const h = await window.showDirectoryPicker({ mode: 'readwrite' }); await idb((s) => s.put(h, 'vault')); return h; }
  async ensurePermission() {
    const opts = { mode: 'readwrite' };
    if ((await this.h.queryPermission(opts)) === 'granted') return true;
    return (await this.h.requestPermission(opts)) === 'granted';
  }
  async dirOf(rel, create = false) {
    let d = this.h;
    for (const part of rel.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create });
    return d;
  }
  async fileOf(rel, create = false) {
    const parts = rel.split('/'); const name = parts.pop();
    return (await this.dirOf(parts.join('/'), create)).getFileHandle(name, { create });
  }
  async list() {
    const out = [];
    const walk = async (d, prefix) => {
      for await (const [name, h] of d.entries()) {
        const p = prefix ? prefix + '/' + name : name;
        if (h.kind === 'directory') { out.push({ path: p, dir: true, mtime: 0, size: 0 }); if (name !== '.git' && name !== 'node_modules') await walk(h, p); }
        else { const f = await h.getFile(); out.push({ path: p, dir: false, mtime: f.lastModified, size: f.size }); }
      }
    };
    await walk(this.h, '');
    return out;
  }
  async read(rel) { return (await (await this.fileOf(rel)).getFile()).text(); }
  async readBytes(rel) { return new Uint8Array(await (await (await this.fileOf(rel)).getFile()).arrayBuffer()); }
  async write(rel, text) {
    const fh = await this.fileOf(rel, true); const w = await fh.createWritable(); await w.write(text); await w.close();
    return (await fh.getFile()).lastModified;
  }
  async mkdir(rel) { await this.dirOf(rel, true); }
  async writeBytes(rel, bytes) { const fh = await this.fileOf(rel, true); const w = await fh.createWritable(); await w.write(bytes); await w.close(); return (await fh.getFile()).lastModified; }
  async stat(rel) { try { const f = await (await this.fileOf(rel)).getFile(); return { mtime: f.lastModified, size: f.size }; } catch { return null; } }
  async rename(from, to) {
    // copy then delete (folders recursively)
    const list = (await this.list()).filter((e) => e.path === from || e.path.startsWith(from + '/'));
    const src = list.find((e) => e.path === from);
    if (!src) throw new Error('없는 파일이에요');
    if (await this.stat(to) || (src.dir && await this.dirOf(to).then(() => true, () => false))) throw new Error('같은 이름이 이미 있어요');
    if (src.dir) {
      await this.mkdir(to);
      for (const e of list) {
        const dest = to + e.path.slice(from.length);
        if (e.dir) await this.mkdir(dest);
        else { const fh = await this.fileOf(dest, true); const w = await fh.createWritable(); await w.write(await this.readBytes(e.path)); await w.close(); }
      }
    } else {
      const fh = await this.fileOf(to, true); const w = await fh.createWritable(); await w.write(await this.readBytes(from)); await w.close();
    }
    const parts = from.split('/'); const name = parts.pop();
    await (await this.dirOf(parts.join('/'))).removeEntry(name, { recursive: true });
  }
  async openExternal(rel) {
    const blob = new Blob([await this.readBytes(rel)]);
    window.open(URL.createObjectURL(blob), '_blank');
  }
}

// ---------------- Demo / tests: in-memory vault ----------------
export class MemFS {
  constructor(files, name = '데모 볼트') {
    this.kind = 'mem'; this._name = name; this.files = new Map(); this.dirs = new Set();
    let t = Date.now() - 100000;
    for (const [p, text] of Object.entries(files)) this._put(p, text, t++);
  }
  get name() { return this._name; }
  _put(p, text, mtime = Date.now()) {
    this.files.set(p, { text, mtime });
    const parts = p.split('/'); parts.pop();
    for (let i = 1; i <= parts.length; i++) this.dirs.add(parts.slice(0, i).join('/'));
  }
  async list() {
    return [...[...this.dirs].map((p) => ({ path: p, dir: true, mtime: 0, size: 0 })),
      ...[...this.files].map(([p, f]) => ({ path: p, dir: false, mtime: f.mtime, size: f.text.length }))];
  }
  async read(p) { const f = this.files.get(p); if (!f) throw new Error('없는 파일: ' + p); return f.text; }
  async readBytes(p) { if (this.bin?.has(p)) return this.bin.get(p); return new TextEncoder().encode(await this.read(p)); }
  async write(p, text) { const m = Math.max(Date.now(), (this.files.get(p)?.mtime || 0) + 1); this._put(p, text, m); return m; }
  async writeBytes(p, bytes) { this.bin = this.bin || new Map(); this.bin.set(p, bytes); return this.write(p, '[binary]'); }
  async mkdir(p) { const parts = p.split('/'); for (let i = 1; i <= parts.length; i++) this.dirs.add(parts.slice(0, i).join('/')); }
  async stat(p) { const f = this.files.get(p); return f ? { mtime: f.mtime, size: f.text.length } : null; }
  async rename(from, to) {
    if (this.files.has(to) || this.dirs.has(to)) throw new Error('같은 이름이 이미 있어요');
    if (this.files.has(from)) { const f = this.files.get(from); this.files.delete(from); this._put(to, f.text, f.mtime); return; }
    for (const [p, f] of [...this.files]) if (p.startsWith(from + '/')) { this.files.delete(p); this._put(to + p.slice(from.length), f.text, f.mtime); }
    for (const d of [...this.dirs]) if (d === from || d.startsWith(from + '/')) { this.dirs.delete(d); this.dirs.add(to + d.slice(from.length)); }
  }
  async openExternal(p) { console.log('open external', p); }
}

// ---------------- settings: in the app's own folder for the Windows app, localStorage elsewhere ----------------
export async function loadSettings() {
  if (isTauri) { try { return JSON.parse(await invoke('get_settings')) || {}; } catch { return {}; } }
  try { return JSON.parse(localStorage.getItem('wavenote.settings')) || {}; } catch { return {}; }
}
let saveTimer = null;
export function saveSettings(s) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const json = JSON.stringify(s);
    if (isTauri) invoke('set_settings', { json }).catch(() => {});
    else localStorage.setItem('wavenote.settings', json);
  }, 300);
}
