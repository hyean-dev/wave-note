// Phone app (Capacitor APK): the vault folder lives in Google Drive and is read/written through the Drive API.
// Sign-in goes through the native Google account picker (WaveAuth plugin); the page never sees a password.
//
// Everything read is kept on the phone (IndexedDB), so notes open without a connection. Edits are written to a
// local queue first and uploaded from there; if the note changed on Drive in the meantime, the Drive version stays
// in place and the phone's version is saved next to it as a conflict copy. Nothing is overwritten silently.
const cap = window.Capacitor;
export const isNative = !!cap?.isNativePlatform?.();
const nat = (m, o) => cap.nativePromise('WaveAuth', m, o);
const API = 'https://www.googleapis.com/drive/v3/';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,modifiedTime,size';
const BOOKMARKS = '.obsidian/bookmarks.json';
const FILE_CACHE_MAX = 200e6, FILE_CACHE_ONE = 40e6;

/** an error that goes away by itself (no connection, Drive busy, sign-in needed): queued edits stay queued */
const later = (msg, extra = {}) => Object.assign(new Error(msg), { offline: true, ...extra });
const NO_NET = '인터넷에 연결되어 있지 않아요';

let token = null, tokenAt = 0, signing = null;
export async function signIn(interactive = true) {
  const r = await nat('authorize', { interactive });
  token = r.accessToken; tokenAt = Date.now();
  return token;
}
async function getToken() {
  if (token && Date.now() - tokenAt < 40 * 60 * 1000) return token;
  if (!signing) {
    signing = signIn(false).catch((e) => { throw later(e?.code === 'NEEDS_UI' ? '구글 로그인이 필요해요' : e?.message || NO_NET, { needLogin: e?.code === 'NEEDS_UI' }); })
      .finally(() => { signing = null; });
  }
  return signing;
}
const pause = (t) => new Promise((r) => setTimeout(r, t));
/** one Drive request. as: 'json' | 'text' | 'bytes' */
async function api(url, { as = 'json', timeout = 30000, ...opts } = {}, attempt = 0) {
  if (navigator.onLine === false) throw later(NO_NET);
  const t = await getToken();
  let res, data;
  try {
    res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout), headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + t } });
    data = !res.ok ? await res.json().catch(() => null) : as === 'text' ? await res.text() : as === 'bytes' ? new Uint8Array(await res.arrayBuffer()) : await res.json();
  } catch { throw later(NO_NET); }
  if (res.ok) return data;
  if (res.status === 401) {
    if (token === t) token = null;
    if (attempt === 0) return api(url, { as, timeout, ...opts }, 1);
    throw later('구글 로그인이 필요해요', { needLogin: true });
  }
  const err = data?.error; const reason = err?.errors?.[0]?.reason || '';
  if (res.status === 429 || res.status >= 500 || /rateLimit/i.test(reason)) {
    // only reads are repeated: a repeated create could make the same file twice
    if ((!opts.method || opts.method === 'GET') && attempt < 4) { await pause(500 * 2 ** attempt + Math.random() * 400); return api(url, { as, timeout, ...opts }, attempt + 1); }
    throw later('구글 드라이브가 잠시 바빠요');
  }
  throw Object.assign(new Error(`드라이브 오류 ${res.status}${err?.message ? ': ' + err.message : ''}`), { status: res.status });
}
const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const ms = (iso) => (iso ? Date.parse(iso) : 0);
const parentOf = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
const nameOf = (p) => p.slice(p.lastIndexOf('/') + 1);

async function listChildren(id) {
  const out = []; let page = '';
  do {
    const u = `${API}files?q=${encodeURIComponent(`'${id}' in parents and trashed=false`)}&fields=nextPageToken,files(${FIELDS})&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${page ? '&pageToken=' + encodeURIComponent(page) : ''}`;
    const j = await api(u);
    out.push(...j.files); page = j.nextPageToken || '';
  } while (page);
  return out;
}

/** folders for the vault picker */
export async function folderChildren(id = 'root') {
  return (await listChildren(id)).filter((f) => f.mimeType === FOLDER).sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
}
export async function findFolders(name) {
  const u = `${API}files?q=${encodeURIComponent(`name='${q(name)}' and mimeType='${FOLDER}' and trashed=false`)}&fields=files(id,name,parents)&pageSize=20`;
  return (await api(u)).files;
}

