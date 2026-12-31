// Wave Note — a light Obsidian-style notes app over a plain folder of .md files.
import { TauriFS, BrowserFS, MemFS, isTauri, hasFSA, loadSettings, saveSettings } from './fs.js';
import { Vault, isNote, stem, baseName, dirName, splitFrontmatter } from './vault.js';
import { renderNote, renderSection, esc } from './render.js';
import { createEditor } from './editor.js';
import { isNative, DriveFS, signIn, folderChildren, findFolders, openUrlNative, authorizeAgain, takeShared, setBars } from './drive.js';
import { renderPdf, highlightCode, renderMath, renderMermaid, snapshot, snapshots, renameSnapshots, diffLines, formatDate, fillTemplate } from './extras.js';
import { GraphView, graphData } from './graph.js';
import { yaml } from '../vendor/md.js';

export const APP_VERSION = '0.4.0';
const REMOTE = 'https://hyean-dev.github.io/wave-note/';
const APK = 'https://github.com/hyean-dev/wave-note/releases/download/apk-latest/WaveNote.apk';
// phone & tablet app (add ?mobile to try its layout in a browser)
const mobile = isNative || new URLSearchParams(location.search).has('mobile');
/** narrow: folded phone, panels slide over · medium: unfolded phone, file list beside the note · wide: tablet, PC */
const screenKind = () => mobile ? (innerWidth < 600 ? 'narrow' : innerWidth < 1100 ? 'medium' : 'wide') : innerWidth <= 800 ? 'narrow' : 'wide';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
};
const debounce = (fn, ms) => { let t; const f = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; f.flush = () => { clearTimeout(t); return fn(); }; f.cancel = () => clearTimeout(t); return f; };
const IMG = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;
const PDF = /\.pdf$/i;
const inAppPdf = (p) => PDF.test(p) && S.pdfOpen !== 'external';
const isViewer = (p) => IMG.test(p) || inAppPdf(p);
const label = (p) => (isNote(p) ? stem(p) : baseName(p));

let S = {};            // settings (persisted)
let fs = null, vault = null, editor = null;
const tabs = [];       // { path, mode, back: [], fwd: [], scroll: 0 }
let active = -1;
const cur = { path: null, text: '', mtime: 0, dirty: false, conflict: false };
const blobCache = new Map();
const blockCache = new Map();

// ---------------- toast / modal ----------------
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
function modal({ title, body, buttons = [{ label: '확인', value: true, primary: true }], input, wide }) {
  return new Promise((resolve) => {
    const ov = $('#overlay'); ov.innerHTML = ''; ov.classList.remove('hidden');
    let inp = null;
    const close = (v) => { ov.classList.add('hidden'); ov.innerHTML = ''; document.removeEventListener('keydown', onKey, true); resolve(v); };
    const box = el('div', { class: 'modal' + (wide ? ' wide' : '') },
      title ? el('h3', { text: title }) : null,
      body ? (typeof body === 'string' ? el('div', { class: 'modal-body', html: body }) : body) : null,
      input ? (inp = el('input', { class: 'modal-input', value: input.value || '', placeholder: input.placeholder || '' })) : null,
      el('div', { class: 'modal-btns' }, buttons.map((b) => el('button', { class: (b.primary ? 'primary' : '') + (b.danger ? ' danger' : ''), onclick: () => close(inp && b.value === true ? inp.value : b.value) }, b.label))));
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(null); }
      if (e.key === 'Enter' && !e.isComposing && (inp || buttons.length === 1)) { e.preventDefault(); e.stopPropagation(); close(inp ? inp.value : buttons.find((b) => b.primary)?.value ?? true); }
    };
    document.addEventListener('keydown', onKey, true);
    ov.onclick = (e) => { if (e.target === ov) close(null); };
    ov.append(box);
    if (inp) { inp.focus(); const dot = inp.value.lastIndexOf('.'); inp.setSelectionRange(0, input.selectStem && dot > 0 ? dot : inp.value.length); }
  });
}
const ask = (title, value, placeholder) => modal({ title, input: { value, placeholder, selectStem: false }, buttons: [{ label: '취소', value: null }, { label: '확인', value: true, primary: true }] });
const confirmBox = (title, body, okLabel = '확인', danger = false) => modal({ title, body, buttons: [{ label: '취소', value: false }, { label: okLabel, value: true, primary: !danger, danger }] });

// ---------------- boot ----------------
async function boot() {
  S = await loadSettings();
  S.expanded = S.expanded || [];
  S.recent = S.recent || [];
  document.body.classList.toggle('mobile', mobile);
  applyTheme(); applyLayout();
  bindUI(); if (mobile) setupMobile();
  editor = createEditor($('#editor-host'), {
    fontSize: S.fontSize || 16,
    onChange: () => { if (!cur.path) return; cur.dirty = true; renderTabs(); setStatus('편집 중…'); saveSoon(); },
    onSave: () => saveNow(),
    onOpenLink: (l, newTab) => typeof l === 'string' ? openLinkText(l, newTab) : openUrlOrRel(l.url, newTab),
    getTargets: () => vault ? vault.linkTargets() : [],
    lp: {
      enabled: S.livePreview !== false,
      resolveLink: (t) => vault ? vault.resolve(t, cur.path) : null,
      openLink: (raw, nt) => openLinkText(raw, nt),
      openUrl: (u, nt) => openUrlOrRel(u, nt),
      imageUrl: async (t) => { const p = vault?.exists(t) ? t : vault?.resolve(t, cur.path); return p ? blobUrl(p) : null; },
      renderBlock: (mdText) => {
        const key = cur.path + '\n' + mdText; if (blockCache.has(key)) return blockCache.get(key);
        const d = document.createElement('div'); renderNote(d, mdText, env()); const html = d.innerHTML;
        if (blockCache.size > 300) blockCache.delete(blockCache.keys().next().value);
        blockCache.set(key, html); return html;
      },
    },
    onFiles: (files) => saveAttachments(files),
    blockTargets: (note) => blockTargets(note),
    linkFor: (p) => isNote(p) ? '[[' + stem(p) + ']]' : (IMG.test(p) ? '![[' + baseName(p) + ']]' : '[[' + baseName(p) + ']]'),
    getHeadings: (note) => { const p = note ? vault.resolve(note, cur.path) : cur.path; return p && vault.notes.get(p)?.parsed.headings; },
  });
  const params = new URLSearchParams(location.search);
  if (params.has('demo')) { const { DEMO } = await import('./demo.js'); return openVault(new MemFS(DEMO)); }
  if (isTauri) {
    if (S.vaultPath) return openVault(new TauriFS(S.vaultPath));
    return showWelcome();
  }
  if (isNative) {
    if (S.driveRoot) return openVault(new DriveFS(S.driveRoot.id, S.driveRoot.name));
    return showWelcome();
  }
  if (hasFSA) {
    const h = await BrowserFS.saved();
    if (h) return showWelcome(h);
  }
  showWelcome();
}

function showWelcome(savedHandle) {
  $('#tree').innerHTML = ''; $('#reader').classList.add('hidden'); $('#editor-host').classList.add('hidden'); $('#doc-title-row').classList.add('hidden');
  const e = $('#empty'); e.classList.remove('hidden');
  e.innerHTML = '';
  const box = el('div', { class: 'empty-box' },
    el('h2', { text: 'Wave Note' }),
    el('p', { class: 'muted', text: isNative ? '구글 계정으로 로그인하고 드라이브에서 볼트 폴더(Deep Ocean)를 고르면 바로 열려요.' : '노트가 들어 있는 폴더(볼트)를 고르면 바로 열려요. 구글 드라이브 미러링 폴더면 Deep Ocean 폴더를 고르세요.' }));
  if (isTauri) box.append(el('button', { class: 'primary', onclick: pickVault }, '볼트 폴더 고르기'));
  else if (isNative) {
    if (S.driveRoot) box.append(el('button', { class: 'primary', onclick: async () => { try { await authorizeAgain(); openVault(new DriveFS(S.driveRoot.id, S.driveRoot.name)); } catch (err) { toast(err.message || '로그인하지 못했어요', 5000); } } }, `「${S.driveRoot.name}」 다시 열기`), ' ');
    box.append(el('button', { class: S.driveRoot ? '' : 'primary', onclick: pickVault }, '구글 드라이브에서 볼트 고르기'));
  }
  else if (hasFSA) {
    if (savedHandle) box.append(el('button', { class: 'primary', onclick: async () => { const b = new BrowserFS(savedHandle); if (await b.ensurePermission()) openVault(b); } }, `「${savedHandle.name}」 다시 열기`), ' ');
    box.append(el('button', { class: savedHandle ? '' : 'primary', onclick: pickVault }, '폴더 고르기'));
  } else box.append(el('p', { class: 'muted', text: '이 브라우저는 폴더 열기를 지원하지 않아요. PC는 Wave Note 앱이나 크롬을 써주세요.' }));
  box.append(el('p', { class: 'muted small', text: `버전 ${APP_VERSION}` }));
  e.append(box);
}

async function pickVault() {
  try {
    if (isNative) {
      const f = await pickDriveFolder();
      if (!f) return;
      S.driveRoot = { id: f.id, name: f.name }; S.tabs = []; S.active = 0; S.expanded = []; saveSettings(S);
      return openVault(new DriveFS(f.id, f.name));
    }
    if (isTauri) {
      const p = await TauriFS.pick();
      if (!p) return;
      S.vaultPath = p; S.tabs = []; S.active = 0; S.expanded = []; saveSettings(S);
      return openVault(new TauriFS(p));
    }
    const h = await BrowserFS.pick();
    const b = new BrowserFS(h);
    if (await b.ensurePermission()) { S.tabs = []; S.expanded = []; saveSettings(S); openVault(b); }
  } catch (err) { if (err?.name !== 'AbortError') toast('폴더를 열지 못했어요: ' + (err.message || err)); }
}

async function pickDriveFolder() {
  await signIn(true);
  return new Promise((resolve) => {
    const ov = $('#overlay'); ov.innerHTML = ''; ov.classList.remove('hidden');
    const stack = [{ id: 'root', name: '내 드라이브' }];
    const box = el('div', { class: 'modal wide drive-picker' }); ov.append(box);
    const close = (v) => { ov.classList.add('hidden'); ov.innerHTML = ''; resolve(v); };
    ov.onclick = (e) => { if (e.target === ov) close(null); };
    let suggest = [];
    findFolders('Deep Ocean').then((f) => { suggest = f; draw(); }).catch(() => {});
    async function draw() {
      const here = stack[stack.length - 1];
      box.innerHTML = '';
      box.append(el('h3', { text: '볼트 폴더 고르기' }));
      if (suggest.length) box.append(el('div', { class: 'muted small', text: '찾은 볼트' }), ...suggest.map((f) => el('div', { class: 'pick-row suggest', onclick: () => close(f) }, '★ ' + f.name)));
      box.append(el('div', { class: 'crumbs' }, stack.map((c, i) => el('a', { onclick: () => { stack.length = i + 1; draw(); } }, c.name)).flatMap((a, i) => (i ? [' › ', a] : [a]))));
      const list = el('div', { class: 'pick-list' }, el('div', { class: 'muted small pad', text: '불러오는 중…' }));
      box.append(list, el('div', { class: 'modal-btns' }, el('button', { onclick: () => close(null) }, '취소'), here.id !== 'root' ? el('button', { class: 'primary', onclick: () => close(here) }, `「${here.name}」을 볼트로`) : null));
      try {
        const kids = await folderChildren(here.id);
        list.innerHTML = '';
        if (!kids.length) list.append(el('div', { class: 'muted small pad', text: '하위 폴더가 없어요' }));
        for (const k of kids) list.append(el('div', { class: 'pick-row', onclick: () => { stack.push({ id: k.id, name: k.name }); draw(); } }, '📁 ' + k.name));
      } catch (err) { list.innerHTML = ''; list.append(el('div', { class: 'pad', text: '불러오지 못했어요: ' + err.message })); }
    }
    draw();
  });
}

async function openVault(f) {
  fs = f; vault = new Vault(fs);
  if (fs.kind === 'drive') {
    fs.onState = showNet;
    fs.onConflict = (path, copy) => { toast(`「${stem(path)}」가 다른 곳에서도 바뀌어서, 휴대폰에서 고친 내용은 「${stem(copy)}」로 따로 저장했어요`, 8000); setTimeout(poll, 0); };
  }
  $('#empty').classList.add('hidden');
  setStatus('노트 불러오는 중…');
  try {
    await vault.load((n, total) => setStatus(`노트 불러오는 중… ${n}/${total}`));
  } catch (err) {
    setStatus(''); toast('볼트를 읽지 못했어요: ' + (err.message || err), 6000);
    return showWelcome();
  }
  $('#vault-name').textContent = '볼트: ' + fs.name;
  setStatus(`노트 ${vault.notes.size}개`);
  renderTree(); renderTags();
  // restore tabs
  tabs.length = 0; active = -1;
  for (const p of S.tabs || []) if (vault.exists(p)) tabs.push({ path: p, mode: S.mode || 'read', back: [], fwd: [], scroll: 0 });
  if (tabs.length && !mobile) { active = Math.max(0, Math.min(S.active || 0, tabs.length - 1)); await showTab(active); }
  else showEmpty(); // the phone starts on the home screen with the pinned notes
  startPolling();
  loadBookmarks().then(() => { if (fs.kind === 'drive') poll(); });
  receiveShared();
  if (S.splitPath && vault.exists(S.splitPath)) openSplit(S.splitPath, { noHistory: true });
}

// ---------------- polling for changes made elsewhere (Drive sync, Claude) ----------------
let pollTimer = null, polling = false;
function startPolling() {
  const first = !pollTimer;
  clearInterval(pollTimer);
  pollTimer = setInterval(poll, fs?.kind === 'drive' ? 12000 : 3000);
  if (!first) return;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return poll();
    // the phone may stop the app at any moment once it is in the background
    if (cur.dirty) saveNow().then(() => fs.flush?.()).catch(() => {}); else fs.flush?.().catch(() => {});
  });
  window.addEventListener('focus', poll);
  window.addEventListener('online', poll);
}
async function poll() {
  if (!vault || polling || document.hidden) return;
  polling = true;
  try {
    const r = await vault.refresh();
    if (r && fs.kind === 'drive' && (S.pinOps?.length || fs.map.get(BM)?.mtime !== bmSeen)) await loadBookmarks();
    if (!r || (!r.changed.length && !r.added.length && !r.removed.length)) return;
    renderTree(); renderTags();
    if (!cur.path) showEmpty();
    if (cur.path && r.removed.includes(cur.path)) { showBanner('이 노트가 다른 곳에서 삭제되거나 옮겨졌어요.', [{ label: '닫기', fn: () => closeTab(active) }]); return; }
    if (cur.path && r.changed.includes(cur.path)) {
      const n = vault.notes.get(cur.path);
      if (n && n.text !== cur.text) {
        if (!cur.dirty) { cur.text = n.text; cur.mtime = n.mtime; if (cur.failed) { cur.failed = false; setMode('read'); } refreshView(true); toast('다른 곳에서 바뀐 내용을 불러왔어요'); }
        else conflict(n);
      } else if (n) cur.mtime = n.mtime;
    }
    renderSide();
    if (split.path && (r.changed.includes(split.path) || r.removed.includes(split.path))) { if (vault.exists(split.path)) openSplit(split.path, { noHistory: true }); else closeSplit(); }
    if (graph) { const d = graphData(vault, { orphans: S.graphOrphans !== false, unresolved: !!S.graphUnresolved }); graph.setData(d.nodes, d.links, true); }
  } finally { polling = false; }
}

