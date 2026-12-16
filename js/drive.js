// Phone app (Capacitor APK): the vault folder lives in Google Drive and is read/written through the Drive API.
// Sign-in goes through the native Google account picker (WaveAuth plugin); the page never sees a password.
const cap = window.Capacitor;
export const isNative = !!cap?.isNativePlatform?.();
const nat = (m, o) => cap.nativePromise('WaveAuth', m, o);
const API = 'https://www.googleapis.com/drive/v3/';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,modifiedTime,size';

let token = null, tokenAt = 0;
export async function signIn(interactive = true) {
  const r = await nat('authorize', { interactive });
  token = r.accessToken; tokenAt = Date.now();
  return token;
}
async function getToken() {
  if (token && Date.now() - tokenAt < 40 * 60 * 1000) return token;
  return signIn(true);
}
async function api(url, opts = {}, retry = true) {
  const t = await getToken();
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + t } });
  if (res.status === 401 && retry) { token = null; return api(url, opts, false); }
  if (!res.ok) {
    let msg = ''; try { msg = (await res.json()).error?.message || ''; } catch {}
    throw new Error(`드라이브 오류 ${res.status}${msg ? ': ' + msg : ''}`);
  }
  return res;
}
const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const ms = (iso) => (iso ? Date.parse(iso) : 0);