// ---------- on-phone store ----------
// notes: file id → { mtime, text }   files: file id → { mtime, bytes }   meta: vault index, file cache index   pending: edits to upload
const db = new Promise((res) => {
  const r = indexedDB.open('wavenote-phone', 1);
  r.onupgradeneeded = () => { for (const s of ['notes', 'files', 'meta', 'pending']) r.result.createObjectStore(s); };
  r.onsuccess = () => res(r.result); r.onerror = () => res(null);
});
async function get(store, key) { const d = await db; if (!d) return null; return new Promise((res) => { const g = d.transaction(store).objectStore(store).get(key); g.onsuccess = () => res(g.result ?? null); g.onerror = () => res(null); }); }
async function change(store, op) {
  const d = await db; if (!d) throw new Error('휴대폰 저장 공간을 쓸 수 없어요');
  return new Promise((res, rej) => { const tx = d.transaction(store, 'readwrite'); op(tx.objectStore(store)); tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error || new Error('휴대폰에 저장하지 못했어요')); });
}
const put = (store, key, val) => change(store, (s) => s.put(val, key));
const del = (store, key) => change(store, (s) => s.delete(key));

let fileIndex = null;
async function cacheFile(id, mtime, bytes) {
  if (bytes.length > FILE_CACHE_ONE) return;
  fileIndex = fileIndex || (await get('meta', 'files')) || [];
  fileIndex = fileIndex.filter((f) => f.id !== id); fileIndex.push({ id, size: bytes.length });
  let total = fileIndex.reduce((a, f) => a + f.size, 0);
  while (total > FILE_CACHE_MAX) { const old = fileIndex.shift(); total -= old.size; await del('files', old.id); }
  await put('files', id, { mtime, bytes }); await put('meta', 'files', fileIndex);
}

export class DriveFS {
  constructor(rootId, name) {
    this.rootId = rootId; this._name = name; this.kind = 'drive';
    this.map = new Map();       // path → { id, dir, mtime, size } as last seen on Drive
    this.pending = new Map();   // path → { path, id, base, text, mtime, sent } edits not on Drive yet
    this.uploaded = new Map();  // "path|local mtime" → Drive mtime, once uploaded
    this.pageToken = null; this.nextToken = null; this.stale = false; this.started = false;
    this.offline = false; this.needLogin = false;
    this.onState = null; this.onConflict = null;
  }
  get name() { return this._name; }
  get root() { return '구글 드라이브 › ' + this._name; }

  note(err) { this.offline = !!err; this.needLogin = !!err?.needLogin; this.changed(); }
  changed() { this.onState?.({ offline: this.offline, needLogin: this.needLogin, pending: this.pending.size }); }

  // ---------- listing ----------
  /** the first call answers from the phone when it can, so the app opens at once and without a connection */
  async list() {
    if (!this.started) {
      this.started = true;
      const d = await db;
      if (d) await new Promise((res) => {
        const c = d.transaction('pending').objectStore('pending').openCursor();
        c.onsuccess = () => { const k = c.result; if (!k) return res(); if (k.value.root === this.rootId) this.pending.set(k.value.path, k.value); k.continue(); };
        c.onerror = () => res();
      });
      const saved = await get('meta', 'index:' + this.rootId);
      if (saved) { this.map = new Map(saved.entries); this.pageToken = saved.pageToken; this.changed(); return this.view(); }
    }
    return this.listRemote();
  }
  /** Drive's files with the queued edits on top */
  view() {
    const out = [];
    for (const [path, e] of this.map) if (!this.pending.has(path)) out.push({ path, dir: e.dir, mtime: e.dir ? 0 : e.mtime, size: e.size });
    for (const r of this.pending.values()) out.push({ path: r.path, dir: false, mtime: r.mtime, size: r.text.length });
    return out;
  }
  saveIndex() { return put('meta', 'index:' + this.rootId, { entries: [...this.map], pageToken: this.pageToken }).catch(() => {}); }