function conflict(n) {
  cur.conflict = true;
  showBanner('이 노트가 다른 곳(다른 PC·Claude)에서도 바뀌었어요. 어느 쪽을 남길까요?', [
    { label: '저쪽 내용 불러오기 (내 변경 버림)', fn: () => { cur.text = n.text; cur.mtime = n.mtime; cur.dirty = false; cur.conflict = false; hideBanner(); refreshView(true); renderTabs(); } },
    { label: '내 내용으로 덮어쓰기', fn: async () => { cur.conflict = false; cur.mtime = n.mtime; hideBanner(); await saveNow(true); } },
    { label: '내 내용은 사본으로 저장', fn: async () => {
      const copy = uniquePath(dirName(cur.path), stem(cur.path) + ' (충돌 사본)');
      await vault.write(copy, editor.value);
      cur.text = n.text; cur.mtime = n.mtime; cur.dirty = false; cur.conflict = false; hideBanner(); refreshView(true); renderTree(); renderTabs();
      toast('사본: ' + stem(copy));
    } },
  ]);
}
function showBanner(text, actions = []) {
  const b = $('#banner'); b.innerHTML = ''; b.classList.remove('hidden');
  b.append(el('span', { text }), ...actions.map((a) => el('button', { onclick: a.fn }, a.label)));
}
function hideBanner() { $('#banner').classList.add('hidden'); }

