// Heavier features loaded on demand: PDF viewer, code colours, math, diagrams, file recovery snapshots, line diff.
const BASE = new URL('../', import.meta.url).href;
const loaded = new Map();
function loadScript(src) {
  if (!loaded.has(src)) loaded.set(src, new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('불러오지 못함: ' + src)); document.head.append(s); }));
  return loaded.get(src);
}
function loadCss(href) {
  if (loaded.has(href)) return; loaded.set(href, true);
  const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.append(l);
}

// ---------------- PDF ----------------
const PDFJS = BASE + 'vendor/pdfjs-5.7.284/';
let pdfjsP = null;
async function pdfjs() {
  if (!pdfjsP) pdfjsP = import(PDFJS + 'pdf.min.mjs').then((m) => { m.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs'; return m; });
  return pdfjsP;
}
/**
 * pages of a PDF into `box` (rendered as they scroll into view).
 * opts: { page: first page to show/scroll to, maxHeight, onOpenExternal }
 */
export async function renderPdf(box, bytes, opts = {}) {
  box.classList.add('pdf-view'); box.innerHTML = '<div class="muted small pad">PDF 여는 중…</div>';
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: bytes.slice(), cMapUrl: PDFJS + 'cmaps/', cMapPacked: true, standardFontDataUrl: PDFJS + 'standard_fonts/', wasmUrl: PDFJS + 'wasm/', iccUrl: PDFJS + 'iccs/' }).promise;
  box.innerHTML = '';
  const bar = document.createElement('div'); bar.className = 'pdf-bar';
  bar.innerHTML = `<span class="muted small">${doc.numPages}쪽</span>`;
  if (opts.onOpenExternal) { const b = document.createElement('button'); b.textContent = opts.externalLabel || '기본 앱으로 열기'; b.onclick = opts.onOpenExternal; bar.append(b); }
  const pages = document.createElement('div'); pages.className = 'pdf-pages';
  if (opts.maxHeight) pages.style.maxHeight = opts.maxHeight;
  box.append(bar, pages);
  const width = () => Math.max(200, pages.clientWidth - 16);
  const io = new IntersectionObserver((ents) => {
    for (const e of ents) if (e.isIntersecting && !e.target.dataset.done) { e.target.dataset.done = '1'; draw(e.target); }
  }, { root: opts.maxHeight ? pages : null, rootMargin: '600px' });
  const first = await doc.getPage(1); const vp1 = first.getViewport({ scale: 1 });
  const slots = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const slot = document.createElement('div'); slot.className = 'pdf-page'; slot.dataset.page = i;
    slot.style.aspectRatio = `${vp1.width} / ${vp1.height}`;
    pages.append(slot); slots.push(slot); io.observe(slot);
  }
  async function draw(slot) {
    const page = await doc.getPage(+slot.dataset.page);
    const vp0 = page.getViewport({ scale: 1 }); slot.style.aspectRatio = `${vp0.width} / ${vp0.height}`;
    const scale = (width() / vp0.width) * (devicePixelRatio || 1);
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height; c.style.width = '100%';
    await page.render({ canvas: c, viewport: vp }).promise;
    slot.append(c);
  }
  if (opts.page > 1 && slots[opts.page - 1]) setTimeout(() => slots[opts.page - 1].scrollIntoView({ block: 'start' }), 50);
  return doc;
}

