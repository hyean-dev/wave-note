// Wave Note — a light Obsidian-style notes app over a plain folder of .md files.
import { TauriFS, BrowserFS, MemFS, isTauri, hasFSA, loadSettings, saveSettings } from './fs.js';
import { Vault, isNote, stem, baseName, dirName, splitFrontmatter } from './vault.js';
import { renderNote, renderSection, esc } from './render.js';
import { createEditor } from './editor.js';
import { isNative, DriveFS, signIn, folderChildren, findFolders, openUrlNative } from './drive.js';

export const APP_VERSION = '0.2.0';
const REMOTE = 'https://hyean-dev.github.io/wave-note/';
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

let S = {};            // settings (persisted)
let fs = null, vault = null, editor = null;
const tabs = [];       // { path, mode, back: [], fwd: [], scroll: 0 }
let active = -1;
const cur = { path: null, text: '', mtime: 0, dirty: false, conflict: false };
const blobCache = new Map();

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
  applyTheme(); applyLayout();
  bindUI();
  editor = createEditor($('#editor-host'), {
    fontSize: S.fontSize || 16,
    onChange: () => { if (!cur.path) return; cur.dirty = true; renderTabs(); setStatus('편집 중…'); saveSoon(); },
    onSave: () => saveNow(),
    onOpenLink: (l, newTab) => typeof l === 'string' ? openLinkText(l, newTab) : openUrlOrRel(l.url, newTab),
    getTargets: () => vault ? vault.linkTargets() : [],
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
  else if (isNative) box.append(el('button', { class: 'primary', onclick: pickVault }, '구글 드라이브에서 볼트 고르기'));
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
  if (tabs.length) { active = Math.min(S.active || 0, tabs.length - 1); await showTab(active); }
  else showEmpty();
  startPolling();
}

// ---------------- polling for changes made elsewhere (Drive sync, Claude) ----------------
let pollTimer = null, polling = false;
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(poll, fs?.kind === 'drive' ? 12000 : 3000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  window.addEventListener('focus', poll);
}
async function poll() {
  if (!vault || polling || document.hidden) return;
  polling = true;
  try {
    const r = await vault.refresh();
    if (!r || (!r.changed.length && !r.added.length && !r.removed.length)) return;
    renderTree(); renderTags();
    if (cur.path && r.removed.includes(cur.path)) { showBanner('이 노트가 다른 곳에서 삭제되거나 옮겨졌어요.', [{ label: '닫기', fn: () => closeTab(active) }]); return; }
    if (cur.path && r.changed.includes(cur.path)) {
      const n = vault.notes.get(cur.path);
      if (n && n.text !== cur.text) {
        if (!cur.dirty) { cur.text = n.text; cur.mtime = n.mtime; refreshView(true); toast('다른 곳에서 바뀐 내용을 불러왔어요'); }
        else conflict(n);
      } else if (n) cur.mtime = n.mtime;
    }
    renderSide();
  } finally { polling = false; }
}

function conflict(n) {
  cur.conflict = true;
  showBanner('이 노트가 다른 곳(다른 PC·Claude)에서도 바뀌었어요. 어느 쪽을 남길까요?', [
    { label: '저쪽 내용 불러오기 (내 변경 버림)', fn: () => { cur.text = n.text; cur.mtime = n.mtime; cur.dirty = false; cur.conflict = false; hideBanner(); refreshView(true); renderTabs(); } },
    { label: '내 내용으로 덮어쓰기', fn: async () => { cur.conflict = false; hideBanner(); await saveNow(true); } },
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
async function saveNow(force = false) {
  saveSoon.cancel();
  if (!cur.path || !cur.dirty || !isNote(cur.path)) return true;
  if (cur.conflict && !force) return false;
  const text = editor.value;
  try {
    if (!force) {
      const st = await fs.stat(cur.path);
      if (st && cur.mtime && st.mtime !== cur.mtime) {
        const disk = await fs.read(cur.path);
        if (disk !== cur.text && disk !== text) { await vault.refresh(); conflict(vault.notes.get(cur.path) || { text: disk, mtime: st.mtime }); return false; }
      }
    }
    const path = cur.path;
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
  cur.path = null; cur.text = ''; cur.dirty = false;
  $('#reader').classList.add('hidden'); $('#editor-host').classList.add('hidden'); $('#doc-title-row').classList.add('hidden');
  const e = $('#empty'); e.classList.remove('hidden');
  e.innerHTML = '';
  const rec = (S.recent || []).filter((p) => vault?.exists(p)).slice(0, 10);
  e.append(el('div', { class: 'empty-box' }, el('h2', { text: 'Wave Note' }),
    el('p', { class: 'muted', text: 'Ctrl+O 빠른 열기 · Ctrl+N 새 노트 · Ctrl+Shift+F 검색' }),
    rec.length ? el('div', { class: 'recent' }, el('div', { class: 'muted small', text: '최근 노트' }), rec.map((p) => el('a', { class: 'internal-link', onclick: () => openPath(p) }, stem(p)))) : null));
  renderTabs(); renderSide(); highlightTree();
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
  if (!isNote(path) && !IMG.test(path)) { try { await fs.openExternal(path); } catch (err) { toast('열지 못했어요: ' + (err.message || err)); } return; }
  if (cur.path === path && !opts.newTab && active >= 0) { if (opts.line != null || opts.sub) jumpTo(opts); return; }
  await leaveCurrent();
  if (opts.newTab || active < 0) {
    const existing = opts.newTab ? -1 : tabs.findIndex((t) => t.path === path);
    if (existing >= 0) active = existing;
    else { tabs.splice(active + 1, 0, { path, mode: opts.mode || S.mode || 'read', back: [], fwd: [], scroll: 0 }); active = active + 1; }
  } else {
    const t = tabs[active];
    if (!opts.noHistory && t.path !== path) { t.back.push({ path: t.path, scroll: t.scroll }); t.fwd = []; }
    t.path = path; t.scroll = 0; if (opts.mode) t.mode = opts.mode;
  }
  await loadInto(path, { mode: tabs[active].mode, ...opts });
  S.recent = [path, ...(S.recent || []).filter((p) => p !== path)].slice(0, 30);
  renderTabs(); persistTabs();
}

async function loadInto(path, { mode = 'read', line = null, sub = null, scroll = 0, noFocus = false } = {}) {
  hideBanner(); cur.conflict = false; closeFind();
  $('#empty').classList.add('hidden'); $('#doc-title-row').classList.remove('hidden');
  cur.path = path; cur.dirty = false;
  if (IMG.test(path)) {
    cur.text = ''; cur.mtime = 0;
    $('#editor-host').classList.add('hidden');
    placeTitle(false); $('#reader').classList.remove('hidden'); const v = $('#viewer'); v.innerHTML = '';
    const img = el('img', { class: 'image-view', alt: baseName(path) }); v.append(img);
    blobUrl(path).then((u) => { img.src = u; });
    $('#doc-title').value = baseName(path);
    renderSide(); highlightTree(); return;
  }
  const n = vault.notes.get(path);
  if (n) { cur.text = n.text; cur.mtime = n.mtime; }
  else { try { cur.text = await fs.read(path); cur.mtime = (await fs.stat(path))?.mtime || 0; } catch (err) { cur.text = ''; toast('읽지 못했어요: ' + err.message); } }
  $('#doc-title').value = stem(path);
  setMode(mode, { line, sub, scroll, noFocus });
  renderSide(); highlightTree();
  if (innerWidth <= 800 && (S.leftOpen || S.rightOpen)) { S.leftOpen = false; S.rightOpen = false; applyLayout(); }
}

function setMode(mode, { line = null, sub = null, scroll = null, noFocus = false } = {}) {
  if (findState) closeFind();
  if (active >= 0) tabs[active].mode = mode;
  S.mode = mode; saveSettings(S);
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
  if (!cur.path || IMG.test(cur.path)) return;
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
      el('span', { class: 'tab-name', text: IMG.test(t.path) ? baseName(t.path) : stem(t.path) }),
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
  document.title = cur.path ? (IMG.test(cur.path) ? baseName(cur.path) : stem(cur.path)) + ' - Wave Note' : 'Wave Note';
}

// ---------------- reading view ----------------
const env = () => ({ path: cur.path, resolve: (t, from) => vault.resolve(t, from) });
function renderView() {
  const v = $('#viewer');
  renderNote(v, cur.text, env());
  hydrate(v, 0);
}
function hydrate(root, depth) {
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
      const row = el('div', { class: 'tree-row dir' + (open ? ' open' : ''), style: `padding-left:${8 + depth * 14}px`, 'data-path': d.path, draggable: 'true' },
        el('span', { class: 'caret' }, open ? '▾' : '▸'), el('span', { class: 'tree-name', text: d.name }));
      row.onclick = () => { if (exp.has(d.path)) exp.delete(d.path); else exp.add(d.path); S.expanded = [...exp]; saveSettings(S); renderTree(); };
      parent.append(row);
      if (open) draw(d, depth + 1, parent);
    }
    const files = node.files.slice().sort((a, b) => baseName(a).localeCompare(baseName(b), 'ko', { numeric: true }));
    for (const f of files) {
      const note = isNote(f);
      const row = el('div', { class: 'tree-row file' + (note ? '' : ' other'), style: `padding-left:${22 + depth * 14}px`, 'data-path': f, draggable: 'true', title: f },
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
      if (!isDir && isNote(path)) items.push({ label: '링크 복사 [[ ]]', fn: () => navigator.clipboard?.writeText('[[' + stem(path) + ']]').then(() => toast('복사했어요')) });
      items.push('-', { label: '삭제 (볼트 .trash로)', danger: true, fn: () => deletePath(path) });
    }
    contextMenu(e.clientX, e.clientY, items);
  });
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

function contextMenu(x, y, items) {
  $('.ctx-menu')?.remove();
  const m = el('div', { class: 'ctx-menu' }, items.map((it) => it === '-' ? el('div', { class: 'ctx-sep' }) : el('div', { class: 'ctx-item' + (it.danger ? ' danger' : ''), onclick: () => { m.remove(); it.fn(); } }, it.label)));
  document.body.append(m);
  m.style.left = Math.min(x, innerWidth - m.offsetWidth - 8) + 'px'; m.style.top = Math.min(y, innerHeight - m.offsetHeight - 8) + 'px';
  setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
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
  renderTree();
  await openPath(p, { mode: 'edit', noFocus: true });
  const t = $('#doc-title'); t.focus(); t.select();
}
async function newFolder(folder = '') {
  const name = await ask('새 폴더 이름', '', '폴더 이름'); if (!name) return;
  if (BAD.test(name)) return toast('폴더 이름에 \\ / : * ? " < > | 는 쓸 수 없어요');
  const p = (folder ? folder + '/' : '') + name.trim();
  if (vault.exists(p)) return toast('같은 이름이 있어요');
  await vault.mkdir(p);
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
    S.recent = (S.recent || []).map(map);
    if (cur.path) cur.path = map(cur.path);
    if (cur.path && vault.notes.get(cur.path)) { cur.text = vault.notes.get(cur.path).text; cur.mtime = vault.notes.get(cur.path).mtime; }
    renderTree(); renderTabs(); persistTabs();
    if (cur.path) { $('#doc-title').value = IMG.test(cur.path) ? baseName(cur.path) : stem(cur.path); refreshView(true); renderSide(); }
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
  const t = $('#doc-title'); if (!cur.path) return;
  const isImg = IMG.test(cur.path);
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
  for (const [t, ps] of tags) box.append(el('div', { class: 'tag-row', onclick: () => showSearch('tag:' + t) }, el('span', { class: 'tag' }, '#' + t), el('span', { class: 'muted small' }, String(ps.length))));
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
    item.onclick = (e) => openPath(r.path, { newTab: e.ctrlKey });
    for (const sn of r.snippets) item.append(el('div', { class: 'side-ctx', html: mark(sn.text), onclick: (e) => { e.stopPropagation(); openPath(r.path, { line: sn.line, newTab: e.ctrlKey }); } }));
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
  { label: '단축키 목록', fn: showShortcuts },
  { label: '닫은 탭 다시 열기', key: 'Ctrl+Shift+T', fn: reopenTab },
  { label: '지금 노트에서 찾기', key: 'Ctrl+F', fn: () => findInNote() },
  { label: '파일 목록 모두 접기', fn: collapseAll },
  { label: '파일 목록에서 지금 노트 보기', fn: revealActive },
  { label: '업데이트 확인', fn: () => checkUpdate(true) },
];
const SHORTCUTS = [
  ['파일·이동', [['Ctrl+O', '빠른 열기'], ['Ctrl+P', '명령 목록'], ['Ctrl+N', '새 노트'], ['F2', '이름 바꾸기'], ['Ctrl+Shift+F', '전체 검색'], ['Ctrl+F', '지금 노트에서 찾기'], ['Ctrl+H', '찾아 바꾸기 (편집)'], ['Ctrl+E', '읽기 ↔ 편집'], ['Ctrl+Alt+← / →', '뒤로 / 앞으로 (Alt+← / → 도 됨)'], ['Ctrl+,', '설정']]],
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
  document.documentElement.style.setProperty('--font-size', (S.fontSize || 16) + 'px');
}
function applyLayout() {
  if (S.leftOpen == null) S.leftOpen = innerWidth > 800;
  if (S.rightOpen == null) S.rightOpen = innerWidth > 1200;
  document.body.classList.toggle('left-closed', !S.leftOpen);
  document.body.classList.toggle('right-closed', !S.rightOpen);
  saveSettings(S);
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
async function openSettings() {
  const body = el('div', { class: 'settings' },
    el('div', { class: 'set-row' }, el('div', {}, el('b', { text: '볼트 폴더' }), el('div', { class: 'muted small', text: fs ? (fs.root || fs.name) : '없음' })), el('button', { onclick: () => { $('#overlay').click(); setTimeout(pickVault, 50); } }, '바꾸기')),
    el('div', { class: 'set-row' }, el('b', { text: '테마' }), selectEl([['', '시스템 따라가기'], ['dark', '어둡게'], ['light', '밝게']], S.theme || '', (v) => { S.theme = v || undefined; applyTheme(); saveSettings(S); })),
    el('div', { class: 'set-row' }, el('b', { text: '글자 크기' }), selectEl([12, 13, 14, 15, 16, 17, 18, 20, 22, 24].map((n) => [String(n), n + 'px']), String(S.fontSize || 16), (v) => setFont(+v))),
    el('div', { class: 'set-row' }, el('b', { text: '새 노트 위치' }), selectEl([['here', '지금 노트와 같은 폴더'], ['root', '볼트 맨 위']], S.newNoteFolder || 'here', (v) => { S.newNoteFolder = v; saveSettings(S); })),
    el('div', { class: 'set-row' }, el('b', { text: '처음 열 때 보기' }), selectEl([['read', '읽기 보기'], ['edit', '편집']], S.mode || 'read', (v) => { S.mode = v; saveSettings(S); })),
    el('div', { class: 'set-row' }, el('div', {}, el('b', { text: '버전' }), el('div', { class: 'muted small', text: `Wave Note ${APP_VERSION}${isTauri || isNative ? (/^(tauri\.)?localhost$/.test(location.hostname) ? ' (오프라인 내장판)' : ' (온라인 최신판)') : ''}` })), el('button', { onclick: (e) => checkUpdate(true, e.target) }, '업데이트 확인')),
  );
  await modal({ title: '설정', body, wide: true, buttons: [{ label: '닫기', value: true, primary: true }] });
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
    const j = await (await fetch(REMOTE + 'version.json', { cache: 'no-store' })).json();
    if (verNum(j.version) <= verNum(APP_VERSION)) { if (manual) toast('최신 버전이에요 (' + APP_VERSION + ')'); if (btn) btn.textContent = '최신 버전이에요'; return; }
    const go = manual || await confirmBox(`새 버전 v${j.version}이 있어요`, esc(j.notes || '') + '<br>지금 다시 시작해서 적용할까요?', '다시 시작');
    if (!go) return;
    await saveNow();
    sessionStorage.removeItem('waveFresh'); sessionStorage.removeItem('waveLocal');
    location.href = (isTauri || isNative) && /^(tauri\.)?localhost$/.test(location.hostname) ? REMOTE : location.href.split('#')[0];
  } catch { if (manual) toast('업데이트를 확인하지 못했어요 (오프라인?)'); if (btn) { btn.disabled = false; btn.textContent = '업데이트 확인'; } }
}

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
  $('#btn-reveal').onclick = revealActive;
  $$('#left .side-tabs [data-pane]').forEach((b) => (b.onclick = () => { switchLeft(b.dataset.pane); if (b.dataset.pane === 'search') $('#search-input').focus(); }));
  $$('#right .side-tabs [data-rpane]').forEach((b) => (b.onclick = () => switchRight(b.dataset.rpane)));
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
  let wasNarrow = innerWidth <= 800;
  if (wasNarrow && S.leftOpen && S.rightOpen) { S.rightOpen = false; applyLayout(); }
  window.addEventListener('resize', () => { const n = innerWidth <= 800; if (n && !wasNarrow) { S.leftOpen = false; S.rightOpen = false; applyLayout(); } wasNarrow = n; });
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
  $('#center').addEventListener('click', () => { if (innerWidth <= 800 && (S.leftOpen || S.rightOpen)) { S.leftOpen = false; S.rightOpen = false; applyLayout(); } });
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

function setStatus(s) { $('#status-left').textContent = s; }

boot().catch((err) => { console.error(err); toast('시작하지 못했어요: ' + (err.message || err), 8000); });
if (isTauri || isNative) { setTimeout(() => checkUpdate(false), 8000); setInterval(() => checkUpdate(false), 60 * 60 * 1000); }

// for tests
window.__wave = { get vault() { return vault; }, get cur() { return cur; }, get tabs() { return tabs; }, openPath, toggleMode, saveNow, poll, doRename, openVault, newNote };