  async listRemote() {
    this.stale = true; // until the whole listing has arrived
    const next = this.nextToken || (await api(`${API}changes/startPageToken`)).startPageToken;
    const map = new Map();
    const queue = [{ id: this.rootId, path: '' }];
    const handle = async ({ id, path }) => {
      for (const f of await listChildren(id)) {
        if (f.mimeType.startsWith('application/vnd.google-apps.') && f.mimeType !== FOLDER) continue; // Docs/Sheets/shortcuts
        const p = path ? path + '/' + f.name : f.name;
        const dir = f.mimeType === FOLDER;
        map.set(p, { id: f.id, dir, mtime: ms(f.modifiedTime), size: +f.size || 0 });
        // hidden folders are skipped, except the one level of .obsidian that holds the bookmarks
        if (dir && (!f.name.startsWith('.') || p === '.obsidian') && !path.startsWith('.obsidian')) queue.push({ id: f.id, path: p });
      }
    };
    // up to 6 folders at a time; one failed folder fails the listing (a partial list would look like deleted notes)
    let running = 0;
    await new Promise((resolve, reject) => {
      let failed = false;
      const pump = () => {
        if (failed) return;
        if (!queue.length && !running) return resolve();
        while (running < 6 && queue.length) {
          running++;
          handle(queue.shift()).then(() => { running--; pump(); }, (e) => { failed = true; reject(e); });
        }
      };
      pump();
    });
    this.map = map; this.pageToken = next; this.nextToken = null; this.stale = false;
    await this.saveIndex();
    return this.view();
  }

  /** uploads queued edits, then a cheap check whether a full re-list is needed */
  async hasChanges() {
    try {
      await this.flush();
      if (!this.pageToken) { this.note(null); return true; }
      let page = this.nextToken || this.pageToken; let changed = this.stale;
      const byId = new Map([...this.map].map(([p, e]) => [e.id, p]));
      while (page) {
        const j = await api(`${API}changes?pageToken=${encodeURIComponent(page)}&fields=nextPageToken,newStartPageToken,changes(fileId,removed,file(name,parents,trashed,modifiedTime))&pageSize=500&includeRemoved=true`);
        if (!changed) changed = (j.changes || []).some((c) => this.matters(c, byId));
        if (j.newStartPageToken) { this.nextToken = j.newStartPageToken; break; }
        page = j.nextPageToken;
      }
      if (!changed) { if (this.pageToken !== this.nextToken) { this.pageToken = this.nextToken; this.saveIndex(); } this.nextToken = null; }
      else this.stale = true;
      this.note(null);
      return changed;
    } catch (e) { this.note(e.offline ? e : null); throw e; }
  }
  /** Drive reports changes anywhere in the account; only ones in this vault that are not already known count */
  matters(c, byId) {
    const path = byId.get(c.fileId); const f = c.file; const gone = c.removed || f?.trashed;
    if (path == null) return !gone && (f?.parents || []).some((p) => p === this.rootId || (byId.has(p) && !byId.get(p).startsWith('.')));
    if (gone) return true;
    if (path.startsWith('.obsidian/') && path !== BOOKMARKS) return false;
    const e = this.map.get(path); const up = parentOf(path);
    const home = up ? this.map.get(up)?.id : this.rootId;
    return f.name !== nameOf(path) || !(f.parents || []).includes(home) || (!e.dir && ms(f.modifiedTime) !== e.mtime);
  }

  // ---------- reading ----------
  info(path) { const e = this.map.get(path); if (!e) throw new Error('없는 파일: ' + path); return e; }
  async read(path) {
    const r = this.pending.get(path); if (r) return r.text;
    const e = this.info(path); const { id, mtime } = e;
    const c = await get('notes', id);
    if (c && c.mtime === mtime) return c.text;
    const text = await api(`${API}files/${id}?alt=media`, { as: 'text' });
    put('notes', id, { mtime, text }).catch(() => {});
    return text;
  }
  async readBytes(path) {
    const { id, mtime } = this.info(path);
    const c = await get('files', id);
    if (c && c.mtime === mtime) return c.bytes;
    const bytes = await api(`${API}files/${id}?alt=media`, { as: 'bytes', timeout: 180000 });
    cacheFile(id, mtime, bytes).catch(() => {});
    return bytes;
  }
  /** strict: fail without a connection instead of answering from what the phone knows */
  async stat(path, { strict = false } = {}) {
    const r = this.pending.get(path); if (r && !strict) return { mtime: r.mtime, size: r.text.length };
    const e = this.map.get(path); if (!e) return null;
    try {
      const f = await this.meta(e.id);
      if (!f) return null;
      e.mtime = ms(f.modifiedTime); e.size = +f.size || 0;
    } catch (err) { if (strict || !err.offline) throw err; }
    return { mtime: e.mtime, size: e.size };
  }
  async meta(id) {
    try { const f = await api(`${API}files/${id}?fields=${FIELDS},trashed`); return f.trashed ? null : f; }
    catch (e) { if (e.status === 404) return null; throw e; }
  }