async function listChildren(id) {
  const out = []; let page = '';
  do {
    const u = `${API}files?q=${encodeURIComponent(`'${id}' in parents and trashed=false`)}&fields=nextPageToken,files(${FIELDS})&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${page ? '&pageToken=' + page : ''}`;
    const j = await (await api(u)).json();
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
  return (await (await api(u)).json()).files;
}

// ---------- note cache (IndexedDB) so the phone downloads only notes that changed ----------
const db = new Promise((res) => {
  const r = indexedDB.open('wavenote-drive', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('notes');
  r.onsuccess = () => res(r.result); r.onerror = () => res(null);
});
async function cacheGet(key) { const d = await db; if (!d) return null; return new Promise((res) => { const g = d.transaction('notes').objectStore('notes').get(key); g.onsuccess = () => res(g.result || null); g.onerror = () => res(null); }); }
async function cachePut(key, val) { const d = await db; if (!d) return; d.transaction('notes', 'readwrite').objectStore('notes').put(val, key); }

export class DriveFS {
  constructor(rootId, name) { this.rootId = rootId; this._name = name; this.kind = 'drive'; this.map = new Map(); this.pageToken = null; }
  get name() { return this._name; }
  get root() { return '구글 드라이브 › ' + this._name; }

  async list() {
    const map = new Map(); const out = [];
    const queue = [{ id: this.rootId, path: '' }];
    const handle = async ({ id, path }) => {
      const kids = await listChildren(id);
      for (const f of kids) {
        if (f.mimeType.startsWith('application/vnd.google-apps.') && f.mimeType !== FOLDER) continue; // Docs/Sheets/shortcuts
        const p = path ? path + '/' + f.name : f.name;
        const dir = f.mimeType === FOLDER;
        map.set(p, { id: f.id, dir, mtime: ms(f.modifiedTime), size: +f.size || 0 });
        out.push({ path: p, dir, mtime: dir ? 0 : ms(f.modifiedTime), size: +f.size || 0 });
        if (dir && !f.name.startsWith('.')) queue.push({ id: f.id, path: p });
      }
    };
    // up to 6 folders at a time; subfolders join the queue as they are found
    let running = 0;
    await new Promise((resolve, reject) => {
      const pump = () => {
        if (!queue.length && !running) return resolve();
        while (running < 6 && queue.length) {
          const job = queue.shift(); running++;
          handle(job).then(() => { running--; pump(); }, (e) => { running--; if (!job.path) reject(e); else pump(); });
        }
      };
      pump();
    });
    this.map = map;
    if (!this.pageToken) this.pageToken = (await (await api(`${API}changes/startPageToken`)).json()).startPageToken;
    return out;
  }

  /** cheap check before a full re-list */
  async hasChanges() {
    if (!this.pageToken) return true;
    let changed = false; let page = this.pageToken;
    while (page) {
      const j = await (await api(`${API}changes?pageToken=${page}&fields=nextPageToken,newStartPageToken,changes(fileId)&pageSize=200`)).json();
      if (j.changes?.length) changed = true;
      if (j.newStartPageToken) { this.pageToken = j.newStartPageToken; break; }
      page = j.nextPageToken;
    }
    return changed;
  }

  info(path) { const e = this.map.get(path); if (!e) throw new Error('없는 파일: ' + path); return e; }

  async read(path) {
    const e = this.info(path);
    const key = e.id; const c = await cacheGet(key);
    if (c && c.mtime === e.mtime) return c.text;
    const text = await (await api(`${API}files/${e.id}?alt=media`)).text();
    cachePut(key, { mtime: e.mtime, text });
    return text;
  }
  async readBytes(path) { return new Uint8Array(await (await api(`${API}files/${this.info(path).id}?alt=media`)).arrayBuffer()); }

  async folderId(path, create = true) {
    if (!path) return this.rootId;
    const e = this.map.get(path);
    if (e?.dir) return e.id;
    if (!create) return null;
    const i = path.lastIndexOf('/');
    const parent = await this.folderId(i < 0 ? '' : path.slice(0, i), true);
    const name = path.slice(i + 1);
    const f = await (await api(`${API}files?fields=${FIELDS}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }) })).json();
    this.map.set(path, { id: f.id, dir: true, mtime: 0, size: 0 });
    return f.id;
  }

  async write(path, text) {
    const e = this.map.get(path); let f;
    if (e && !e.dir) {
      f = await (await api(`${UPLOAD}files/${e.id}?uploadType=media&fields=${FIELDS}`, { method: 'PATCH', headers: { 'Content-Type': 'text/markdown; charset=UTF-8' }, body: text })).json();
    } else {
      const i = path.lastIndexOf('/');
      const parent = await this.folderId(i < 0 ? '' : path.slice(0, i));
      const boundary = 'wave' + Math.random().toString(36).slice(2);
      const meta = JSON.stringify({ name: path.slice(i + 1), parents: [parent], mimeType: 'text/markdown' });
      const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: text/markdown; charset=UTF-8\r\n\r\n${text}\r\n--${boundary}--`;
      f = await (await api(`${UPLOAD}files?uploadType=multipart&fields=${FIELDS}`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body })).json();
    }
    const mtime = ms(f.modifiedTime);
    this.map.set(path, { id: f.id, dir: false, mtime, size: +f.size || text.length });
    cachePut(f.id, { mtime, text });
    return mtime;
  }
  async mkdir(path) { await this.folderId(path, true); }
  async writeBytes(path, bytes) {
    const i = path.lastIndexOf('/');
    const parent = await this.folderId(i < 0 ? '' : path.slice(0, i));
    const boundary = 'wave' + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name: path.slice(i + 1), parents: [parent] });
    const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, bytes, `\r\n--${boundary}--`]);
    const f = await (await api(`${UPLOAD}files?uploadType=multipart&fields=${FIELDS}`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body })).json();
    const mtime = ms(f.modifiedTime); this.map.set(path, { id: f.id, dir: false, mtime, size: +f.size || bytes.length }); return mtime;
  }
  async stat(path) {
    const e = this.map.get(path); if (!e) return null;
    try {
      const f = await (await api(`${API}files/${e.id}?fields=${FIELDS},trashed`)).json();
      if (f.trashed) return null;
      e.mtime = ms(f.modifiedTime); e.size = +f.size || 0;
      return { mtime: e.mtime, size: e.size };
    } catch { return null; }
  }
  async rename(from, to) {
    const e = this.info(from);
    if (this.map.has(to)) throw new Error('같은 이름이 이미 있어요');
    const fi = from.lastIndexOf('/'), ti = to.lastIndexOf('/');
    const oldParent = await this.folderId(fi < 0 ? '' : from.slice(0, fi), false);
    const newParent = await this.folderId(ti < 0 ? '' : to.slice(0, ti), true);
    let u = `${API}files/${e.id}?fields=${FIELDS}`;
    if (oldParent !== newParent) u += `&addParents=${newParent}&removeParents=${oldParent}`;
    await api(u, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: to.slice(ti + 1) }) });
    for (const [p, v] of [...this.map]) if (p === from || p.startsWith(from + '/')) { this.map.delete(p); this.map.set(to + p.slice(from.length), v); }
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