// ---------------- saving ----------------
const saveSoon = debounce(() => saveNow(), 700);
const uploadSoon = debounce(() => { if (!document.hidden) poll(); }, 3000);
let saving = Promise.resolve();
/** saves run one after another: a second one starting halfway would mistake the first for a change made elsewhere */
function saveNow(force = false) { return (saving = saving.catch(() => {}).then(() => saveOne(force))); }
async function saveOne(force) {
  saveSoon.cancel();
  if (!cur.path || !cur.dirty || !isNote(cur.path) || cur.failed) return true;
  if (cur.conflict && !force) return false;
  const text = editor.value;
  try {
    if (fs.queue) { // Drive: kept on the phone at once, uploaded in the background (which also checks for conflicts)
      const path = cur.path;
      snapshot(path, vault.notes.get(path)?.text ?? cur.text).catch(() => {});
      const m = await vault.queue(path, text, cur.mtime);
      if (cur.path === path) { cur.mtime = m; cur.text = text; if (editor.value === text) cur.dirty = false; }
      renderTabs(); setStatus('저장됨'); renderSideSoon(); uploadSoon();
      return true;
    }
    if (!force) {
      const st = await fs.stat(cur.path);
      if (st && cur.mtime && st.mtime !== cur.mtime) {
        const disk = await fs.read(cur.path);
        if (disk !== cur.text && disk !== text) { await vault.refresh(); conflict(vault.notes.get(cur.path) || { text: disk, mtime: st.mtime }); return false; }
      }
    }
    const path = cur.path;
    snapshot(path, vault.notes.get(path)?.text ?? cur.text).catch(() => {});
    cur.mtime = await vault.write(path, text);
    if (cur.path === path) { cur.text = text; if (editor.value === text) cur.dirty = false; }
    renderTabs(); setStatus('저장됨 ' + new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    renderSideSoon();
    return true;
  } catch (err) {
    setStatus('저장 실패'); toast('저장하지 못했어요: ' + (err.message || err), 5000);
    return false;
  }
}
window.addEventListener('beforeunload', () => { if (cur.dirty) saveNow(); });

// ---------------- tabs & navigation ----------------
function persistTabs() { S.tabs = tabs.map((t) => t.path); S.active = active; saveSettings(S); }
function showEmpty() {
  cur.path = null; cur.text = ''; cur.dirty = false; cur.failed = false;
  document.body.classList.remove('editing');
  $('#reader').classList.add('hidden'); $('#editor-host').classList.add('hidden'); $('#doc-title-row').classList.add('hidden');
  hideBanner(); closeFind();
  const e = $('#empty'); const sc = e.scrollTop; e.classList.remove('hidden');
  e.innerHTML = ''; e.classList.toggle('home', mobile);
  if (mobile) e.append(homeBox());
  else {
    const rec = (S.recent || []).filter((p) => vault?.exists(p)).slice(0, 10); const pins = pinned();
    const list = (title, ps) => ps.length ? el('div', { class: 'recent' }, el('div', { class: 'muted small', text: title }), ps.map((p) => el('a', { class: 'internal-link', onclick: () => openPath(p) }, label(p)))) : null;
    e.append(el('div', { class: 'empty-box' }, el('h2', { text: 'Wave Note' }),
      el('p', { class: 'muted', text: 'Ctrl+O 빠른 열기 · Ctrl+N 새 노트 · Ctrl+Shift+F 검색' }),
      list('고정한 노트', pins), list('최근 노트', rec)));
  }
  e.scrollTop = sc;
  renderTabs(); renderSide(); highlightTree();
}
/** pinned = Obsidian bookmarks, so the PC and the phone show the same ones */
function pinned() {
  const out = [];
  const walk = (items) => { for (const i of items) { if (i.type === 'group') walk(i.items || []); else if (i.type === 'file' && vault?.exists(i.path) && !out.includes(i.path)) out.push(i.path); } };
  walk(bookmarks.items); return out;
}
function homeBox() {
  const ago = (t) => {
    const m = Math.floor((Date.now() - t) / 60000);
    return m < 1 ? '방금' : m < 60 ? m + '분 전' : m < 1440 ? Math.floor(m / 60) + '시간 전' : m < 10080 ? Math.floor(m / 1440) + '일 전' : new Date(t).toLocaleDateString('ko-KR');
  };
  const excerpt = (p) => {
    const t = vault.notes.get(p)?.text; if (!t) return '';
    return splitFrontmatter(t).body.split('\n').filter((l) => l.trim() && !/^\s*(#{1,6}\s|```|~~~|\||---|\$\$|!\[)/.test(l)).slice(0, 3).join(' ')
      .replace(/\[\[([^\]|]*\|)?([^\]]+)\]\]/g, '$2').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*>\s?(\[![^\]]*\][+-]?)?/, '').replace(/[*=`>]{1,3}|(^|\s)- (\[.\] )?/g, ' ').trim().slice(0, 120);
  };
  const row = (p, pin) => {
    const c = el('div', { class: 'home-card' + (pin ? ' pin' : ''), role: 'button', 'data-path': p, onclick: () => openPath(p) },
      el('div', { class: 'home-name', text: label(p) }), pin ? el('div', { class: 'home-text', text: excerpt(p) }) : null,
      el('div', { class: 'home-sub muted small' }, el('span', { text: dirName(p) || '볼트 맨 위' }), el('span', { text: ago(vault.entries.get(p)?.mtime || 0) })));
    c.addEventListener('contextmenu', (e) => { e.preventDefault(); contextMenu(e.clientX, e.clientY, [{ label: '열기', fn: () => openPath(p) }, { label: bmHas(p) ? '고정 풀기' : '첫 화면에 고정', fn: () => toggleBookmark(p) }]); });
    return c;
  };
  const sec = (title, ps, pin, none) => ps.length || none ? el('section', {}, el('h3', { text: title }), ps.length ? el('div', { class: 'home-grid' }, ps.map((p) => row(p, pin))) : el('p', { class: 'muted home-none', text: none })) : null;
  const pins = pinned();
  const recent = (S.recent || []).filter((p) => vault.exists(p) && !pins.includes(p)).slice(0, 8);
  const fresh = [...vault.entries.values()].filter((e) => !e.dir && isNote(e.path) && !pins.includes(e.path) && !recent.includes(e.path)).sort((a, b) => b.mtime - a.mtime).slice(0, 8).map((e) => e.path);
  return el('div', { class: 'home-box' },
    el('button', { class: 'home-search', onclick: () => showSearch('') }, '🔍  노트 검색'),
    sec('고정한 노트', pins, true, '노트를 열고 위쪽 ☆를 누르면 여기에 고정돼요.'),
    sec('최근 본 노트', recent), sec('최근 바뀐 노트', fresh));
}
async function goHome() {
  await leaveCurrent(); active = -1; toggleGraph(false);
  if (screenKind() === 'narrow') closeDrawers();
  showEmpty(); persistTabs();
}

async function showTab(i) {
  active = i; const t = tabs[i];
  await loadInto(t.path, { mode: t.mode, scroll: t.scroll });
  renderTabs(); persistTabs();
}

async function leaveCurrent() {
  if (cur.dirty) await saveNow();
  if (active >= 0 && tabs[active]) tabs[active].scroll = currentScroll();
}

/** open a vault path. opts: newTab, line, sub, mode, noHistory */
async function openPath(path, opts = {}) {
  if (!path) return;
  if (opts.split) return openSplit(path, opts);
  if (!isNote(path) && !isViewer(path)) { try { await fs.openExternal(path); } catch (err) { toast('열지 못했어요: ' + (err.message || err)); } return; }
  if (cur.path === path && !opts.newTab && active >= 0) { if (opts.line != null || opts.sub) jumpTo(opts); return; }
  await leaveCurrent();
  if (opts.newTab || active < 0) {
    const existing = opts.newTab ? -1 : tabs.findIndex((t) => t.path === path);
    if (existing >= 0) active = existing;
    else {
      if (mobile && tabs.length >= 8) { tabs.splice(active === 0 ? 1 : 0, 1); if (active > 0) active--; }
      tabs.splice(active + 1, 0, { path, mode: opts.mode || S.mode || 'read', back: [], fwd: [], scroll: 0 }); active = active + 1;
    }
  } else {
    const t = tabs[active];
    if (!opts.noHistory && t.path !== path) { t.back.push({ path: t.path, scroll: t.scroll }); t.fwd = []; }
    t.path = path; t.scroll = 0; if (opts.mode) t.mode = opts.mode;
  }
  await loadInto(path, { mode: tabs[active].mode, ...opts });
  if (opts.highlight && tabs[active].mode !== 'edit' && isNote(path)) { findInNote(); $('#find-input').value = opts.highlight; runFind(); if (opts.line != null) scrollViewToLine(opts.line); }
  S.recent = [path, ...(S.recent || []).filter((p) => p !== path)].slice(0, 30);
  renderTabs(); persistTabs();
}

async function loadInto(path, { mode = 'read', line = null, sub = null, scroll = 0, noFocus = false } = {}) {
  hideBanner(); cur.conflict = false; closeFind();
  $('#empty').classList.add('hidden'); $('#doc-title-row').classList.remove('hidden');
  cur.path = path; cur.dirty = false; cur.failed = false;
  if (isViewer(path)) {
    cur.text = ''; cur.mtime = 0;
    $('#editor-host').classList.add('hidden'); document.body.classList.remove('editing');
    placeTitle(false); $('#reader').classList.remove('hidden'); const v = $('#viewer'); v.innerHTML = '';
    if (IMG.test(path)) { const img = el('img', { class: 'image-view', alt: baseName(path) }); v.append(img); blobUrl(path).then((u) => { img.src = u; }); }
    else {
      const box = el('div', { class: 'pdf-full' }); v.append(box);
      const pg = /page=(\d+)/.exec(sub || ''); 
      fs.readBytes(path).then((b) => renderPdf(box, b, { page: pg ? +pg[1] : 1, externalLabel: '기본 앱(Wave PDF)으로 열기', onOpenExternal: () => fs.openExternal(path) })).catch((e) => { box.textContent = 'PDF를 열지 못했어요: ' + e.message; });
    }
    $('#doc-title').value = baseName(path);
    renderSide(); highlightTree(); return;
  }
  const n = vault.notes.get(path);
  if (n) { cur.text = n.text; cur.mtime = n.mtime; }
  else { try { cur.text = await fs.read(path); cur.mtime = (await fs.stat(path))?.mtime || 0; } catch (err) {
    // no text to show: stay read-only, so an empty page can never be saved over the real note
    cur.text = ''; cur.failed = true; mode = 'read'; vault.missing.add(path); toast('읽지 못했어요: ' + err.message, 5000);
  } }
  $('#doc-title').value = stem(path);
  setMode(mode, { line, sub, scroll, noFocus });
  renderSide(); highlightTree();
  closeDrawers();
}

function setMode(mode, { line = null, sub = null, scroll = null, noFocus = false } = {}) {
  if (findState) closeFind();
  if (active >= 0) tabs[active].mode = mode;
  if (!mobile) { S.mode = mode; saveSettings(S); }
  $('#btn-mode').textContent = mode === 'edit' ? '👁' : '✎';
  $('#btn-mode').title = mode === 'edit' ? '읽기 보기로 (Ctrl+E)' : '편집하기 (Ctrl+E)';
  document.body.classList.toggle('editing', mode === 'edit');
  if (mode === 'edit') {
    placeTitle(true); $('#reader').classList.add('hidden'); $('#editor-host').classList.remove('hidden');
    if (editor.value !== cur.text || editor._path !== cur.path) { editor.set(cur.text); editor._path = cur.path; }
    if (line != null) editor.gotoLine(line);
    else if (sub) { const l = headingLine(cur.text, sub); if (l != null) editor.gotoLine(l); }
    else if (scroll != null) editor.view.scrollDOM.scrollTop = scroll;
    if (!noFocus) setTimeout(() => editor.focus(), 0);
  } else {
    $('#editor-host').classList.add('hidden'); placeTitle(false); const v = $('#reader'); v.classList.remove('hidden');
    renderView();
    if (line != null) scrollViewToLine(line);
    else if (sub) jumpTo({ sub });
    else v.scrollTop = scroll || 0;
  }
}
function toggleMode() {
  if (!cur.path || isViewer(cur.path)) return;
  if (cur.failed) return toast('아직 휴대폰에 없는 노트예요. 인터넷에 연결되면 열려요');
  const t = tabs[active]; const goingEdit = t.mode !== 'edit';
  if (goingEdit) { const line = topVisibleLine(); setMode('edit', { line }); }
  else { const line = editor.topLine(); if (cur.dirty) saveNow(); cur.text = editor.value; setMode('read', { line }); }
  renderTabs();
}
function refreshView(keepScroll) {
  if (!cur.path) return;
  if (tabs[active]?.mode === 'edit') {
    const sc = editor.view.scrollDOM.scrollTop; const head = editor.view.state.selection.main.head;
    editor.set(cur.text); editor._path = cur.path;
    try { editor.view.dispatch({ selection: { anchor: Math.min(head, cur.text.length) } }); } catch {}
    if (keepScroll) editor.view.scrollDOM.scrollTop = sc;
  } else { const sc = $('#reader').scrollTop; renderView(); if (keepScroll) $('#reader').scrollTop = sc; }
}
function currentScroll() { return tabs[active]?.mode === 'edit' ? editor.view.scrollDOM.scrollTop : $('#reader').scrollTop; }
function placeTitle(edit) {
  const row = $('#doc-title-row');
  if (edit) $('#edit-title-slot').append(row); else $('#reader').prepend(row);
}

function headingLine(text, sub) {
  const lines = text.split('\n'); const target = sub.replace(/^\^/, '').trim();
  for (let i = 0; i < lines.length; i++) {
    if (sub.startsWith('^') && lines[i].trim().endsWith('^' + target)) return i;
    const h = /^#{1,6}\s+(.+?)\s*$/.exec(lines[i]); if (h && h[1].trim() === target) return i;
  }
  return null;
}
function jumpTo({ line, sub }) {
  if (line == null && sub) line = headingLine(cur.text, sub);
  if (line == null) return;
  if (tabs[active]?.mode === 'edit') editor.gotoLine(line); else scrollViewToLine(line);
}
function scrollViewToLine(line) {
  const v = $('#reader'); let best = null;
  for (const n of $$('#viewer [data-line]')) { const l = +n.dataset.line; if (l <= line) best = n; else break; }
  if (best) { v.scrollTop = best.getBoundingClientRect().top - v.getBoundingClientRect().top + v.scrollTop - 16; best.classList.add('flash'); setTimeout(() => best.classList.remove('flash'), 1200); }
}
function topVisibleLine() {
  const v = $('#reader'); const top = v.getBoundingClientRect().top + 4;
  let line = 0; for (const n of $$('#viewer [data-line]')) { if (n.getBoundingClientRect().top <= top) line = +n.dataset.line; else break; }
  return v.scrollTop < 10 ? 0 : line;
}

async function goBack() {
  const t = tabs[active]; if (!t || !t.back.length) return;
  await leaveCurrent(); const prev = t.back.pop(); t.fwd.push({ path: t.path, scroll: t.scroll });
  t.path = prev.path; t.scroll = prev.scroll; await loadInto(t.path, { mode: t.mode, scroll: prev.scroll }); renderTabs(); persistTabs();
}
async function goFwd() {
  const t = tabs[active]; if (!t || !t.fwd.length) return;
  await leaveCurrent(); const nx = t.fwd.pop(); t.back.push({ path: t.path, scroll: t.scroll });
  t.path = nx.path; t.scroll = nx.scroll; await loadInto(t.path, { mode: t.mode, scroll: nx.scroll }); renderTabs(); persistTabs();
}
const closedTabs = [];
async function reopenTab() { const p = closedTabs.pop(); if (p && vault.exists(p)) openPath(p, { newTab: true }); }
async function closeTab(i) {
  if (i === active) await leaveCurrent();
  if (tabs[i]) closedTabs.push(tabs[i].path);
  tabs.splice(i, 1);
  if (!tabs.length) { active = -1; showEmpty(); persistTabs(); return; }
  if (active < 0) { renderTabs(); persistTabs(); return; }
  if (i < active || active >= tabs.length) active = Math.max(0, active - (i < active || active >= tabs.length ? 1 : 0));
  if (active >= tabs.length) active = tabs.length - 1;
  await showTab(active);
}
function renderTabs() {
  const box = $('#tabs'); box.innerHTML = '';
  tabs.forEach((t, i) => {
    const dirty = i === active && cur.dirty;
    const tab = el('div', { class: 'tab' + (i === active ? ' active' : ''), title: t.path, draggable: 'true',
      onclick: () => { if (i !== active) leaveCurrent().then(() => showTab(i)); },
      onauxclick: (e) => { if (e.button === 1) closeTab(i); } },
      el('span', { class: 'tab-name', text: label(t.path) }),
      el('span', { class: 'tab-x' + (dirty ? ' dirty' : ''), title: '닫기 (Ctrl+W)', onclick: (e) => { e.stopPropagation(); closeTab(i); } }, dirty ? '●' : '×'));
    tab.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-tab', String(i)); });
    tab.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-tab')) e.preventDefault(); });
    tab.addEventListener('drop', (e) => {
      const from = +e.dataTransfer.getData('text/x-tab'); if (Number.isNaN(from) || from === i) return;
      const act = tabs[active]; const [m] = tabs.splice(from, 1); tabs.splice(i, 0, m);
      active = tabs.indexOf(act); renderTabs(); persistTabs();
    });
    box.append(tab);
  });
  $('#btn-back').disabled = !tabs[active]?.back.length; $('#btn-fwd').disabled = !tabs[active]?.fwd.length;
  renderMobileBar();
  document.title = cur.path ? label(cur.path) + ' - Wave Note' : 'Wave Note';
}

// ---------------- reading view ----------------
const env = () => ({ path: cur.path, resolve: (t, from) => vault.resolve(t, from) });
function renderView() {
  const v = $('#viewer');
  if (cur.failed) { v.innerHTML = ''; v.append(el('p', { class: 'muted', text: '이 노트는 아직 휴대폰에 저장되지 않았어요. 인터넷에 연결되면 불러와요.' })); return; }
  renderNote(v, cur.text, env());
  hydrate(v, 0);
}
function hydrate(root, depth) {
  highlightCode(root).catch(() => {});
  renderMath(root).catch((e) => console.warn(e));
  renderMermaid(root, document.documentElement.dataset.theme === 'dark').catch((e) => console.warn(e));
  for (const box of $$('.pdf-embed', root)) {
    if (box.dataset.done) continue; box.dataset.done = '1';
    const p = box.dataset.pdf; const pg = /page=(\d+)/.exec(box.dataset.sub || '');
    fs.readBytes(p).then((b) => renderPdf(box, b, { page: pg ? +pg[1] : 1, maxHeight: '70vh', externalLabel: '크게 보기', onOpenExternal: () => openPath(p, { newTab: true }) })).catch((e) => { box.textContent = 'PDF를 열지 못했어요: ' + e.message; });
  }
  for (const img of $$('img.embed-img', root)) { const p = img.dataset.embed; if (p) blobUrl(p).then((u) => { img.src = u; }).catch(() => img.classList.add('broken')); else img.classList.add('broken'); }
  for (const box of $$('.transclude', root)) {
    const p = box.dataset.transclude; const n = vault.notes.get(p);
    box.innerHTML = '';
    const head = el('div', { class: 'transclude-head' }, el('a', { class: 'internal-link', 'data-href': p, 'data-sub': box.dataset.sub }, stem(p) + (box.dataset.sub ? ' › ' + box.dataset.sub : '')));
    const inner = el('div', { class: 'transclude-body' });
    box.append(head, inner);
    if (!n || depth >= 2 || p === cur.path) { inner.textContent = depth >= 2 ? '…' : ''; continue; }
    renderSection(inner, n.text, box.dataset.sub || null, { path: p, resolve: (t, from) => vault.resolve(t, from) });
    $$('[data-line]', inner).forEach((x) => x.removeAttribute('data-line'));
    hydrate(inner, depth + 1);
  }
}
async function blobUrl(p) {
  if (blobCache.has(p)) return blobCache.get(p);
  const bytes = await fs.readBytes(p);
  const type = /\.svg$/i.test(p) ? 'image/svg+xml' : /\.png$/i.test(p) ? 'image/png' : /\.gif$/i.test(p) ? 'image/gif' : /\.webp$/i.test(p) ? 'image/webp' : 'image/jpeg';
  const u = URL.createObjectURL(new Blob([bytes], { type }));
  blobCache.set(p, u); return u;
}

async function openLinkText(raw, newTab) {
  const bar = raw.indexOf('|'); const s = bar >= 0 ? raw.slice(0, bar) : raw;
  const hash = s.indexOf('#'); const target = (hash >= 0 ? s.slice(0, hash) : s).trim(); const sub = hash >= 0 ? s.slice(hash + 1).trim() : null;
  if (!target && sub) return jumpTo({ sub });
  const r = vault.resolve(target, cur.path);
  if (r) return openPath(r, { newTab, sub });
  return createFromLink(target, newTab);
}
async function openUrlOrRel(url, newTab) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return openExternalUrl(url);
  const r = vault.resolve(decodeURI(url).replace(/#.*$/, ''), cur.path);
  if (r) openPath(r, { newTab });
}
function openExternalUrl(url) {
  if (isNative) openUrlNative(url).catch((e) => toast('열지 못했어요: ' + e.message));
  else if (isTauri) window.__TAURI__.core.invoke('open_url', { url }).catch((e) => toast('열지 못했어요: ' + e));
  else window.open(url, '_blank', 'noopener');
}
async function createFromLink(target, newTab) {
  // folder in the link → there; otherwise next to the current note
  const path = (target.includes('/') ? target : (dirName(cur.path || '') ? dirName(cur.path) + '/' : '') + target).replace(/\.md$/i, '') + '.md';
  if (!(await confirmBox('새 노트 만들기', `「${esc(stem(path))}」 노트가 아직 없어요. 만들까요?<br><span class="muted small">${esc(path)}</span>`, '만들기'))) return;
  await vault.write(path, '');
  renderTree();
  await openPath(path, { newTab, mode: 'edit' });
}

function onViewerClick(e) {
  const a = e.target.closest('a, .internal-link, .tag, input.task-list-item-checkbox, .callout-title');
  if (!a) return;
  if (a.matches('input.task-list-item-checkbox')) return toggleTask(a);
  if (a.matches('.callout-title')) { a.parentElement.classList.toggle('collapsed'); return; }
  e.preventDefault();
  const newTab = e.ctrlKey || e.metaKey || e.button === 1;
  if ((e.ctrlKey || e.metaKey) && e.altKey && a.dataset.href) return openSplit(a.dataset.href, { sub: a.dataset.sub || null });
  if (a.classList.contains('tag')) { showSearch('tag:' + a.dataset.tag); return; }
  if (a.dataset.external) return openExternalUrl(a.dataset.external);
  if (a.classList.contains('internal-link')) {
    if (a.dataset.href) return openPath(a.dataset.href, { newTab, sub: a.dataset.sub || null });
    if (a.dataset.target) return createFromLink(a.dataset.target, newTab);
    if (a.dataset.sub) return jumpTo({ sub: a.dataset.sub });
  }
  const href = a.getAttribute('href');
  if (href && /^https?:/i.test(href)) openExternalUrl(href);
}
async function toggleTask(box) {
  if (cur.failed) return;
  const li = box.closest('[data-line]'); if (!li) return;
  const line = +li.dataset.line; const lines = cur.text.split('\n');
  if (!lines[line]) return;
  const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/.exec(lines[line]);
  if (!m) return;
  lines[line] = lines[line].replace(m[0], m[1] + (m[2] === ' ' ? 'x' : ' ') + m[3]);
  cur.text = lines.join('\n'); editor.set(cur.text); editor._path = cur.path; cur.dirty = true;
  await saveNow(); renderView();
}

// link hover preview (like Obsidian's page preview, with Ctrl held or after a short hover)
let hoverTimer = null, hoverEl = null;
function setupHover(root) {
  if (mobile) return;
  root.addEventListener('mouseover', (e) => {
    const a = e.target.closest('a.internal-link[data-href]'); if (!a || !a.dataset.href || !isNote(a.dataset.href)) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => showPreview(a), e.ctrlKey ? 0 : 600);
  });
  root.addEventListener('mouseout', (e) => { if (e.target.closest('a.internal-link')) { clearTimeout(hoverTimer); setTimeout(() => { if (hoverEl && !hoverEl.matches(':hover')) hidePreview(); }, 250); } });
}
function showPreview(a) {
  hidePreview();
  const p = a.dataset.href; const n = vault.notes.get(p); if (!n) return;
  const box = el('div', { class: 'hover-preview markdown' });
  box.append(el('div', { class: 'hover-title' }, stem(p)));
  const inner = el('div'); box.append(inner);
  renderSection(inner, n.text, a.dataset.sub || null, { path: p, resolve: (t, from) => vault.resolve(t, from) });
  hydrate(inner, 1);
  document.body.append(box);
  const r = a.getBoundingClientRect();
  const top = r.bottom + 6 + 320 > innerHeight ? Math.max(8, r.top - 326) : r.bottom + 6;
  box.style.left = Math.min(r.left, innerWidth - 470) + 'px'; box.style.top = top + 'px';
  box.addEventListener('mouseleave', hidePreview);
  box.addEventListener('click', onViewerClick);
  hoverEl = box;
}
function hidePreview() { hoverEl?.remove(); hoverEl = null; }

// ---------------- file tree ----------------
function buildTree() {
  const root = { name: '', path: '', dirs: new Map(), files: [] };
  const entries = [...vault.entries.values()].sort((a, b) => a.path.localeCompare(b.path, 'ko', { numeric: true }));
  const nodeFor = (p) => {
    let n = root; if (!p) return n;
    let acc = '';
    for (const part of p.split('/')) { acc = acc ? acc + '/' + part : part; if (!n.dirs.has(part)) n.dirs.set(part, { name: part, path: acc, dirs: new Map(), files: [] }); n = n.dirs.get(part); }
    return n;
  };
  for (const e of entries) { if (e.dir) nodeFor(e.path); else nodeFor(dirName(e.path)).files.push(e.path); }
  return root;
}
function renderTree() {
  if (!vault) return;
  const box = $('#tree'); const sc = box.scrollTop; box.innerHTML = '';
  const exp = new Set(S.expanded);
  const draw = (node, depth, parent) => {
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
    for (const d of dirs) {
      const open = exp.has(d.path);
      const row = el('div', { class: 'tree-row dir' + (open ? ' open' : ''), style: `padding-left:${8 + depth * 14}px`, 'data-path': d.path, draggable: mobile ? null : 'true' },
        el('span', { class: 'caret' }, open ? '▾' : '▸'), el('span', { class: 'tree-name', text: d.name }));
      row.onclick = () => { if (exp.has(d.path)) exp.delete(d.path); else exp.add(d.path); S.expanded = [...exp]; saveSettings(S); renderTree(); };
      parent.append(row);
      if (open) draw(d, depth + 1, parent);
    }
    const files = sortFiles(node.files.slice());
    for (const f of files) {
      const note = isNote(f);
      const row = el('div', { class: 'tree-row file' + (note ? '' : ' other'), style: `padding-left:${22 + depth * 14}px`, 'data-path': f, draggable: mobile ? null : 'true', title: f },
        el('span', { class: 'tree-name', text: note ? stem(f) : baseName(f) }), note ? null : el('span', { class: 'ext' }, (f.split('.').pop() || '').toUpperCase()));
      row.onclick = (e) => openPath(f, { newTab: e.ctrlKey || e.metaKey });
      row.onauxclick = (e) => { if (e.button === 1) openPath(f, { newTab: true }); };
      parent.append(row);
    }
  };
  draw(buildTree(), 0, box);
  box.scrollTop = sc;
  highlightTree();
}
let revealed = null;
function highlightTree(force = false) {
  $$('.tree-row.active').forEach((r) => r.classList.remove('active'));
  if (!cur.path) return;
  // open the folders above the active note — only when a different note becomes active (or on request),
  // so folding the active note's folder by hand stays folded
  if (revealed !== cur.path || force) {
    revealed = cur.path;
    const exp = new Set(S.expanded); let changed = false;
    for (let d = dirName(cur.path); d; d = dirName(d)) if (!exp.has(d)) { exp.add(d); changed = true; }
    if (changed) { S.expanded = [...exp]; saveSettings(S); renderTree(); return; }
  }
  const row = $(`.tree-row[data-path="${CSS.escape(cur.path)}"]`);
  if (row) { row.classList.add('active'); const box = $('#tree'); const r = row.getBoundingClientRect(), b = box.getBoundingClientRect(); if (r.top < b.top || r.bottom > b.bottom) row.scrollIntoView({ block: 'center' }); }
}
function setupTreeEvents() {
  const box = $('#tree');
  box.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const row = e.target.closest('.tree-row');
    const path = row?.dataset.path || ''; const isDir = !row || row.classList.contains('dir');
    const folder = isDir ? path : dirName(path);
    const items = [
      { label: '새 노트', fn: () => newNote(folder) },
      { label: '새 폴더', fn: () => newFolder(folder) },
    ];
    if (row) {
      if (!isDir) items.push({ label: '새 탭으로 열기', fn: () => openPath(path, { newTab: true }) });
      items.push('-', { label: '이름 바꾸기', fn: () => renamePath(path) }, { label: '옮기기…', fn: () => movePath(path) }, { label: '경로 복사', fn: () => navigator.clipboard?.writeText(path).then(() => toast('복사했어요')) });
      if (!isDir) items.push({ label: '옆에 열기 (화면 나누기)', fn: () => openSplit(path) });
      items.push({ label: bmHas(path) ? '북마크에서 빼기' : '북마크', fn: () => toggleBookmark(path) });
      if (fs.reveal) items.push({ label: '탐색기에서 보기', fn: () => fs.reveal(path).catch(() => toast('앱을 새로 설치하면 쓸 수 있어요')) });
      if (!isDir && isNote(path)) items.push({ label: '링크 복사 [[ ]]', fn: () => navigator.clipboard?.writeText('[[' + stem(path) + ']]').then(() => toast('복사했어요')) });
      items.push('-', { label: '삭제 (볼트 .trash로)', danger: true, fn: () => deletePath(path) });
    }
    contextMenu(e.clientX, e.clientY, items);
  });
  if (mobile) longPress(box);
  // drag & drop to move
  box.addEventListener('dragstart', (e) => { const r = e.target.closest('.tree-row'); if (r) e.dataTransfer.setData('text/x-path', r.dataset.path); });
  box.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('text/x-path')) return;
    e.preventDefault(); $$('.tree-row.drop').forEach((r) => r.classList.remove('drop'));
    const r = e.target.closest('.tree-row.dir'); (r || box).classList.add('drop');
  });
  box.addEventListener('dragleave', (e) => { if (e.target === box) box.classList.remove('drop'); });
  box.addEventListener('drop', async (e) => {
    $$('.drop').forEach((r) => r.classList.remove('drop'));
    const from = e.dataTransfer.getData('text/x-path'); if (!from) return;
    e.preventDefault();
    const r = e.target.closest('.tree-row.dir'); const folder = r ? r.dataset.path : '';
    if (folder === dirName(from) || folder === from || folder.startsWith(from + '/')) return;
    await doRename(from, (folder ? folder + '/' : '') + baseName(from));
  });
}

/** long press opens the same menu as a right click (WebView does not always send contextmenu for plain rows) */
function longPress(box) {
  let t = null, sent = false, x = 0, y = 0;
  const stop = () => clearTimeout(t);
  box.addEventListener('pointerdown', (e) => {
    stop(); sent = false; x = e.clientX; y = e.clientY; const target = e.target;
    t = setTimeout(() => { if (!sent) { sent = true; target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y })); } }, 550);
  });
  box.addEventListener('pointermove', (e) => { if (Math.hypot(e.clientX - x, e.clientY - y) > 10) stop(); });
  box.addEventListener('pointerup', stop); box.addEventListener('pointercancel', stop); box.addEventListener('scroll', stop, true);
  box.addEventListener('contextmenu', (e) => { stop(); if (e.isTrusted && sent) { e.preventDefault(); e.stopImmediatePropagation(); } sent = true; }, true);
  // the finger lifting after a long press is not a tap
  box.addEventListener('click', (e) => { if (sent) { sent = false; e.preventDefault(); e.stopPropagation(); } }, true);
}

function contextMenu(x, y, items) {
  $('.ctx-menu')?.remove();
  const m = el('div', { class: 'ctx-menu' }, items.map((it) => it === '-' ? el('div', { class: 'ctx-sep' }) : el('div', { class: 'ctx-item' + (it.danger ? ' danger' : ''), onclick: () => { m.remove(); it.fn(); } }, it.label)));
  document.body.append(m);
  m.style.left = Math.min(x, innerWidth - m.offsetWidth - 8) + 'px'; m.style.top = Math.min(y, innerHeight - m.offsetHeight - 8) + 'px';
  const off = (e) => { if (e.type === 'pointerdown' && m.contains(e.target)) return; m.remove(); document.removeEventListener('pointerdown', off, true); };
  setTimeout(() => document.addEventListener('pointerdown', off, true), 0);
}

// ---------------- file operations ----------------
const BAD = /[\\/:*?"<>|]/;
function uniquePath(folder, name, ext = '.md') {
  const pre = folder ? folder + '/' : '';
  let p = pre + name + ext; let i = 1;
  while (vault.exists(p)) p = pre + name + ' ' + (i++) + ext;
  return p;
}
async function newNote(folder) {
  if (!vault) return;
  if (folder == null) folder = S.newNoteFolder === 'root' ? '' : (cur.path ? dirName(cur.path) : '');
  const p = uniquePath(folder, '제목 없음');
  await vault.write(p, '');
  closeDrawers(); renderTree();
  await openPath(p, { mode: 'edit', noFocus: true });
  const t = $('#doc-title'); t.focus(); t.select();
}
async function newFolder(folder = '') {
  const name = await ask('새 폴더 이름', '', '폴더 이름'); if (!name) return;
  if (BAD.test(name)) return toast('폴더 이름에 \\ / : * ? " < > | 는 쓸 수 없어요');
  const p = (folder ? folder + '/' : '') + name.trim();
  if (vault.exists(p)) return toast('같은 이름이 있어요');
  try { await vault.mkdir(p); } catch (err) { return toast('폴더를 만들지 못했어요: ' + (err.message || err), 4000); }
  S.expanded = [...new Set([...S.expanded, folder, p].filter(Boolean))]; saveSettings(S);
  renderTree();
}
async function renamePath(path) {
  const isDir = vault.entries.get(path)?.dir;
  const cur0 = isDir ? baseName(path) : isNote(path) ? stem(path) : baseName(path);
  const name = await ask('이름 바꾸기', cur0); if (!name || name === cur0) return;
  if (BAD.test(name)) return toast('이름에 \\ / : * ? " < > | 는 쓸 수 없어요');
  const to = (dirName(path) ? dirName(path) + '/' : '') + name.trim() + (!isDir && isNote(path) ? '.md' : '');
  await doRename(path, to);
}
async function movePath(path) {
  const folders = [''].concat([...vault.entries.values()].filter((e) => e.dir).map((e) => e.path).sort((a, b) => a.localeCompare(b, 'ko')));
  const pick = await pickFrom('어느 폴더로 옮길까요?', folders.map((f) => ({ label: f || '(볼트 맨 위)', value: f })));
  if (pick == null) return;
  if (pick === dirName(path)) return;
  await doRename(path, (pick ? pick + '/' : '') + baseName(path));
}
async function doRename(from, to) {
  if (cur.path === from || (cur.path || '').startsWith(from + '/')) await saveNow();
  try {
    const r = await vault.rename(from, to);
    const map = (p) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p);
    for (const t of tabs) { t.path = map(t.path); t.back.forEach((b) => (b.path = map(b.path))); t.fwd.forEach((b) => (b.path = map(b.path))); }
    S.recent = (S.recent || []).map(map); renameSnapshots(from, to).catch(() => {});
    if (split.path) split.path = map(split.path);
    if (cur.path) cur.path = map(cur.path);
    if (cur.path && vault.notes.get(cur.path)) { cur.text = vault.notes.get(cur.path).text; cur.mtime = vault.notes.get(cur.path).mtime; }
    renderTree(); renderTabs(); persistTabs();
    if (cur.path) { $('#doc-title').value = label(cur.path); refreshView(true); renderSide(); }
    if (r.links) toast(`링크 ${r.links}개(노트 ${r.files}개)도 새 이름으로 고쳤어요`);
  } catch (err) { toast('옮기지 못했어요: ' + (err.message || err), 4000); }
}
async function deletePath(path) {
  const isDir = vault.entries.get(path)?.dir;
  const back = vault.backlinks(path).length;
  if (!(await confirmBox('삭제할까요?', `「${esc(baseName(path))}」${isDir ? ' 폴더와 안의 파일 전부' : ''}를 볼트의 .trash 폴더로 옮겨요.${back ? `<br>이 노트를 가리키는 링크가 ${back}개 노트에 있어요.` : ''}`, '삭제', true))) return;
  try {
    if (cur.path === path) cur.dirty = false;
    await vault.trash(path);
    for (let i = tabs.length - 1; i >= 0; i--) if (tabs[i].path === path || tabs[i].path.startsWith(path + '/')) { tabs.splice(i, 1); if (i <= active) active--; }
    renderTree();
    if (!tabs.length) { active = -1; showEmpty(); } else { active = Math.max(0, active); await showTab(active); }
    persistTabs(); toast('삭제했어요 (.trash 폴더에 있어요)');
  } catch (err) { toast('삭제하지 못했어요: ' + (err.message || err)); }
}
async function renameFromTitle() {
  const t = $('#doc-title'); if (!cur.path || cur.failed) return;
  const isImg = !isNote(cur.path);
  const old = isImg ? baseName(cur.path) : stem(cur.path);
  const name = t.value.trim();
  if (!name || name === old) { t.value = old; return; }
  if (BAD.test(name)) { toast('이름에 \\ / : * ? " < > | 는 쓸 수 없어요'); t.value = old; return; }
  await doRename(cur.path, (dirName(cur.path) ? dirName(cur.path) + '/' : '') + name + (isImg ? '' : '.md'));
}

// ---------------- side panels ----------------
const renderSideSoon = debounce(() => renderSide(), 400);
function renderSide() {
  if (!vault) return;
  renderLocalGraph();
  const p = cur.path;
  // backlinks
  const bl = $('#rpane-backlinks'); bl.innerHTML = '';
  if (p && isNote(p)) {
    const links = vault.backlinks(p);
    bl.append(el('div', { class: 'side-head' }, `링크된 언급 ${links.length}`));
    for (const b of links) bl.append(sideItem(b.path, b.contexts));
    if (!links.length) bl.append(el('div', { class: 'muted small pad', text: '이 노트를 가리키는 노트가 없어요' }));
    const un = vault.unlinked(p);
    if (un.length) {
      const det = el('details', { class: 'unlinked' }, el('summary', { class: 'side-head' }, `링크 안 된 언급 ${un.length}`));
      for (const u of un.slice(0, 50)) det.append(sideItem(u.path, u.contexts));
      bl.append(det);
    }
  }
  // outgoing
  const og = $('#rpane-outgoing'); og.innerHTML = '';
  if (p && isNote(p)) {
    const out = vault.outgoing(p);
    og.append(el('div', { class: 'side-head' }, `나가는 링크 ${out.length}`));
    for (const o of out) og.append(el('div', { class: 'side-item' + (o.resolved ? '' : ' unresolved'), onclick: (e) => o.resolved ? openPath(o.resolved, { newTab: e.ctrlKey }) : createFromLink(o.target) },
      el('div', { class: 'side-title', text: o.resolved ? (isNote(o.resolved) ? stem(o.resolved) : baseName(o.resolved)) : o.target + ' (없음)' })));
  }
  // outline
  const ol = $('#rpane-outline'); ol.innerHTML = '';
  if (p && isNote(p)) {
    const n = vault.notes.get(p); const hs = n ? n.parsed.headings : [];
    if (!hs.length) ol.append(el('div', { class: 'muted small pad', text: '제목(#)이 없어요' }));
    const min = Math.min(...hs.map((h) => h.level));
    for (const h of hs) ol.append(el('div', { class: 'outline-item', style: `padding-left:${8 + (h.level - min) * 14}px`, onclick: () => jumpTo({ sub: h.text }) }, h.text.replace(/\[\[([^\]|]*\|)?([^\]]+)\]\]/g, '$2')));
  }
  const st = p && vault.notes.get(p);
  $('#status-right').textContent = st ? `${st.text.length.toLocaleString()}자 · 백링크 ${vault.backlinks(p).length}` : '';
}
function sideItem(path, contexts) {
  return el('div', { class: 'side-item', onclick: (e) => openPath(path, { newTab: e.ctrlKey }) },
    el('div', { class: 'side-title', text: stem(path) }),
    (contexts || []).map((c) => el('div', { class: 'side-ctx', text: c.replace(/\[\[([^\]|]*\|)?([^\]]+)\]\]/g, '$2') })));
}
function renderTags() {
  const box = $('#tag-list'); if (!box || !vault) return; box.innerHTML = '';
  const tags = vault.tags();
  if (!tags.length) box.append(el('div', { class: 'muted small pad', text: '태그가 없어요' }));
  // nested tags (#회계/분개) as a tree, counts include children
  const root = { kids: new Map(), count: 0, full: '' };
  for (const [t, ps] of tags) {
    let n = root; let acc = '';
    for (const part of t.split('/')) { acc = acc ? acc + '/' + part : part; if (!n.kids.has(part)) n.kids.set(part, { kids: new Map(), count: 0, own: 0, full: acc }); n = n.kids.get(part); n.count += ps.length; }
    n.own = ps.length;
  }
  const open = new Set(S.tagOpen || []);
  const draw = (node, depth) => {
    for (const [name, k] of [...node.kids].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0], 'ko'))) {
      const has = k.kids.size > 0; const isOpen = open.has(k.full);
      box.append(el('div', { class: 'tag-row', style: `padding-left:${12 + depth * 14}px` },
        el('span', { class: 'caret', onclick: (e) => { e.stopPropagation(); if (!has) return; isOpen ? open.delete(k.full) : open.add(k.full); S.tagOpen = [...open]; saveSettings(S); renderTags(); } }, has ? (isOpen ? '▾' : '▸') : ''),
        el('span', { class: 'tag', onclick: () => showSearch('tag:' + k.full) }, '#' + name), el('span', { class: 'spacer' }), el('span', { class: 'muted small' }, String(k.count))));
      if (has && isOpen) draw(k, depth + 1);
    }
  };
  draw(root, 0);
}

// ---------------- search ----------------
function showSearch(q) {
  if (!S.leftOpen) { S.leftOpen = true; applyLayout(); }
  switchLeft('search');
  const inp = $('#search-input');
  if (q != null) inp.value = q;
  inp.focus(); inp.select(); runSearch();
}
const runSearch = debounce(() => {
  const q = $('#search-input').value.trim(); const box = $('#search-results'); box.innerHTML = '';
  if (!q || !vault) { $('#search-meta').textContent = ''; return; }
  const res = vault.search(q);
  $('#search-meta').textContent = `${res.length}개 노트`;
  const terms = q.toLowerCase().split(/\s+/).filter((t) => !t.includes(':')).map((t) => t.replace(/"/g, ''));
  const mark = (s) => { let h = esc(s); for (const t of terms) if (t) h = h.replace(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => `<mark>${m}</mark>`); return h; };
  for (const r of res) {
    const item = el('div', { class: 'side-item' }, el('div', { class: 'side-title', html: mark(stem(r.path)) }), el('div', { class: 'side-path muted small', text: dirName(r.path) }));
    const hl = terms.filter(Boolean).sort((a, b) => b.length - a.length)[0] || null;
    item.onclick = (e) => openPath(r.path, { newTab: e.ctrlKey, highlight: hl });
    for (const sn of r.snippets) item.append(el('div', { class: 'side-ctx', html: mark(sn.text), onclick: (e) => { e.stopPropagation(); openPath(r.path, { line: sn.line, newTab: e.ctrlKey, highlight: hl }); } }));
    box.append(item);
  }
}, 180);

// ---------------- quick switcher & command palette ----------------
function fuzzy(q, s) {
  q = q.toLowerCase(); s = s.toLowerCase();
  if (!q) return 1;
  const i = s.indexOf(q); if (i >= 0) return 1000 - i - s.length * 0.1;
  let j = 0, score = 0, last = -1;
  for (const c of q.replace(/\s+/g, '')) { const k = s.indexOf(c, j); if (k < 0) return 0; score += k === last + 1 ? 5 : 1; last = k; j = k + 1; }
  return score;
}
function palette({ placeholder, items, onPick, onCreate, empty }) {
  const ov = $('#overlay'); ov.innerHTML = ''; ov.classList.remove('hidden');
  const inp = el('input', { class: 'pal-input', placeholder });
  const list = el('div', { class: 'pal-list' });
  const hint = el('div', { class: 'pal-hint muted small', text: onCreate ? '↑↓ 이동 · Enter 열기 · Ctrl+Enter 새 탭 · Shift+Enter 이 이름으로 새로 만들기 · Esc 닫기' : '↑↓ 이동 · Enter 실행 · Esc 닫기' });
  const box = el('div', { class: 'palette' }, inp, list, hint);
  ov.append(box);
  let sel = 0, shown = [];
  const close = () => { ov.classList.add('hidden'); ov.innerHTML = ''; };
  const draw = () => {
    const q = inp.value.trim();
    shown = q ? items.map((it) => ({ it, s: Math.max(fuzzy(q, it.label), it.sub ? fuzzy(q, it.sub) * 0.5 : 0) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 60).map((x) => x.it) : (empty ? empty() : items.slice(0, 60));
    if (sel >= shown.length) sel = Math.max(0, shown.length - 1);
    list.innerHTML = '';
    shown.forEach((it, i) => {
      const row = el('div', { class: 'pal-row' + (i === sel ? ' sel' : '') }, el('div', { class: 'pal-label', text: it.label }), it.sub ? el('div', { class: 'pal-sub muted small', text: it.sub }) : null, it.key ? el('kbd', {}, it.key) : null);
      row.onmousemove = () => { if (sel !== i) { sel = i; draw(); } };
      row.onclick = (e) => { close(); onPick(it, e.ctrlKey); };
      list.append(row);
    });
    if (!shown.length && onCreate && q) list.append(el('div', { class: 'pal-row sel', onclick: () => { close(); onCreate(q); } }, el('div', { class: 'pal-label', text: `「${q}」 새 노트 만들기` })));
    list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  };
  inp.oninput = () => { sel = 0; draw(); };
  inp.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, shown.length - 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault(); }
    else if (e.key === 'Escape') close();
    else if (e.key === 'Enter') {
      e.preventDefault();
      const q = inp.value.trim();
      if ((e.shiftKey || !shown.length) && onCreate && q) { close(); onCreate(q); return; }
      if (shown[sel]) { close(); onPick(shown[sel], e.ctrlKey || e.metaKey); }
    }
  };
  ov.onclick = (e) => { if (e.target === ov) close(); };
  draw(); inp.focus();
}
function quickOpen() {
  if (!vault) return;
  const items = vault.linkTargets().map((t) => ({ label: t.label, sub: t.alias ? '별칭 → ' + t.path : t.path, path: t.path }));
  const recent = () => (S.recent || []).filter((p) => vault.exists(p)).map((p) => ({ label: isNote(p) ? stem(p) : baseName(p), sub: p, path: p })).slice(0, 15).concat(items.slice(0, 30));
  palette({ placeholder: '노트 이름으로 찾기 (별칭 포함)', items, empty: recent, onPick: (it, nt) => openPath(it.path, { newTab: nt }), onCreate: (q) => createNamed(q) });
}
async function createNamed(q) {
  const folder = q.includes('/') ? '' : (cur.path ? dirName(cur.path) : '');
  const path = (folder ? folder + '/' : '') + q.replace(/\.md$/i, '') + '.md';
  if (vault.exists(path)) return openPath(path);
  await vault.write(path, ''); renderTree(); openPath(path, { mode: 'edit' });
}
function pickFrom(title, options) {
  return new Promise((resolve) => {
    let done = false;
    palette({ placeholder: title, items: options.map((o) => ({ label: o.label, value: o.value })), onPick: (it) => { done = true; resolve(it.value); } });
    const ov = $('#overlay'); const obs = new MutationObserver(() => { if (ov.classList.contains('hidden')) { obs.disconnect(); if (!done) resolve(null); } }); obs.observe(ov, { attributes: true });
  });
}
const COMMANDS = () => [
  { label: '빠른 열기', key: 'Ctrl+O', fn: quickOpen },
  { label: '새 노트', key: 'Ctrl+N', fn: () => newNote() },
  { label: '새 폴더', fn: () => newFolder(cur.path ? dirName(cur.path) : '') },
  { label: '읽기/편집 전환', key: 'Ctrl+E', fn: toggleMode },
  { label: '볼트 전체 검색', key: 'Ctrl+Shift+F', fn: () => showSearch() },
  { label: '지금 노트 이름 바꾸기', key: 'F2', fn: () => cur.path && renamePath(cur.path) },
  { label: '지금 노트 옮기기', fn: () => cur.path && movePath(cur.path) },
  { label: '지금 노트 삭제', fn: () => cur.path && deletePath(cur.path) },
  { label: '지금 노트 링크 복사', fn: () => cur.path && navigator.clipboard?.writeText('[[' + stem(cur.path) + ']]').then(() => toast('복사했어요')) },
  { label: '오늘 날짜 넣기', fn: () => insertText(new Date().toLocaleDateString('sv-SE')) },
  { label: '왼쪽 패널 열기/닫기', key: 'Ctrl+\\', fn: () => { S.leftOpen = !S.leftOpen; applyLayout(); } },
  { label: '오른쪽 패널 열기/닫기', fn: () => { S.rightOpen = !S.rightOpen; applyLayout(); } },
  { label: '테마 바꾸기 (어둡게/밝게)', fn: () => { S.theme = (document.documentElement.dataset.theme === 'dark') ? 'light' : 'dark'; applyTheme(); saveSettings(S); } },
  { label: '글자 크게', key: 'Ctrl+=', fn: () => setFont((S.fontSize || 16) + 1) },
  { label: '글자 작게', key: 'Ctrl+-', fn: () => setFont((S.fontSize || 16) - 1) },
  { label: '볼트 다시 읽기', fn: async () => { await vault.load(); renderTree(); renderTags(); renderSide(); toast('다시 읽었어요'); } },
  { label: '설정', key: 'Ctrl+,', fn: openSettings },
  { label: '그래프 보기', key: 'Ctrl+G', fn: () => toggleGraph(true) },
  { label: '지금 노트 주변 그래프 (오른쪽 패널)', fn: () => { S.rightOpen = true; applyLayout(); switchRight('graph'); renderLocalGraph(); } },
  { label: '실시간 미리보기 ↔ 소스 모드', fn: toggleSourceMode },
  { label: '지금 노트를 옆에 열기 (화면 나누기)', fn: () => cur.path && openSplit(cur.path) },
  { label: '옆 화면 닫기', fn: closeSplit },
  { label: '오늘 데일리 노트', fn: () => openDaily(0) },
  { label: '어제 데일리 노트', fn: () => openDaily(-1) },
  { label: '내일 데일리 노트', fn: () => openDaily(1) },
  { label: '템플릿 넣기', fn: insertTemplate },
  { label: '북마크 / 북마크 빼기', fn: () => toggleBookmark() },
  { label: '속성 편집', fn: editProperties },
  { label: '파일 복구 (이전 버전 보기)', fn: fileRecovery },
  { label: '파일 목록 정렬 바꾸기', fn: () => { const b = $('#btn-sort').getBoundingClientRect(); sortMenu({ clientX: b.left, clientY: b.bottom }); } },
  { label: '탐색기에서 보기', fn: () => cur.path && fs.reveal && fs.reveal(cur.path).catch(() => toast('앱을 새로 설치하면 쓸 수 있어요')) },
  { label: '단축키 목록', fn: showShortcuts },
  { label: '닫은 탭 다시 열기', key: 'Ctrl+Shift+T', fn: reopenTab },
  { label: '지금 노트에서 찾기', key: 'Ctrl+F', fn: () => findInNote() },
  { label: '파일 목록 모두 접기', fn: collapseAll },
  { label: '파일 목록에서 지금 노트 보기', fn: revealActive },
  { label: '업데이트 확인', fn: () => checkUpdate(true) },
];
const SHORTCUTS = [
  ['파일·이동', [['Ctrl+O', '빠른 열기'], ['Ctrl+P', '명령 목록'], ['Ctrl+N', '새 노트'], ['F2', '이름 바꾸기'], ['Ctrl+Shift+F', '전체 검색'], ['Ctrl+F', '지금 노트에서 찾기'], ['Ctrl+H', '찾아 바꾸기 (편집)'], ['Ctrl+E', '읽기 ↔ 편집'], ['Ctrl+Alt+← / →', '뒤로 / 앞으로 (Alt+← / → 도 됨)'], ['Ctrl+,', '설정'], ['Ctrl+G', '그래프 보기'], ['Ctrl+Alt+클릭', '옆 화면에 열기']]],
  ['탭', [['Ctrl+W', '탭 닫기'], ['Ctrl+Shift+T', '닫은 탭 다시 열기'], ['Ctrl+Tab / Ctrl+Shift+Tab', '다음 / 이전 탭'], ['Ctrl+1~8', '그 번호 탭'], ['Ctrl+9', '마지막 탭'], ['Ctrl+클릭 · 가운데 클릭', '새 탭으로 열기']]],
  ['편집', [['Ctrl+B / Ctrl+I', '굵게 / 기울임'], ['Ctrl+K', '마크다운 링크'], ['Ctrl+L', '체크박스 만들기·체크'], ['Ctrl+/', '주석 %% %%'], ['Ctrl+D', '줄 삭제'], ['Ctrl+] / Ctrl+[', '들여쓰기 / 내어쓰기'], ['Alt+↑ / ↓', '줄 위·아래로 옮기기'], ['Alt+Enter', '커서 위치 링크 열기'], ['Ctrl+Enter', '커서 위치 링크를 새 탭으로'], ['Ctrl+Shift+[ / ]', '접기 / 펴기'], ['Ctrl+S', '바로 저장']]],
  ['Wave Note 전용', [['Ctrl+\\', '왼쪽 패널 열기·닫기'], ['Ctrl+= / Ctrl+- / Ctrl+0', '글자 크게 / 작게 / 기본']]],
];
function showShortcuts() {
  const body = el('div', { class: 'shortcuts' }, SHORTCUTS.map(([h, rows]) => el('div', {}, el('div', { class: 'sc-head', text: h }), rows.map(([k, d]) => el('div', { class: 'sc-row' }, el('kbd', { text: k }), el('span', { text: d }))))));
  modal({ title: '단축키 (옵시디언 기본값과 같게 맞춤)', body, wide: true, buttons: [{ label: '닫기', value: true, primary: true }] });
}

// find in the current note (reading view); in the editor Ctrl+F opens CodeMirror's search
let findState = null;
function findInNote() {
  if (!cur.path) return;
  if (tabs[active]?.mode === 'edit') { editor.openSearch(); return; }
  let bar = $('#findbar');
  if (!bar) {
    bar = el('div', { id: 'findbar' },
      el('input', { id: 'find-input', placeholder: '이 노트에서 찾기', autocomplete: 'off' }),
      el('span', { id: 'find-count', class: 'muted small' }),
      el('button', { class: 'icon-btn small', title: '이전 (Shift+Enter)', onclick: () => findStep(-1) }, '↑'),
      el('button', { class: 'icon-btn small', title: '다음 (Enter)', onclick: () => findStep(1) }, '↓'),
      el('button', { class: 'icon-btn small', title: '닫기 (Esc)', onclick: closeFind }, '×'));
    $('#center').prepend(bar);
    const inp = $('#find-input');
    inp.addEventListener('input', debounce(runFind, 120));
    inp.addEventListener('keydown', (e) => { if (e.isComposing) return; if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); } if (e.key === 'Escape') { e.preventDefault(); closeFind(); } });
  }
  bar.classList.remove('hidden');
  const inp = $('#find-input'); const sel = String(window.getSelection() || '').trim();
  if (sel && sel.length < 80) inp.value = sel;
  inp.focus(); inp.select(); runFind();
}
function clearFindMarks() {
  for (const m of $$('#viewer mark.find-hit')) m.replaceWith(document.createTextNode(m.textContent));
  $('#viewer').normalize();
}
function runFind() {
  clearFindMarks();
  const q = $('#find-input').value; findState = { hits: [], i: -1 };
  if (!q) { $('#find-count').textContent = ''; return; }
  const low = q.toLowerCase(); const walker = document.createTreeWalker($('#viewer'), NodeFilter.SHOW_TEXT);
  const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const t = n.nodeValue; let idx = t.toLowerCase().indexOf(low); if (idx < 0) continue;
    const frag = document.createDocumentFragment(); let last = 0;
    while (idx >= 0) {
      frag.append(t.slice(last, idx)); const m = el('mark', { class: 'find-hit' }, t.slice(idx, idx + q.length)); frag.append(m); findState.hits.push(m);
      last = idx + q.length; idx = t.toLowerCase().indexOf(low, last);
    }
    frag.append(t.slice(last)); n.replaceWith(frag);
  }
  findStep(1);
}
function findStep(d) {
  if (!findState || !findState.hits.length) { $('#find-count').textContent = findState && $('#find-input').value ? '없음' : ''; return; }
  findState.hits[findState.i]?.classList.remove('cur');
  findState.i = (findState.i + d + findState.hits.length) % findState.hits.length;
  const m = findState.hits[findState.i]; m.classList.add('cur'); m.scrollIntoView({ block: 'center' });
  $('#find-count').textContent = `${findState.i + 1}/${findState.hits.length}`;
}
function closeFind() { $('#findbar')?.classList.add('hidden'); clearFindMarks(); findState = null; }

function collapseAll() { S.expanded = []; saveSettings(S); revealed = cur.path; renderTree(); }
function revealActive() { if (!cur.path) return; if (!S.leftOpen) { S.leftOpen = true; applyLayout(); } switchLeft('files'); highlightTree(true); }

function commandPalette() { palette({ placeholder: '명령 찾기', items: COMMANDS(), onPick: (it) => it.fn() }); }
function insertText(t) { if (tabs[active]?.mode !== 'edit') setMode('edit'); editor.insertAtCursor(t); }
function setFont(px) { px = Math.max(12, Math.min(26, px)); S.fontSize = px; saveSettings(S); applyTheme(); editor.setFontSize(px); }

// ---------------- settings / theme / layout ----------------
function applyTheme() {
  const dark = S.theme ? S.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  setBars(dark);
  document.documentElement.style.setProperty('--font-size', (S.fontSize || 16) + 'px');
}
let kind = null;
function applyLayout() {
  const k = screenKind();
  if (mobile) { // each screen starts from its own arrangement (folding and unfolding switches it)
    if (k !== kind) { S.leftOpen = k !== 'narrow'; S.rightOpen = k === 'wide'; }
  } else {
    if (S.leftOpen == null) S.leftOpen = innerWidth > 800;
    if (S.rightOpen == null) S.rightOpen = innerWidth > 1200;
  }
  kind = k;
  for (const c of ['narrow', 'medium', 'wide']) document.body.classList.toggle(c, c === k);
  document.body.classList.toggle('left-closed', !S.leftOpen);
  document.body.classList.toggle('right-closed', !S.rightOpen);
  saveSettings(S);
}
/** panels that lie over the note close when a note is opened or touched */
function closeDrawers() {
  const l = S.leftOpen && kind === 'narrow', r = S.rightOpen && kind !== 'wide';
  if (!l && !r) return false;
  if (l) S.leftOpen = false; if (r) S.rightOpen = false;
  applyLayout(); return true;
}
function switchLeft(name) {
  $$('#left .side-tabs [data-pane]').forEach((b) => b.classList.toggle('active', b.dataset.pane === name));
  $$('#left .pane').forEach((p) => p.classList.toggle('hidden', p.id !== 'pane-' + name));
}
function switchRight(name) {
  S.rightPane = name; saveSettings(S);
  $$('#right .side-tabs [data-rpane]').forEach((b) => b.classList.toggle('active', b.dataset.rpane === name));
  $$('#right .pane').forEach((p) => p.classList.toggle('hidden', p.id !== 'rpane-' + name));
}
function toggleSourceMode() {
  S.livePreview = !(S.livePreview !== false); saveSettings(S); editor.setLivePreview(S.livePreview);
  toast(S.livePreview ? '실시간 미리보기로 편집해요' : '소스 모드로 편집해요');
}
async function openSettings() {
  const body = el('div', { class: 'settings' },
    el('div', { class: 'set-row' }, el('div', {}, el('b', { text: '볼트 폴더' }), el('div', { class: 'muted small', text: fs ? (fs.root || fs.name) : '없음' })), el('button', { onclick: () => { $('#overlay').click(); setTimeout(pickVault, 50); } }, '바꾸기')),
    el('div', { class: 'set-row' }, el('b', { text: '테마' }), selectEl([['', '시스템 따라가기'], ['dark', '어둡게'], ['light', '밝게']], S.theme || '', (v) => { S.theme = v || undefined; applyTheme(); saveSettings(S); })),
    el('div', { class: 'set-row' }, el('b', { text: '글자 크기' }), selectEl([12, 13, 14, 15, 16, 17, 18, 20, 22, 24].map((n) => [String(n), n + 'px']), String(S.fontSize || 16), (v) => setFont(+v))),
    el('div', { class: 'set-row' }, el('b', { text: '새 노트 위치' }), selectEl([['here', '지금 노트와 같은 폴더'], ['root', '볼트 맨 위']], S.newNoteFolder || 'here', (v) => { S.newNoteFolder = v; saveSettings(S); })),
    el('div', { class: 'set-row' }, el('b', { text: '편집 방식' }), selectEl([['lp', '실시간 미리보기'], ['src', '소스 모드']], S.livePreview === false ? 'src' : 'lp', (v) => { S.livePreview = v === 'lp'; saveSettings(S); editor.setLivePreview(S.livePreview); })),
    el('div', { class: 'set-row' }, el('b', { text: 'PDF 열기' }), selectEl([['app', '앱 안에서 보기'], ['external', '기본 앱(Wave PDF)으로']], S.pdfOpen || 'app', (v) => { S.pdfOpen = v; saveSettings(S); })),
    textSetting('첨부 파일 폴더', 'attachFolder', '첨부파일', '붙여넣은 이미지가 저장될 곳 (비우면 볼트 맨 위)'),
    textSetting('템플릿 폴더', 'templateFolder', vault ? templateFolder() : '90_Systems/템플릿', ''),
    textSetting('데일리 노트 폴더', 'dailyFolder', '', '비우면 볼트 맨 위'),
    textSetting('데일리 노트 이름 형식', 'dailyFormat', 'YYYY-MM-DD', 'YYYY 연 · MM 월 · DD 일 · ddd 요일'),
    textSetting('데일리 노트 템플릿', 'dailyTemplate', '', '템플릿 노트 이름 (비우면 빈 노트)'),
    el('div', { class: 'set-row' }, el('b', { text: '처음 열 때 보기' }), selectEl([['read', '읽기 보기'], ['edit', '편집']], S.mode || 'read', (v) => { S.mode = v; saveSettings(S); })),
    el('div', { class: 'set-row' }, el('div', {}, el('b', { text: '버전' }), el('div', { class: 'muted small', text: `Wave Note ${APP_VERSION}${isTauri ? (/^(tauri\.)?localhost$/.test(location.hostname) ? ' (오프라인 내장판)' : ' (온라인 최신판)') : ''}` })), el('button', { onclick: (e) => checkUpdate(true, e.target) }, '업데이트 확인')),
  );
  await modal({ title: '설정', body, wide: true, buttons: [{ label: '닫기', value: true, primary: true }] });
}
function textSetting(title, key, def, hint) {
  const inp = el('input', { value: S[key] ?? def, placeholder: def, onchange: () => { S[key] = inp.value.trim(); saveSettings(S); } });
  return el('div', { class: 'set-row' }, el('div', {}, el('b', { text: title }), hint ? el('div', { class: 'muted small', text: hint }) : null), inp);
}
function selectEl(opts, value, onChange) {
  const s = el('select', { onchange: () => onChange(s.value) }, opts.map(([v, l]) => el('option', { value: v, selected: v === value }, l)));
  return s;
}

// ---------------- updates ----------------
const verNum = (v) => v.split('.').map(Number).reduce((a, x) => a * 1000 + (x || 0), 0);
async function checkUpdate(manual, btn) {
  try {
    if (btn) { btn.disabled = true; btn.textContent = '확인 중…'; }
    if (isNative) { // the phone app carries its own files: a new version is a new install file
      const rel = await (await fetch('https://api.github.com/repos/hyean-dev/wave-note/releases/tags/apk-latest', { cache: 'no-store' })).json();
      const v = /v(\d+\.\d+\.\d+)/.exec(rel.name || '')?.[1]; if (!v) throw 0;
      if (verNum(v) <= verNum(APP_VERSION)) { if (manual) toast('최신 버전이에요 (' + APP_VERSION + ')'); if (btn) btn.textContent = '최신 버전이에요'; return; }
      if (btn) { btn.disabled = false; btn.textContent = '업데이트 확인'; }
      if (!manual && S.skipVer === v) return;
      if (await confirmBox(`새 버전 v${v}이 있어요`, '설치 파일을 받아서 열면 지금 앱 위에 설치돼요. 노트와 설정은 그대로예요.', '받기')) openUrlNative(APK);
      else { S.skipVer = v; saveSettings(S); }
      return;
    }
    const j = await (await fetch(REMOTE + 'version.json', { cache: 'no-store' })).json();
    if (verNum(j.version) <= verNum(APP_VERSION)) { if (manual) toast('최신 버전이에요 (' + APP_VERSION + ')'); if (btn) btn.textContent = '최신 버전이에요'; return; }
    const go = manual || await confirmBox(`새 버전 v${j.version}이 있어요`, esc(j.notes || '') + '<br>지금 다시 시작해서 적용할까요?', '다시 시작');
    if (!go) return;
    await saveNow();
    sessionStorage.removeItem('waveFresh'); sessionStorage.removeItem('waveLocal');
    location.href = isTauri && /^(tauri\.)?localhost$/.test(location.hostname) ? REMOTE : location.href.split('#')[0];
  } catch { if (manual) toast('업데이트를 확인하지 못했어요 (오프라인?)'); if (btn) { btn.disabled = false; btn.textContent = '업데이트 확인'; } }
}

// ---------------- attachments (pasted / dropped files) ----------------
async function saveAttachments(files) {
  if (!vault) return '';
  const folder = (S.attachFolder ?? '첨부파일').replace(/^\/+|\/+$/g, '');
  const out = [];
  for (const f of files) {
    const ext = (f.name.match(/\.([a-z0-9]+)$/i) || [, f.type.split('/')[1] || 'bin'])[1].toLowerCase().replace('jpeg', 'jpg');
    const base = f.type.startsWith('image/') && (!f.name || /^image\.\w+$/.test(f.name)) ? 'Pasted image ' + formatDate('YYYYMMDDHHmmss') : f.name.replace(/\.[^.]+$/, '');
    let p = (folder ? folder + '/' : '') + base + '.' + ext; let i = 1;
    while (vault.exists(p)) p = (folder ? folder + '/' : '') + base + ' ' + (i++) + '.' + ext;
    try { await vault.writeBytes(p, new Uint8Array(await f.arrayBuffer())); out.push((IMG.test(p) || PDF.test(p) ? '!' : '') + '[[' + baseName(p) + ']]'); }
    catch (err) { toast(err.message || String(err), 5000); }
  }
  if (out.length) { renderTree(); toast(`첨부 ${out.length}개를 「${folder || '볼트 맨 위'}」에 저장했어요`); }
  return out.join('\n');
}

// ---------------- block references ----------------
function blockTargets(note) {
  const p = note ? vault.resolve(note, cur.path) : cur.path; if (!p || !isNote(p)) return null;
  const text = p === cur.path && tabs[active]?.mode === 'edit' ? editor.value : vault.notes.get(p)?.text || '';
  const { body, bodyOffset } = splitFrontmatter(text);
  const skip = text.slice(0, bodyOffset).split('\n').length - 1;
  const items = []; let inFence = false;
  body.split('\n').forEach((l, i) => {
    if (/^(```|~~~)/.test(l)) { inFence = !inFence; return; }
    if (inFence || !l.trim() || /^(#{1,6}\s|---\s*$|\||\[\^[^\]]+\]:|\$\$\s*$)/.test(l)) return;
    const m = / \^([\w-]+)\s*$/.exec(l);
    items.push({ line: i + skip, text: l.replace(/ \^[\w-]+\s*$/, '').replace(/^\s*([-*+]|\d+[.)])\s+(\[.\]\s+)?/, '').trim(), id: m ? m[1] : null });
  });
  items.sort((a, b) => (b.id ? 1 : 0) - (a.id ? 1 : 0));
  return {
    items,
    assign: async (b) => {
      const id = Math.random().toString(36).slice(2, 8);
      const src = p === cur.path ? (tabs[active]?.mode === 'edit' ? editor.value : cur.text) : vault.notes.get(p).text;
      const lines = src.split('\n'); lines[b.line] = lines[b.line].replace(/\s*$/, '') + ' ^' + id;
      const t = lines.join('\n');
      if (p === cur.path) { const pos = editor.view.state.selection.main.head; editor.set(t, { keepHistory: true }); editor.view.dispatch({ selection: { anchor: Math.min(pos, t.length) } }); cur.dirty = true; saveSoon(); }
      else await vault.write(p, t);
      return id;
    },
  };
}

