// Graph view: notes as dots, links as lines. Force layout on a canvas; drag, pan, zoom, hover, click to open.
export class GraphView {
  /**
   * @param host element to fill
   * @param opts { onOpen(path, newTab), current, colorOf(path) }
   */
  constructor(host, opts) {
    this.host = host; this.opts = opts;
    this.canvas = document.createElement('canvas'); this.canvas.className = 'graph-canvas';
    host.append(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.nodes = []; this.links = []; this.byId = new Map();
    this.scale = 1; this.ox = 0; this.oy = 0; this.hover = null; this.drag = null; this.alpha = 1;
    this.ro = new ResizeObserver(() => this.resize()); this.ro.observe(host);
    this.bind(); this.resize();
  }
  destroy() { this.dead = true; this.ro.disconnect(); cancelAnimationFrame(this.raf); this.canvas.remove(); }

  setData(nodes, links, keepPositions = true) {
    const old = this.byId;
    this.nodes = nodes.map((n) => {
      const o = keepPositions && old.get(n.id);
      return { ...n, x: o ? o.x : (Math.random() - 0.5) * 400, y: o ? o.y : (Math.random() - 0.5) * 400, vx: 0, vy: 0, deg: 0 };
    });
    this.byId = new Map(this.nodes.map((n) => [n.id, n]));
    this.links = links.filter((l) => this.byId.has(l.s) && this.byId.has(l.t)).map((l) => ({ s: this.byId.get(l.s), t: this.byId.get(l.t) }));
    for (const l of this.links) { l.s.deg++; l.t.deg++; }
    this.neighbors = new Map(this.nodes.map((n) => [n, new Set()]));
    for (const l of this.links) { this.neighbors.get(l.s).add(l.t); this.neighbors.get(l.t).add(l.s); }
    this.alpha = 1; this.kick();
    if (!keepPositions || !old.size) this.fitSoon = true;
  }

  resize() {
    const r = this.host.getBoundingClientRect(); const dpr = devicePixelRatio || 1;
    this.w = Math.max(50, r.width); this.h = Math.max(50, r.height);
    this.canvas.width = this.w * dpr; this.canvas.height = this.h * dpr;
    this.canvas.style.width = this.w + 'px'; this.canvas.style.height = this.h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }
  kick() { if (!this.running) { this.running = true; this.loop(); } }
  loop() {
    if (this.dead) return;
    if (this.alpha > 0.005 || this.drag) { this.tick(); this.alpha *= 0.985; }
    else this.running = false;
    if (this.fitSoon && this.alpha < 0.3) { this.fit(); this.fitSoon = false; }
    this.draw();
    if (this.running) this.raf = requestAnimationFrame(() => this.loop());
  }
  tick() {
    const N = this.nodes, a = this.alpha;
    // repulsion (grid buckets keep it fast for a few thousand notes)
    const cell = 120; const grid = new Map();
    for (const n of N) { const k = Math.floor(n.x / cell) + ',' + Math.floor(n.y / cell); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(n); }
    for (const n of N) {
      const cx = Math.floor(n.x / cell), cy = Math.floor(n.y / cell);
      for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
        const b = grid.get((cx + dx) + ',' + (cy + dy)); if (!b) continue;
        for (const m of b) {
          if (m === n) continue;
          let x = n.x - m.x, y = n.y - m.y; let d2 = x * x + y * y;
          if (d2 < 0.01) { x = Math.random() - 0.5; y = Math.random() - 0.5; d2 = 0.25; }
          if (d2 > 90000) continue;
          const f = 900 / d2 * a; n.vx += x * f; n.vy += y * f;
        }
      }
    }
    for (const l of this.links) {
      const x = l.t.x - l.s.x, y = l.t.y - l.s.y; const d = Math.sqrt(x * x + y * y) || 1;
      const f = (d - 70) * 0.02 * a; const fx = x / d * f, fy = y / d * f;
      l.s.vx += fx; l.s.vy += fy; l.t.vx -= fx; l.t.vy -= fy;
    }
    for (const n of N) {
      n.vx -= n.x * 0.004 * a; n.vy -= n.y * 0.004 * a; // gentle pull to the centre
      if (n === this.drag?.node) { n.vx = n.vy = 0; continue; }
      n.vx *= 0.6; n.vy *= 0.6; n.x += Math.max(-30, Math.min(30, n.vx)); n.y += Math.max(-30, Math.min(30, n.vy));
    }
  }
  fit() {
    if (!this.nodes.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of this.nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
    const s = Math.min(this.w / (x1 - x0 + 120), this.h / (y1 - y0 + 120), 2.5);
    this.scale = Math.max(0.1, s); this.ox = -(x0 + x1) / 2 * this.scale; this.oy = -(y0 + y1) / 2 * this.scale;
  }
  toScreen(n) { return [this.w / 2 + this.ox + n.x * this.scale, this.h / 2 + this.oy + n.y * this.scale]; }
  toWorld(px, py) { return [(px - this.w / 2 - this.ox) / this.scale, (py - this.h / 2 - this.oy) / this.scale]; }
  radius(n) { return Math.min(14, 3.5 + Math.sqrt(n.deg) * 1.6); }
  nodeAt(px, py) {
    const [x, y] = this.toWorld(px, py); let best = null, bd = Infinity;
    for (const n of this.nodes) { const d = (n.x - x) ** 2 + (n.y - y) ** 2; const r = (this.radius(n) + 4) / Math.min(1, this.scale); if (d < r * r && d < bd) { bd = d; best = n; } }
    return best;
  }
  draw() {
    const c = this.ctx; const st = getComputedStyle(this.host);
    const col = (v, d) => st.getPropertyValue(v).trim() || d;
    const text = col('--text', '#ddd'), dim = col('--text-3', '#777'), line = col('--line', '#444'), accent = col('--accent', '#3d8fd6');
    c.clearRect(0, 0, this.w, this.h);
    const focus = this.hover || this.drag?.node || null;
    const near = focus ? this.neighbors.get(focus) : null;
    c.lineWidth = 1;
    for (const l of this.links) {
      const on = focus && (l.s === focus || l.t === focus);
      c.strokeStyle = on ? accent : line; c.globalAlpha = focus && !on ? 0.25 : 0.8;
      const [x1, y1] = this.toScreen(l.s), [x2, y2] = this.toScreen(l.t);
      c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
    }
    c.globalAlpha = 1;
    const showLabels = this.scale > 0.75;
    c.font = `${Math.max(10, Math.min(13, 11 * this.scale))}px Pretendard, sans-serif`; c.textAlign = 'center';
    for (const n of this.nodes) {
      const [x, y] = this.toScreen(n); if (x < -50 || y < -50 || x > this.w + 50 || y > this.h + 50) continue;
      const r = this.radius(n) * Math.max(0.6, Math.min(1.4, this.scale));
      const faded = focus && n !== focus && !near.has(n);
      c.globalAlpha = faded ? 0.2 : 1;
      c.fillStyle = n.id === this.opts.current ? accent : n.unresolved ? dim : (this.opts.colorOf?.(n) || col('--text-2', '#aaa'));
      c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
      if (n.id === this.opts.current) { c.strokeStyle = accent; c.lineWidth = 2; c.beginPath(); c.arc(x, y, r + 3, 0, Math.PI * 2); c.stroke(); c.lineWidth = 1; }
      if ((showLabels && !faded) || n === focus || (near && near.has(n)) || n.id === this.opts.current) {
        c.fillStyle = n === focus ? text : dim; c.fillText(n.label, x, y + r + 12);
      }
    }
    c.globalAlpha = 1;
  }
  bind() {
    const cv = this.canvas; let pan = null; let moved = false;
    const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    cv.addEventListener('pointerdown', (e) => {
      cv.setPointerCapture(e.pointerId); moved = false;
      const [px, py] = pos(e); const n = this.nodeAt(px, py);
      if (n) { this.drag = { node: n }; this.alpha = Math.max(this.alpha, 0.3); this.kick(); }
      else pan = { x: px, y: py, ox: this.ox, oy: this.oy };
    });
    cv.addEventListener('pointermove', (e) => {
      const [px, py] = pos(e);
      if (this.drag) { const [x, y] = this.toWorld(px, py); this.drag.node.x = x; this.drag.node.y = y; moved = true; this.alpha = Math.max(this.alpha, 0.2); this.kick(); return; }
      if (pan) { this.ox = pan.ox + px - pan.x; this.oy = pan.oy + py - pan.y; moved = true; this.draw(); return; }
      const h = this.nodeAt(px, py);
      if (h !== this.hover) { this.hover = h; cv.style.cursor = h ? 'pointer' : 'default'; cv.title = h ? h.label : ''; this.draw(); }
    });
    cv.addEventListener('pointerup', (e) => {
      const n = this.drag?.node; this.drag = null; pan = null;
      if (n && !moved && !n.unresolved) this.opts.onOpen(n.id, e.ctrlKey || e.metaKey);
    });
    cv.addEventListener('pointerleave', () => { if (this.hover) { this.hover = null; this.draw(); } });
    cv.addEventListener('wheel', (e) => {
      e.preventDefault(); const [px, py] = pos(e); const [wx, wy] = this.toWorld(px, py);
      this.scale = Math.max(0.08, Math.min(5, this.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      this.ox = px - this.w / 2 - wx * this.scale; this.oy = py - this.h / 2 - wy * this.scale; this.draw();
    }, { passive: false });
  }
}

/** nodes/links from the vault. local: only notes within `depth` links of `center` */
export function graphData(vault, { center = null, depth = 1, orphans = true, unresolved = false, filter = '' } = {}) {
  const nodes = new Map(); const links = []; const seen = new Set();
  const stem = (p) => p.split('/').pop().replace(/\.md$/i, '');
  for (const [p, n] of vault.notes) {
    for (const l of n.parsed.links) {
      const r = vault.resolve(l.target, p);
      if (r === p) continue;
      const t = r || (unresolved && l.target ? '?' + l.target : null);
      if (!t) continue;
      const key = p < t ? p + '\n' + t : t + '\n' + p; if (seen.has(key)) continue; seen.add(key);
      links.push({ s: p, t });
      if (!r) nodes.set(t, { id: t, label: l.target, unresolved: true });
    }
    nodes.set(p, { id: p, label: stem(p) });
  }
  let keep = null;
  if (center) {
    keep = new Set([center]); let frontier = [center];
    for (let d = 0; d < depth; d++) {
      const next = [];
      for (const l of links) for (const [a, b] of [[l.s, l.t], [l.t, l.s]]) if (frontier.includes(a) && !keep.has(b)) { keep.add(b); next.push(b); }
      frontier = next;
    }
  }
  const q = filter.trim().toLowerCase();
  let list = [...nodes.values()].filter((n) => (!keep || keep.has(n.id)) && (!q || n.id.toLowerCase().includes(q)) && (!n.id.startsWith('?') || nodes.has(n.id)));
  const ids = new Set(list.map((n) => n.id));
  const ls = links.filter((l) => ids.has(l.s) && ids.has(l.t));
  if (!orphans) { const linked = new Set(ls.flatMap((l) => [l.s, l.t])); list = list.filter((n) => linked.has(n.id) || n.id === center); }
  return { nodes: list, links: ls };
}
