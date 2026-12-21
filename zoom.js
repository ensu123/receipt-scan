'use strict';
/* 指でピンチして拡大・ドラッグで移動・ダブルタップで拡大/戻す */
class PanZoom {
  constructor(el) {
    this.el = el;
    el.classList.add('pz');
    this.img = document.createElement('img');
    this.img.className = 'pz-img';
    this.img.alt = '';
    this.img.draggable = false;
    el.appendChild(this.img);
    this.iw = 0; this.ih = 0; this.s = 1; this.tx = 0; this.ty = 0; this.minS = 1; this.maxS = 4;
    this.ptrs = new Map();
    this.lastTap = { t: 0, x: 0, y: 0 };
    el.addEventListener('pointerdown', e => this.down(e));
    el.addEventListener('pointermove', e => this.move(e));
    el.addEventListener('pointerup', e => this.up(e));
    el.addEventListener('pointercancel', e => this.up(e));
    el.addEventListener('wheel', e => {
      if (!this.iw) return;
      e.preventDefault();
      const p = this.local(e);
      this.zoomAt(p.x, p.y, this.s * Math.exp(-e.deltaY * 0.0015));
    }, { passive: false });
    el.addEventListener('gesturestart', e => e.preventDefault()); // iPhone の画面全体の拡大を止める
    if (window.ResizeObserver) {
      new ResizeObserver(() => {
        if (!this.iw) return;
        const wasFit = this.s <= this.minS * 1.001;
        this.computeMin();
        if (wasFit) this.fit(); else { this.clamp(); this.apply(); }
      }).observe(el);
    }
  }

  setSrc(url) {
    return new Promise(res => {
      this.img.onload = () => {
        this.iw = this.img.naturalWidth; this.ih = this.img.naturalHeight;
        this.img.style.width = this.iw + 'px';
        this.img.style.height = this.ih + 'px';
        this.fit();
        res();
      };
      this.img.onerror = () => res();
      this.img.src = url;
    });
  }

  clear() { this.img.removeAttribute('src'); this.iw = 0; }

  size() { return { w: this.el.clientWidth, h: this.el.clientHeight }; }

  computeMin() {
    const { w, h } = this.size();
    this.minS = Math.min(w / this.iw, h / this.ih) || 1;
    this.maxS = Math.max(this.minS * 8, 3); // 最大で元画像の3倍以上まで拡大できる
  }

  fit() {
    if (!this.iw) return;
    this.computeMin();
    const { w, h } = this.size();
    this.s = this.minS;
    this.tx = (w - this.iw * this.s) / 2;
    this.ty = (h - this.ih * this.s) / 2;
    this.apply();
  }

  clamp() {
    const { w, h } = this.size();
    const sw = this.iw * this.s, sh = this.ih * this.s;
    this.tx = sw <= w ? (w - sw) / 2 : Math.min(0, Math.max(w - sw, this.tx));
    this.ty = sh <= h ? (h - sh) / 2 : Math.min(0, Math.max(h - sh, this.ty));
  }

  apply() {
    this.img.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.s})`;
  }

  zoomAt(x, y, ns) {
    ns = Math.max(this.minS, Math.min(this.maxS, ns));
    const px = (x - this.tx) / this.s, py = (y - this.ty) / this.s;
    this.s = ns;
    this.tx = x - px * ns;
    this.ty = y - py * ns;
    this.clamp();
    this.apply();
  }

  local(e) {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  startGesture() {
    const pts = [...this.ptrs.values()];
    this.g = { s: this.s, tx: this.tx, ty: this.ty, pts: pts.map(p => ({ x: p.x, y: p.y })) };
    if (pts.length >= 2) {
      this.g.d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      this.g.m = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    }
  }

  down(e) {
    if (!this.iw) return;
    e.preventDefault();
    try { this.el.setPointerCapture(e.pointerId); } catch (_) { /* 無視 */ }
    this.ptrs.set(e.pointerId, this.local(e));
    if (this.ptrs.size === 1) this.moved = false;
    this.startGesture();
  }

  move(e) {
    if (!this.ptrs.has(e.pointerId)) return;
    e.preventDefault();
    this.ptrs.set(e.pointerId, this.local(e));
    const pts = [...this.ptrs.values()], g = this.g;
    if (pts.length === 1) {
      const dx = pts[0].x - g.pts[0].x, dy = pts[0].y - g.pts[0].y;
      if (Math.abs(dx) + Math.abs(dy) > 6) this.moved = true;
      this.tx = g.tx + dx; this.ty = g.ty + dy;
    } else {
      this.moved = true;
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const m = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      const ns = Math.max(this.minS, Math.min(this.maxS, g.s * d / g.d));
      const px = (g.m.x - g.tx) / g.s, py = (g.m.y - g.ty) / g.s;
      this.s = ns;
      this.tx = m.x - px * ns;
      this.ty = m.y - py * ns;
    }
    this.clamp();
    this.apply();
  }

  up(e) {
    if (!this.ptrs.has(e.pointerId)) return;
    const p = this.local(e);
    this.ptrs.delete(e.pointerId);
    if (this.ptrs.size === 0 && !this.moved) {
      const now = Date.now();
      if (now - this.lastTap.t < 320 && Math.hypot(p.x - this.lastTap.x, p.y - this.lastTap.y) < 30) {
        if (this.s > this.minS * 1.05) this.fit();
        else this.zoomAt(p.x, p.y, this.minS * 3);
        this.lastTap.t = 0;
      } else {
        this.lastTap = { t: now, x: p.x, y: p.y };
      }
    }
    this.startGesture();
  }
}