// ---------------- file recovery ----------------
async function fileRecovery() {
  if (!cur.path || !isNote(cur.path)) return;
  const list = await snapshots(cur.path);
  const now = tabs[active]?.mode === 'edit' ? editor.value : cur.text;
  const box = el('div', { class: 'recovery' });
  const left = el('div', { class: 'rec-list' }); const right = el('div', { class: 'rec-diff' });
  box.append(left, right);
  if (!list.length) left.append(el('div', { class: 'muted small pad', text: '아직 저장된 이전 버전이 없어요. 고칠 때마다 5분 간격으로 이 컴퓨터에 남겨요.' }));
  let pick = null;
  const show = (snap, row) => {
    pick = snap; $$('.rec-row', left).forEach((r) => r.classList.toggle('sel', r === row));
    right.innerHTML = '';
    const d = diffLines(snap.text, now);
    const changed = d.filter((x) => x.t !== ' ').length;
    right.append(el('div', { class: 'muted small', text: changed ? `이 버전 → 지금: 빨강 줄은 지금 없고, 초록 줄은 그 뒤에 생긴 것` : '지금과 같아요' }));
    const pre = el('div', { class: 'diff' });
    d.forEach((x, i) => {
      const near = d.slice(Math.max(0, i - 2), i + 3).some((y) => y.t !== ' ');
      if (x.t === ' ' && !near) return;
      pre.append(el('div', { class: 'd-' + (x.t === '+' ? 'add' : x.t === '-' ? 'del' : 'same') }, (x.t === ' ' ? '  ' : x.t + ' ') + x.s));
    });
    right.append(pre);
  };
  list.forEach((sn, i) => {
    const row = el('div', { class: 'rec-row' }, el('div', { text: new Date(sn.time).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }), el('div', { class: 'muted small', text: sn.text.length.toLocaleString() + '자' }));
    row.onclick = () => show(sn, row); left.append(row);
    if (i === 0) setTimeout(() => show(sn, row), 0);
  });
  const ok = await modal({ title: '파일 복구 · ' + stem(cur.path), body: box, wide: true, buttons: [{ label: '닫기', value: false }, { label: '이 버전으로 되돌리기', value: true, primary: true }] });
  if (!ok || !pick) return;
  await snapshot(cur.path, now, { force: true });
  cur.text = pick.text; editor.set(pick.text); editor._path = cur.path; cur.dirty = true; await saveNow(true); refreshView(true);
  toast('되돌렸어요 (지금 내용도 복구 목록에 남겨뒀어요)');
}