// ---------------- code colours, math, diagrams ----------------
let hljsP = null;
export async function highlightCode(root) {
  const blocks = [...root.querySelectorAll('pre > code[class*="language-"]')].filter((c) => !c.dataset.hl);
  if (!blocks.length) return;
  if (!hljsP) hljsP = import(BASE + 'vendor/hl.js').then((m) => m.default);
  const hljs = await hljsP;
  for (const c of blocks) {
    c.dataset.hl = '1';
    const lang = (c.className.match(/language-([\w+#-]+)/) || [])[1];
    if (lang && hljs.getLanguage(lang)) { try { c.innerHTML = hljs.highlight(c.textContent, { language: lang }).value; c.classList.add('hljs'); } catch {} }
  }
}
export async function renderMath(root) {
  const els = [...root.querySelectorAll('.math[data-tex]')].filter((e) => !e.dataset.done);
  if (!els.length) return;
  loadCss(BASE + 'vendor/katex/katex.min.css');
  await loadScript(BASE + 'vendor/katex/katex.min.js');
  for (const e of els) {
    e.dataset.done = '1';
    try { window.katex.render(e.dataset.tex, e, { displayMode: e.classList.contains('math-display'), throwOnError: false, output: 'html', strict: false }); }
    catch (err) { e.classList.add('math-error'); e.title = String(err.message || err); }
  }
}
let mermaidReady = null; let mermaidN = 0;
export async function renderMermaid(root, dark) {
  const els = [...root.querySelectorAll('.mermaid-src')].filter((e) => !e.dataset.done);
  if (!els.length) return;
  if (!mermaidReady) mermaidReady = loadScript(BASE + 'vendor/mermaid.min.js');
  await mermaidReady;
  window.mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'default', securityLevel: 'strict', fontFamily: 'Pretendard, sans-serif' });
  for (const e of els) {
    e.dataset.done = '1';
    try { const { svg } = await window.mermaid.render('mmd' + (++mermaidN), e.dataset.src); e.innerHTML = svg; e.classList.add('mermaid'); }
    catch (err) { e.innerHTML = `<pre class="mermaid-error">도표 오류: ${String(err.message || err).replace(/[<>&]/g, '')}</pre>`; }
  }
}

// ---------------- file recovery (snapshots kept on this computer) ----------------
const snapDb = new Promise((res) => {
  const r = indexedDB.open('wavenote-snapshots', 1);
  r.onupgradeneeded = () => { const s = r.result.createObjectStore('snaps', { keyPath: 'id', autoIncrement: true }); s.createIndex('path', 'path'); };
  r.onsuccess = () => res(r.result); r.onerror = () => res(null);
});
const reqP = (q) => new Promise((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
export async function snapshots(path) {
  const d = await snapDb; if (!d) return [];
  const all = await reqP(d.transaction('snaps').objectStore('snaps').index('path').getAll(path));
  return all.sort((a, b) => b.time - a.time);
}
/** keep a copy of the text before it changes: at most one every `gap` minutes per note, the last 60 kept */
export async function snapshot(path, text, { gap = 5, force = false } = {}) {
  const d = await snapDb; if (!d || text == null) return;
  const list = await snapshots(path);
  if (list[0] && list[0].text === text) return;
  if (!force && list[0] && Date.now() - list[0].time < gap * 60000) return;
  const st = d.transaction('snaps', 'readwrite').objectStore('snaps');
  st.add({ path, time: Date.now(), text });
  for (const old of list.slice(59)) st.delete(old.id);
}
export async function renameSnapshots(from, to) {
  const d = await snapDb; if (!d) return;
  const st = d.transaction('snaps', 'readwrite').objectStore('snaps');
  const all = await reqP(st.getAll());
  for (const s of all) if (s.path === from || s.path.startsWith(from + '/')) { s.path = to + s.path.slice(from.length); st.put(s); }
}

/** line diff (LCS) → [{ t: ' '|'+'|'-', s }] */
export function diffLines(a, b) {
  const A = a.split('\n'), B = b.split('\n'); const n = A.length, m = B.length;
  if (n * m > 4e6) return [...A.map((s) => ({ t: '-', s })), ...B.map((s) => ({ t: '+', s }))];
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n && j < m) { if (A[i] === B[j]) { out.push({ t: ' ', s: A[i] }); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: '-', s: A[i++] }); else out.push({ t: '+', s: B[j++] }); }
  while (i < n) out.push({ t: '-', s: A[i++] }); while (j < m) out.push({ t: '+', s: B[j++] });
  return out;
}

// ---------------- dates for templates / daily notes (moment-style tokens Obsidian uses) ----------------
const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
export function formatDate(fmt, d = new Date()) {
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return fmt.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MM|M|DD|D|dddd|ddd|HH|H|hh|mm|ss|A/g, (t, lit) => {
    if (lit != null) return lit;
    switch (t) {
      case 'YYYY': return d.getFullYear(); case 'YY': return p(d.getFullYear() % 100);
      case 'MMMM': return (d.getMonth() + 1) + '월'; case 'MM': return p(d.getMonth() + 1); case 'M': return d.getMonth() + 1;
      case 'DD': return p(d.getDate()); case 'D': return d.getDate();
      case 'dddd': return DAYS[d.getDay()] + '요일'; case 'ddd': return DAYS[d.getDay()];
      case 'HH': return p(d.getHours()); case 'H': return d.getHours(); case 'hh': return p(d.getHours() % 12 || 12);
      case 'mm': return p(d.getMinutes()); case 'ss': return p(d.getSeconds()); case 'A': return d.getHours() < 12 ? '오전' : '오후';
    }
    return t;
  });
}
/** {{title}} {{date}} {{time}} {{date:FORMAT}} {{time:FORMAT}} */
export function fillTemplate(text, title, d = new Date()) {
  return text.replace(/\{\{\s*(title|date|time)(?::([^}]+))?\s*\}\}/gi, (_, k, f) => {
    k = k.toLowerCase();
    if (k === 'title') return title;
    return formatDate(f ? f.trim() : k === 'date' ? 'YYYY-MM-DD' : 'HH:mm', d);
  });
}