  // ---------- writing ----------
  async folderId(path, create = true) {
    if (!path) return this.rootId;
    const e = this.map.get(path);
    if (e?.dir) return e.id;
    if (!create) return null;
    const parent = await this.folderId(parentOf(path), true);
    const f = await api(`${API}files?fields=${FIELDS}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nameOf(path), mimeType: FOLDER, parents: [parent] }) });
    this.map.set(path, { id: f.id, dir: true, mtime: 0, size: 0 });
    return f.id;
  }

  /**
   * keep an edit on the phone, to be uploaded by flush(). `base` is the mtime of the text the edit started from;
   * flush() compares it with Drive to notice changes made elsewhere.
   */
  async queue(path, text, base) {
    const prev = this.pending.get(path); const e = this.map.get(path);
    const from = base != null ? this.uploaded.get(path + '|' + base) ?? base : e?.mtime || 0;
    const rec = {
      root: this.rootId, path, text, id: prev ? prev.id : e && !e.dir ? e.id : null, base: prev ? prev.base : from,
      mtime: Math.max(Date.now(), (prev?.mtime || e?.mtime || 0) + 1), sent: prev?.sent || [],
    };
    this.pending.set(path, rec);
    await this.keep(rec); this.changed();
    return rec.mtime;
  }
  key(path) { return this.rootId + '|' + path; }
  keep(rec) { return put('pending', this.key(rec.path), rec); }
  async write(path, text, base) {
    const local = await this.queue(path, text, base);
    try { await this.flush(); } catch (e) { if (!e.offline) throw e; this.note(e); }
    return this.uploaded.get(path + '|' + local) ?? local;
  }

  /** upload queued edits, one at a time. Stops with an "offline" error when there is no connection; edits stay queued. */
  flush() {
    if (!this.flushing) this.flushing = this.flushAll().finally(() => { this.flushing = null; this.changed(); });
    else this.again = true;
    return this.flushing;
  }
  async flushAll() {
    let failed = null;
    do {
      this.again = false;
      for (const rec of [...this.pending.values()]) {
        if (this.pending.get(rec.path) !== rec) { this.again = true; continue; }
        try { await this.push(rec); } catch (e) { if (e.offline) throw e; failed = e; }
      }
    } while (this.again);
    if (failed) throw failed;
  }
  async push(rec) {
    let f = null;
    if (rec.id) { f = await this.meta(rec.id); if (!f) { rec.id = null; rec.base = 0; } }
    const parent = rec.id ? null : await this.folderId(parentOf(rec.path));
    if (!rec.id) { // new note: the same name may have appeared on Drive meanwhile
      const u = `${API}files?q=${encodeURIComponent(`name='${q(nameOf(rec.path))}' and '${parent}' in parents and trashed=false`)}&fields=files(${FIELDS})&pageSize=1`;
      f = (await api(u)).files[0] || null;
    }
    if (f && ms(f.modifiedTime) !== rec.base) {
      const there = await api(`${API}files/${f.id}?alt=media`, { as: 'text' });
      if (there === rec.text) return this.done(rec, f, there);
      if (!rec.sent.includes(there)) return this.conflict(rec, f, there); // `sent`: an earlier upload of ours whose answer got lost
    }
    rec.sent = [...rec.sent.slice(-4), rec.text];
    await this.keep(rec);
    const g = f
      ? await api(`${UPLOAD}files/${f.id}?uploadType=media&fields=${FIELDS}`, { method: 'PATCH', timeout: 60000, headers: { 'Content-Type': 'text/markdown; charset=UTF-8' }, body: rec.text })
      : await this.create(rec.path, parent, rec.text);
    await this.done(rec, g, rec.text);
  }
  create(path, parent, content, type = 'text/markdown; charset=UTF-8') {
    const boundary = 'wave' + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name: nameOf(path), parents: [parent], ...(typeof content === 'string' ? { mimeType: 'text/markdown' } : {}) });
    const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n`, content, `\r\n--${boundary}--`]);
    return api(`${UPLOAD}files?uploadType=multipart&fields=${FIELDS}`, { method: 'POST', timeout: 180000, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body });
  }
  /** Drive now holds `text` for this note */
  async done(rec, f, text) {
    const mtime = ms(f.modifiedTime);
    this.map.set(rec.path, { id: f.id, dir: false, mtime, size: +f.size || 0 });
    await put('notes', f.id, { mtime, text });
    this.uploaded.set(rec.path + '|' + rec.mtime, mtime);
    const now = this.pending.get(rec.path);
    if (now === rec) { this.pending.delete(rec.path); await del('pending', this.key(rec.path)); }
    else if (now) { now.id = f.id; now.base = mtime; now.sent = rec.sent; await this.keep(now); }
    await this.saveIndex();
  }
  async conflict(rec, f, there) {
    let copy = null;
    if (!rec.path.startsWith('.')) {
      const d = new Date(); const p = (n) => String(n).padStart(2, '0');
      copy = rec.path.replace(/(\.[^./]*)?$/, (ext) => ` (충돌 사본 ${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())})${ext}`);
      await this.create(copy, await this.folderId(parentOf(copy)), rec.text);
    }
    const mtime = ms(f.modifiedTime);
    this.map.set(rec.path, { id: f.id, dir: false, mtime, size: +f.size || 0 });
    await put('notes', f.id, { mtime, text: there });
    if (this.pending.get(rec.path) === rec) { this.pending.delete(rec.path); await del('pending', this.key(rec.path)); }
    this.stale = true;
    if (copy) this.onConflict?.(rec.path, copy);
  }

  async mkdir(path) { await this.folderId(path, true); await this.saveIndex(); }
  async writeBytes(path, bytes) {
    const f = await this.create(path, await this.folderId(parentOf(path)), bytes, 'application/octet-stream');
    const mtime = ms(f.modifiedTime); this.map.set(path, { id: f.id, dir: false, mtime, size: +f.size || bytes.length });
    cacheFile(f.id, mtime, bytes).catch(() => {}); await this.saveIndex();
    return mtime;
  }
  async rename(from, to) {
    if (this.map.has(to) || this.pending.has(to)) throw new Error('같은 이름이 이미 있어요');
    const rec = this.pending.get(from);
    if (rec && !rec.id && !this.flushing) { // written on the phone, never uploaded: only the queue knows it
      const moved = { ...rec, path: to };
      this.pending.set(to, moved); await this.keep(moved);
      this.pending.delete(from); await del('pending', this.key(from));
      return;
    }
    if ([...this.pending.keys()].some((p) => p === from || p.startsWith(from + '/'))) await this.flush();
    const e = this.info(from);
    const oldParent = await this.folderId(parentOf(from), false);
    const newParent = await this.folderId(parentOf(to), true);
    let u = `${API}files/${e.id}?fields=${FIELDS}`;
    if (oldParent !== newParent) u += `&addParents=${newParent}&removeParents=${oldParent}`;
    const f = await api(u, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nameOf(to) }) });
    const c = !e.dir && (await get('notes', e.id));
    if (c && c.mtime === e.mtime) await put('notes', e.id, { ...c, mtime: ms(f.modifiedTime) });
    e.mtime = ms(f.modifiedTime);
    for (const [p, v] of [...this.map]) if (p === from || p.startsWith(from + '/')) { this.map.delete(p); this.map.set(to + p.slice(from.length), v); }
    await this.saveIndex();
  }
  async openExternal(path) {
    const bytes = await this.readBytes(path);
    let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const ext = path.split('.').pop().toLowerCase();
    const mime = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', hwp: 'application/x-hwp', hwpx: 'application/haansofthwpx' }[ext] || '*/*';
    await nat('openFile', { name: path.split('/').pop(), mime, data: btoa(s) });
  }
}

export const openUrlNative = (url) => nat('openUrl', { url });
export const authorizeAgain = () => signIn(true);
/** text another app shared to Wave Note, once */
export const takeShared = async () => { try { return await nat('takeShared', {}); } catch { return null; } };
export const setBars = (dark) => { if (isNative) cap.nativePromise('SystemBars', 'setStyle', { style: dark ? 'DARK' : 'LIGHT' }).catch(() => {}); };