// ---------------- graph view ----------------
let graph = null, localGraph = null;
const folderColors = new Map(); const PALETTE = ['#6cb6ff', '#e5a03a', '#7ee787', '#d2a8ff', '#ff7b72', '#56d4dd', '#f2cc60', '#ff9bce'];
const colorOf = (n) => { if (n.unresolved) return null; const top = n.id.includes('/') ? n.id.split('/')[0] : ''; if (!folderColors.has(top)) folderColors.set(top, PALETTE[folderColors.size % PALETTE.length]); return folderColors.get(top); };
function toggleGraph(force) {
  const box = $('#graph-view');
  const open = force ?? box.classList.contains('hidden');
  if (!open) { box.classList.add('hidden'); graph?.destroy(); graph = null; return; }
  box.classList.remove('hidden'); box.innerHTML = '';
  const st = { filter: '', orphans: S.graphOrphans !== false, unresolved: !!S.graphUnresolved };
  const bar = el('div', { class: 'graph-bar' },
    el('b', { text: '그래프' }),
    el('input', { type: 'search', placeholder: '노트 이름으로 거르기', oninput: (e) => { st.filter = e.target.value; refresh(); } }),
    el('label', {}, el('input', { type: 'checkbox', checked: st.orphans, onchange: (e) => { st.orphans = S.graphOrphans = e.target.checked; saveSettings(S); refresh(); } }), ' 연결 없는 노트'),
    el('label', {}, el('input', { type: 'checkbox', checked: st.unresolved, onchange: (e) => { st.unresolved = S.graphUnresolved = e.target.checked; saveSettings(S); refresh(); } }), ' 없는 노트'),
    el('span', { class: 'spacer' }),
    el('span', { class: 'muted small', id: 'graph-count' }),
    el('button', { class: 'icon-btn', title: '닫기 (Esc · Ctrl+G)', onclick: () => toggleGraph(false) }, '×'));
  const area = el('div', { class: 'graph-area' });
  box.append(bar, area);
  graph = new GraphView(area, { current: cur.path, colorOf, onOpen: (p, nt) => { toggleGraph(false); openPath(p, { newTab: nt }); } });
  const refresh = (keep = true) => { const d = graphData(vault, st); graph.opts.current = cur.path; graph.setData(d.nodes, d.links, keep); $('#graph-count').textContent = `노트 ${d.nodes.filter((n) => !n.unresolved).length} · 링크 ${d.links.length}`; };
  refresh(false);
}
function renderLocalGraph() {
  const host = $('#rpane-graph'); if (!host || host.classList.contains('hidden') || !S.rightOpen) { localGraph?.destroy(); localGraph = null; return; }
  if (!localGraph) {
    host.innerHTML = '';
    const bar = el('div', { class: 'graph-bar small' }, el('span', { class: 'muted small', text: '거리' }),
      selectEl([['1', '1단계'], ['2', '2단계'], ['3', '3단계']], String(S.localDepth || 1), (v) => { S.localDepth = +v; saveSettings(S); renderLocalGraph(); }),
      el('span', { class: 'spacer' }), el('button', { class: 'icon-btn small', title: '전체 그래프 (Ctrl+G)', onclick: () => toggleGraph(true) }, '⤢'));
    const area = el('div', { class: 'graph-area' }); host.append(bar, area);
    localGraph = new GraphView(area, { colorOf, onOpen: (p, nt) => openPath(p, { newTab: nt }) });
  }
  if (!cur.path || !isNote(cur.path)) { localGraph.setData([], []); return; }
  const d = graphData(vault, { center: cur.path, depth: S.localDepth || 1, unresolved: true });
  localGraph.opts.current = cur.path; localGraph.setData(d.nodes, d.links, false);
}

// ---------------- split view (a second reading pane on the right) ----------------
const split = { path: null, back: [] };
async function openSplit(path, opts = {}) {
  if (!path) return;
  const box = $('#split'); box.classList.remove('hidden'); document.body.classList.add('split-open');
  if (split.path && split.path !== path && !opts.noHistory) split.back.push(split.path);
  split.path = path;
  const head = $('#split-title'); head.textContent = label(path);
  $('#split-back').disabled = !split.back.length;
  const v = $('#split-view'); v.innerHTML = ''; v.scrollTop = 0;
  if (IMG.test(path)) { const img = el('img', { class: 'image-view' }); v.append(img); blobUrl(path).then((u) => (img.src = u)); }
  else if (PDF.test(path)) { const b = el('div'); v.append(b); fs.readBytes(path).then((bytes) => renderPdf(b, bytes, {})); }
  else if (isNote(path)) {
    const n = vault.notes.get(path); const text = n ? n.text : await fs.read(path);
    renderNote(v, text, { path, resolve: (t, from) => vault.resolve(t, from) });
    hydrate(v, 0);
    if (opts.sub) { const l = headingLine(text, opts.sub); const t = l != null && [...v.querySelectorAll('[data-line]')].filter((x) => +x.dataset.line <= l).pop(); if (t) t.scrollIntoView({ block: 'start' }); }
  } else { fs.openExternal(path); }
  S.splitPath = path; saveSettings(S);
}
function closeSplit() { $('#split').classList.add('hidden'); document.body.classList.remove('split-open'); split.path = null; split.back = []; S.splitPath = null; saveSettings(S); }
function setupSplit() {
  $('#split-close').onclick = closeSplit;
  $('#split-back').onclick = () => { const p = split.back.pop(); if (p) openSplit(p, { noHistory: true }); };
  $('#split-edit').onclick = () => { const p = split.path; if (p) openPath(p, { newTab: true, mode: 'edit' }); };
  $('#split-swap').onclick = async () => { const p = split.path, q = cur.path; if (!p) return; if (q) openSplit(q, { noHistory: true }); await openPath(p); };
  const v = $('#split-view');
  v.addEventListener('click', (e) => {
    const a = e.target.closest('a.internal-link, a.tag, a.external-link'); if (!a) return;
    e.preventDefault(); e.stopPropagation();
    if (a.classList.contains('tag')) return showSearch('tag:' + a.dataset.tag);
    if (a.dataset.external) return openExternalUrl(a.dataset.external);
    if (a.dataset.href) return (e.ctrlKey || e.metaKey) ? openPath(a.dataset.href, { newTab: true }) : openSplit(a.dataset.href, { sub: a.dataset.sub || null });
    if (a.dataset.target) createFromLink(a.dataset.target, false);
  }, true);
  setupHover(v);
}

// ---------------- daily notes & templates ----------------
function templateFolder() {
  if (S.templateFolder != null) return S.templateFolder.replace(/^\/+|\/+$/g, '');
  const dirs = [...vault.entries.values()].filter((e) => e.dir).map((e) => e.path);
  return dirs.find((d) => /(템플릿|templates?)$/i.test(baseName(d))) || '90_Systems/템플릿';
}
function templateNotes() { const f = templateFolder(); return vault.noteList().filter((p) => (f ? p.startsWith(f + '/') : !p.includes('/'))).sort((a, b) => a.localeCompare(b, 'ko')); }
async function insertTemplate() {
  if (!cur.path || !isNote(cur.path)) return toast('먼저 노트를 열어주세요');
  const items = templateNotes().map((p) => ({ label: stem(p), sub: p, path: p }));
  if (!items.length) return toast(`「${templateFolder() || '볼트 맨 위'}」 폴더에 템플릿 노트를 넣으면 여기서 골라 넣을 수 있어요 (설정에서 폴더 변경)`, 5000);
  palette({ placeholder: '넣을 템플릿 고르기 · ' + (templateFolder() || '볼트 맨 위'), items, onPick: (it) => {
    let t = fillTemplate(vault.notes.get(it.path)?.text || '', stem(cur.path));
    if (tabs[active]?.mode !== 'edit') setMode('edit');
    // a template's properties merge into the top of an empty note; otherwise text goes in at the cursor
    if (!editor.value.trim()) { editor.set(t, { keepHistory: true }); editor.view.dispatch({ selection: { anchor: t.length } }); cur.dirty = true; saveSoon(); }
    else { if (/^---\r?\n/.test(t)) t = splitFrontmatter(t).body; editor.insertAtCursor(t); }
  } });
}
async function openDaily(offset = 0) {
  if (!vault) return;
  const d = new Date(); d.setDate(d.getDate() + offset);
  const name = formatDate(S.dailyFormat || 'YYYY-MM-DD', d);
  const folder = (S.dailyFolder ?? '').replace(/^\/+|\/+$/g, '');
  const path = (folder ? folder + '/' : '') + name + '.md';
  if (!vault.exists(path)) {
    let text = '';
    if (S.dailyTemplate) { const tp = vault.resolve(S.dailyTemplate, ''); if (tp) text = fillTemplate(vault.notes.get(tp)?.text || '', name, d); }
    await vault.write(path, text); renderTree();
  }
  openPath(path, { mode: vault.notes.get(path)?.text ? undefined : 'edit' });
}

// ---------------- bookmarks (same file Obsidian uses: .obsidian/bookmarks.json) ----------------
let bookmarks = { items: [] }, bmSeen;
const BM = '.obsidian/bookmarks.json';
const bmParse = (t) => { const b = JSON.parse(t); return Array.isArray(b.items) ? b : { ...b, items: [] }; };
const bmStrip = (items, p) => items.filter((i) => !(i.type === 'file' && i.path === p)).map((i) => (i.type === 'group' ? { ...i, items: bmStrip(i.items || [], p) } : i));
/** S.pinOps: pins changed on the phone that the shared file does not have yet */
function bmApply() {
  for (const o of S.pinOps || []) {
    if (!o.on) bookmarks.items = bmStrip(bookmarks.items, o.path);
    else if (!bmHas(o.path)) bookmarks.items.push({ type: 'file', ctime: o.time, path: o.path });
  }
}
async function loadBookmarks() {
  if (fs.kind === 'drive') {
    try { const m = fs.map.get(BM)?.mtime; bookmarks = m ? bmParse(await fs.read(BM)) : { items: [] }; bmSeen = m; } catch { /* keep what is shown */ }
    if (S.pinOps?.length) { bmApply(); await syncPins(); }
  } else {
    try { bookmarks = bmParse(await fs.read(BM)); }
    catch { bookmarks = S.bookmarks ? { items: S.bookmarks } : { items: [] }; }
  }
  renderBookmarks();
  if (!cur.path && vault) showEmpty();
}
/** phone: put the pin changes on top of the newest shared file, so bookmarks made on the PC are never lost */
async function syncPins() {
  const ops = [...S.pinOps];
  try {
    const st = await fs.stat(BM, { strict: true });
    bookmarks = st ? bmParse(await fs.read(BM)) : { items: [] };
    bmApply();
    await fs.write(BM, JSON.stringify(bookmarks, null, 2), st?.mtime);
    S.pinOps = S.pinOps.filter((o) => !ops.includes(o)); saveSettings(S);
  } catch { /* no connection: tried again later */ }
}
async function saveBookmarks() {
  try { await fs.write(BM, JSON.stringify(bookmarks, null, 2)); } catch { S.bookmarks = bookmarks.items; saveSettings(S); }
  renderBookmarks();
}
const bmHas = (p) => { const walk = (items) => items.some((i) => (i.type === 'file' && i.path === p) || (i.type === 'group' && walk(i.items || []))); return walk(bookmarks.items); };
async function toggleBookmark(p = cur.path) {
  if (!p) return;
  if (fs.kind === 'drive') {
    const on = !bmHas(p);
    S.pinOps = [...(S.pinOps || []).filter((o) => o.path !== p), { path: p, on, time: Date.now() }]; saveSettings(S);
    bmApply(); renderBookmarks(); renderTabs(); if (!cur.path) showEmpty();
    toast(on ? '첫 화면에 고정했어요' : '고정을 풀었어요');
    await syncPins(); renderBookmarks(); return;
  }
  if (bmHas(p)) { bookmarks.items = bmStrip(bookmarks.items, p); toast('북마크에서 뺐어요'); }
  else { bookmarks.items.push({ type: vault.entries.get(p)?.dir ? 'folder' : 'file', ctime: Date.now(), path: p }); toast('북마크했어요'); }
  await saveBookmarks(); renderTabs(); if (!cur.path) showEmpty();
}
function renderBookmarks() {
  const box = $('#bookmark-list'); if (!box) return; box.innerHTML = '';
  if (!bookmarks.items.length) box.append(el('div', { class: 'muted small pad', text: '북마크가 없어요. ' + (mobile ? '노트를 열고 위쪽 ☆를 눌러요' : '노트에서 Ctrl+P → "북마크"로 추가해요') }));
  const draw = (items, depth) => {
    for (const it of items) {
      const pad = `padding-left:${12 + depth * 14}px`;
      if (it.type === 'group') { box.append(el('div', { class: 'tree-row dir', style: pad }, '▾ ' + (it.title || '그룹'))); draw(it.items || [], depth + 1); continue; }
      const name = it.title || (it.type === 'search' ? '🔍 ' + it.query : it.path ? label(it.path) : '?');
      const row = el('div', { class: 'tree-row file', style: pad, title: it.path || it.query || '' }, el('span', { class: 'tree-name', text: (it.type === 'folder' ? '📁 ' : '') + name }));
      row.onclick = (e) => {
        if (it.type === 'search') return showSearch(it.query);
        if (it.type === 'folder') { switchLeft('files'); S.expanded = [...new Set([...S.expanded, it.path])]; renderTree(); return; }
        if (it.path) openPath(it.path, { newTab: e.ctrlKey, sub: it.subpath ? it.subpath.replace(/^#/, '') : null });
      };
      row.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); contextMenu(e.clientX, e.clientY, [{ label: '북마크에서 빼기', fn: async () => { if (fs.kind === 'drive' && it.type === 'file') return toggleBookmark(it.path); const strip = (xs) => xs.filter((x) => x !== it).map((x) => (x.type === 'group' ? { ...x, items: strip(x.items || []) } : x)); bookmarks.items = strip(bookmarks.items); await saveBookmarks(); } }]); };
      box.append(row);
    }
  };
  draw(bookmarks.items, 0);
}

// ---------------- properties editor ----------------
async function editProperties() {
  if (!cur.path || !isNote(cur.path)) return;
  const text = tabs[active]?.mode === 'edit' ? editor.value : cur.text;
  const { fm, body } = splitFrontmatter(text);
  const rows = [];
  const list = el('div', { class: 'prop-edit' });
  const addRow = (k = '', v = '') => {
    const val = Array.isArray(v) ? v.map((x) => (x instanceof Date ? x.toISOString().slice(0, 10) : String(x))).join(', ') : v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    const r = { list: Array.isArray(v), k: el('input', { value: k, placeholder: '이름' }), v: el('input', { value: val, placeholder: Array.isArray(v) ? '쉼표로 나눠 여러 개' : '값' }) };
    const row = el('div', { class: 'prop-edit-row' }, r.k, r.v, el('label', { class: 'small muted', title: '여러 값(목록)' }, (r.chk = el('input', { type: 'checkbox', checked: r.list })), '목록'), el('button', { class: 'icon-btn small', title: '빼기', onclick: () => { row.remove(); r.gone = true; } }, '×'));
    rows.push(r); list.append(row);
  };
  for (const [k, v] of Object.entries(fm || {})) addRow(k, v);
  if (!fm) { addRow('aliases', []); addRow('tags', []); }
  const body2 = el('div', {}, list, el('button', { onclick: () => addRow() }, '＋ 속성 추가'), el('p', { class: 'muted small', text: '링크는 "[[노트]]"처럼 적어요. 날짜는 2026-12-16 형식.' }));
  const ok = await modal({ title: '속성 편집', body: body2, wide: true, buttons: [{ label: '취소', value: false }, { label: '저장', value: true, primary: true }] });
  if (!ok) return;
  const obj = {};
  for (const r of rows) {
    if (r.gone) continue; const k = r.k.value.trim(); if (!k) continue;
    const raw = r.v.value.trim();
    if (r.chk.checked) obj[k] = raw ? raw.split(/\s*,\s*/).filter(Boolean) : [];
    else obj[k] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
  }
  const y = dumpYaml(obj);
  const next = (y ? '---\n' + y + '\n---\n' : '') + body.replace(/^\n+/, y ? '\n' : '');
  if (fm) snapshot(cur.path, text, { force: true });
  cur.text = next; editor.set(next, { keepHistory: tabs[active]?.mode === 'edit' }); editor._path = cur.path; cur.dirty = true;
  await saveNow(); refreshView(true);
}

// small YAML writer in the style Obsidian writes: lists as "  - item", quotes only when needed
function dumpYaml(obj) {
  const q = (v) => {
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    v = String(v);
    const plainOk = v !== '' && !/^\s|\s$/.test(v) && !/^[-?:,[\]{}#&*!|>'"%@`]/.test(v) && !/: |\s#|:$/.test(v) && !/^(true|false|null|~|yes|no|on|off)$/i.test(v) && !/^-?\d+(\.\d+)?$/.test(v);
    return plainOk ? v : '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  };
  const lines = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = /^[\w가-힣 ._-]+$/.test(k) && !/^\s|\s$/.test(k) ? k : q(k);
    if (Array.isArray(v)) { if (!v.length) lines.push(key + ': []'); else { lines.push(key + ':'); for (const x of v) lines.push('  - ' + q(x)); } }
    else lines.push(key + ': ' + q(v));
  }
  return lines.join('\n');
}

// ---------------- file list sorting ----------------
const SORTS = [['name', '이름 (가나다)'], ['name-desc', '이름 (역순)'], ['mtime', '수정 (최근 먼저)'], ['mtime-asc', '수정 (오래된 먼저)']];
function sortFiles(files) {
  const by = S.sort || 'name'; const mt = (p) => vault.entries.get(p)?.mtime || 0;
  const name = (a, b) => baseName(a).localeCompare(baseName(b), 'ko', { numeric: true });
  if (by === 'name-desc') return files.sort((a, b) => name(b, a));
  if (by === 'mtime') return files.sort((a, b) => mt(b) - mt(a));
  if (by === 'mtime-asc') return files.sort((a, b) => mt(a) - mt(b));
  return files.sort(name);
}
function sortMenu(e) { contextMenu(e.clientX, e.clientY, SORTS.map(([k, l]) => ({ label: (S.sort || 'name') === k ? '✓ ' + l : '   ' + l, fn: () => { S.sort = k; saveSettings(S); renderTree(); } }))); }

// ---------------- wiring ----------------
function bindUI() {
  $('#btn-left').onclick = () => { S.leftOpen = !S.leftOpen; applyLayout(); };
  $('#btn-right').onclick = () => { S.rightOpen = !S.rightOpen; applyLayout(); };
  $('#btn-back').onclick = goBack; $('#btn-fwd').onclick = goFwd;
  $('#btn-mode').onclick = toggleMode;
  $('#btn-new').onclick = () => newNote();
  $('#btn-newdir').onclick = () => newFolder(cur.path ? dirName(cur.path) : '');
  $('#btn-settings').onclick = openSettings;
  $('#btn-collapse').onclick = collapseAll;
  $('#btn-sort').onclick = (e) => sortMenu(e);
  $('#btn-daily').onclick = () => openDaily(0);
  $('#btn-graph').onclick = () => toggleGraph();
  setupSplit();
  $('#viewer').addEventListener('click', (e) => { if (e.target.closest('.properties') && !e.target.closest('a')) editProperties(); });
  $('#btn-reveal').onclick = revealActive;
  $$('#left .side-tabs [data-pane]').forEach((b) => (b.onclick = () => { switchLeft(b.dataset.pane); if (b.dataset.pane === 'search') $('#search-input').focus(); }));
  $$('#right .side-tabs [data-rpane]').forEach((b) => (b.onclick = () => { switchRight(b.dataset.rpane); renderLocalGraph(); }));
  switchRight(S.rightPane || 'backlinks');
  $('#search-input').addEventListener('input', runSearch);
  const v = $('#viewer');
  v.addEventListener('click', onViewerClick);
  v.addEventListener('auxclick', (e) => { if (e.button === 1) onViewerClick(e); });
  v.addEventListener('dblclick', (e) => {
    if (e.target.closest('a, input, img')) return;
    const n = e.target.closest('[data-line]'); window.getSelection()?.removeAllRanges();
    setMode('edit', { line: n ? +n.dataset.line : topVisibleLine() }); renderTabs();
  });
  setupHover(v); setupHover($('#right'));
  $('#right').addEventListener('click', (e) => { if (e.target.closest('a.internal-link')) onViewerClick(e); });
  setupTreeEvents();
  const title = $('#doc-title');
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); title.blur(); if (tabs[active]?.mode === 'edit') editor.focus(); } if (e.key === 'Escape') { title.value = stem(cur.path || ''); title.blur(); } });
  title.addEventListener('blur', renameFromTitle);
  document.addEventListener('keydown', onKey);
  window.addEventListener('mouseup', (e) => { if (e.button === 3) { e.preventDefault(); goBack(); } if (e.button === 4) { e.preventDefault(); goFwd(); } });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!S.theme) applyTheme(); });
  if (kind === 'narrow' && S.leftOpen && S.rightOpen) { S.rightOpen = false; applyLayout(); }
  window.addEventListener('resize', () => { const k = screenKind(); if (k === kind) return; if (k === 'narrow') { S.leftOpen = false; S.rightOpen = false; } applyLayout(); renderMobileBar(); });
  // resizable side panels
  for (const side of ['left', 'right']) {
    const pane = $('#' + side); const grip = el('div', { class: 'grip grip-' + side }); pane.append(grip);
    if (S[side + 'Width']) pane.style.width = S[side + 'Width'] + 'px';
    grip.onpointerdown = (e) => {
      grip.setPointerCapture(e.pointerId); const x0 = e.clientX, w0 = pane.offsetWidth;
      grip.onpointermove = (ev) => { const w = Math.max(180, Math.min(560, side === 'left' ? w0 + ev.clientX - x0 : w0 - (ev.clientX - x0))); pane.style.width = w + 'px'; S[side + 'Width'] = w; };
      grip.onpointerup = () => { grip.onpointermove = null; saveSettings(S); };
    };
  }
  // narrow screens: tap outside closes the drawers
  $('#center').addEventListener('click', closeDrawers);
}

function onKey(e) {
  if (!$('#overlay').classList.contains('hidden')) return;
  const mod = e.ctrlKey || e.metaKey; const k = e.key.toLowerCase();
  const inEditor = e.target.closest?.('.cm-editor');
  if (mod && !e.shiftKey && k === 'o') { e.preventDefault(); quickOpen(); }
  else if (mod && !e.shiftKey && k === 'p') { e.preventDefault(); commandPalette(); }
  else if (mod && !e.shiftKey && k === 'n') { e.preventDefault(); newNote(); }
  else if (mod && !e.shiftKey && k === 'e') { e.preventDefault(); toggleMode(); }
  else if (mod && e.shiftKey && k === 'f') { e.preventDefault(); showSearch(); }
  else if (mod && e.shiftKey && k === 't') { e.preventDefault(); reopenTab(); }
  else if (mod && k === 'w') { e.preventDefault(); if (active >= 0) closeTab(active); }
  else if (mod && !e.shiftKey && k === 'f' && !inEditor) { e.preventDefault(); findInNote(); }
  else if (mod && !e.shiftKey && k === 'h' && !inEditor) { e.preventDefault(); if (cur.path && tabs[active]?.mode !== 'edit') { setMode('edit'); renderTabs(); } setTimeout(() => editor.openSearch(), 30); }
  else if (mod && e.key === ',') { e.preventDefault(); openSettings(); }
  else if (mod && !e.shiftKey && k === 'g') { e.preventDefault(); toggleGraph(); }
  else if (e.key === 'Escape' && !$('#graph-view').classList.contains('hidden')) { e.preventDefault(); toggleGraph(false); }
  else if (mod && e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goBack(); }
  else if (mod && e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goFwd(); }
  else if (mod && k === 's') { e.preventDefault(); saveNow(); }
  else if (mod && e.key === 'Tab') { e.preventDefault(); if (tabs.length > 1) leaveCurrent().then(() => showTab((active + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length)); }
  else if (mod && e.key === '\\') { e.preventDefault(); S.leftOpen = !S.leftOpen; applyLayout(); }
  else if (mod && (e.key === '=' || e.key === '+')) { e.preventDefault(); setFont((S.fontSize || 16) + 1); }
  else if (mod && e.key === '-') { e.preventDefault(); setFont((S.fontSize || 16) - 1); }
  else if (mod && e.key === '0') { e.preventDefault(); setFont(16); }
  else if (e.altKey && !mod && e.key === 'ArrowLeft') { e.preventDefault(); goBack(); }
  else if (e.altKey && !mod && e.key === 'ArrowRight') { e.preventDefault(); goFwd(); }
  else if (e.key === 'F2' && cur.path) { e.preventDefault(); renamePath(cur.path); }
  else if (mod && /^[1-9]$/.test(e.key)) { e.preventDefault(); const i = e.key === '9' ? tabs.length - 1 : Math.min(+e.key - 1, tabs.length - 1); if (i >= 0 && i !== active) leaveCurrent().then(() => showTab(i)); }
}

// ---------------- phone & tablet ----------------
let net = { offline: false, needLogin: false, pending: 0 };
function showNet(st) {
  net = st; const b = $('#net');
  const text = st.needLogin ? '로그인 필요' : st.offline ? '오프라인' + (st.pending ? ` · 대기 ${st.pending}` : '') : st.pending ? '올리는 중' : '';
  b.textContent = text; b.classList.toggle('hidden', !text); b.classList.toggle('warn', st.needLogin);
}
async function netInfo() {
  if (net.needLogin) { try { await authorizeAgain(); poll(); } catch (err) { toast(err.message || '로그인하지 못했어요', 5000); } return; }
  toast(net.offline ? (net.pending ? `고친 노트 ${net.pending}개는 휴대폰에 저장돼 있어요. 인터넷에 연결되면 드라이브에 올려요` : '휴대폰에 저장된 노트를 보여주고 있어요') : '드라이브에 올리고 있어요', 4500);
  poll();
}
function renderMobileBar() {
  if (!mobile) return;
  const note = !!cur.path; document.body.classList.toggle('at-home', !note);
  $('#m-title').textContent = note ? label(cur.path) : 'Wave Note';
  const pin = $('#btn-pin'); const on = note && bmHas(cur.path);
  pin.textContent = on ? '★' : '☆'; pin.classList.toggle('on', on); pin.title = on ? '고정 풀기' : '첫 화면에 고정';
  for (const id of ['#btn-pin', '#btn-mode', '#btn-right']) $(id).classList.toggle('hidden', !note);
  $('#btn-back').disabled = !note;
  $('#nav-home').classList.toggle('active', !note);
}
function noteMenu(btn) {
  const b = btn.getBoundingClientRect(); const p = cur.path; const note = p && isNote(p) && !cur.failed;
  contextMenu(b.right, b.bottom, [
    ...(p ? [{ label: bmHas(p) ? '고정 풀기' : '첫 화면에 고정', fn: () => toggleBookmark(p) }] : []),
    ...(note ? [
      { label: '이 노트에서 찾기', fn: findInNote },
      { label: '백링크 · 개요', fn: () => { S.rightOpen = true; applyLayout(); renderLocalGraph(); } },
      { label: '속성 편집', fn: editProperties }, { label: '템플릿 넣기', fn: insertTemplate },
      { label: '링크 복사 [[ ]]', fn: () => navigator.clipboard?.writeText('[[' + stem(p) + ']]').then(() => toast('복사했어요')) },
      { label: '이전 버전 보기', fn: fileRecovery }] : []),
    ...(p ? [{ label: '이름 바꾸기', fn: () => renamePath(p) }, { label: '옮기기…', fn: () => movePath(p) }, { label: '삭제', danger: true, fn: () => deletePath(p) }, '-'] : []),
    { label: '오늘 데일리 노트', fn: () => openDaily(0) }, { label: '그래프 보기', fn: () => toggleGraph(true) },
    { label: '설정', fn: openSettings },
  ]);
}
function setupMobile() {
  const act = { home: goHome, files: () => drawer('files'), search: () => { if (S.leftOpen && $('#pane-search').classList.contains('hidden') === false && kind === 'narrow') closeDrawers(); else showSearch(''); }, new: () => newNote(), more: (b) => noteMenu(b) };
  const drawer = (pane) => { const same = S.leftOpen && !$('#pane-' + pane).classList.contains('hidden'); switchLeft(pane); S.leftOpen = !same; applyLayout(); };
  $$('[data-act]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); act[b.dataset.act](b); }));
  $('#btn-pin').onclick = () => toggleBookmark();
  $('#btn-back').onclick = () => window.__waveBack();
  $('#net').onclick = netInfo;
  // editing row above the keyboard (keeps the keyboard open)
  const key = (t) => editor.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: t, code: 'Key' + t.toUpperCase(), ctrlKey: true, bubbles: true, cancelable: true }));
  const linePrefix = (pre) => {
    const v = editor.view; const l = v.state.doc.lineAt(v.state.selection.main.head);
    const has = l.text.startsWith(pre);
    v.dispatch({ changes: has ? { from: l.from, to: l.from + pre.length } : { from: l.from, insert: pre } });
  };
  const edit = {
    link: () => { const v = editor.view; const r = v.state.selection.main; const t = v.state.sliceDoc(r.from, r.to); v.dispatch({ changes: { from: r.from, to: r.to, insert: '[[' + t + ']]' }, selection: { anchor: r.from + 2 + t.length } }); },
    check: () => key('l'), bullet: () => linePrefix('- '), head: () => linePrefix('## '), bold: () => key('b'), undo: () => key('z'),
  };
  $$('[data-edit]').forEach((b) => { b.addEventListener('pointerdown', (e) => e.preventDefault()); b.addEventListener('mousedown', (e) => e.preventDefault()); b.onclick = () => { if (b.dataset.edit === 'done') { editor.view.contentDOM.blur(); toggleMode(); } else { edit[b.dataset.edit](); editor.focus(); } }; });
  window.addEventListener('waveShared', receiveShared);
  renderMobileBar();
}
/** Android's back button or gesture. false → nothing left to close, the app goes to the background */
window.__waveBack = () => {
  const menu = $('.ctx-menu'); if (menu) { menu.remove(); return true; }
  const ov = $('#overlay'); if (!ov.classList.contains('hidden')) { ov.onclick?.({ target: ov }); return true; }
  if (!$('#graph-view').classList.contains('hidden')) { toggleGraph(false); return true; }
  if (closeDrawers()) return true;
  if (split.path) { closeSplit(); return true; }
  if (findState) { closeFind(); return true; }
  if (!cur.path) return false;
  if (tabs[active]?.mode === 'edit') { toggleMode(); return true; }
  if (tabs[active]?.back.length) goBack(); else goHome();
  return true;
};
/** text shared from another app (for example a Claude answer) becomes a new note */
let receiving = false;
async function receiveShared() {
  if (!isNative || !vault || receiving) return;
  receiving = true;
  try {
    const got = await takeShared(); const text = got?.text?.trim(); if (!text) return;
    const first = (got.title || text.split('\n').find((l) => l.trim()) || '').replace(/^#+\s*/, '').replace(/[\\/:*?"<>|#^[\]*`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50);
    const dirs = [...vault.entries.values()].filter((e) => e.dir).map((e) => e.path).sort((a, b) => a.localeCompare(b, 'ko'));
    let folder = dirs.includes(S.shareFolder) ? S.shareFolder : dirs.find((d) => /inbox/i.test(d) && !d.includes('/')) || '';
    const name = el('input', { class: 'modal-input', value: first || '공유한 노트' });
    const ok = await modal({ title: '새 노트로 저장', wide: true, body: el('div', {}, name,
      el('div', { class: 'set-row' }, el('b', { text: '폴더' }), selectEl([['', '볼트 맨 위'], ...dirs.map((d) => [d, d])], folder, (v) => { folder = v; })),
      el('p', { class: 'muted small', text: text.slice(0, 200) })), buttons: [{ label: '취소', value: false }, { label: '저장', value: true, primary: true }] });
    if (!ok) return;
    const title = name.value.replace(/[\\/:*?"<>|]/g, ' ').trim() || '공유한 노트';
    const p = uniquePath(folder, title);
    await vault.queue(p, text + '\n'); S.shareFolder = folder; saveSettings(S); renderTree(); uploadSoon();
    await openPath(p); toast('노트로 저장했어요');
  } catch (err) { toast('저장하지 못했어요: ' + (err.message || err), 5000); } finally { receiving = false; }
}

function setStatus(s) { $('#status-left').textContent = s; }

boot().catch((err) => { console.error(err); toast('시작하지 못했어요: ' + (err.message || err), 8000); });
if (isTauri || isNative) { setTimeout(() => checkUpdate(false), 8000); setInterval(() => checkUpdate(false), 60 * 60 * 1000); }

// for tests
window.__wave = { get vault() { return vault; }, get cur() { return cur; }, get tabs() { return tabs; }, openPath, toggleMode, saveNow, poll, doRename, openVault, newNote, get fs() { return fs; } };
