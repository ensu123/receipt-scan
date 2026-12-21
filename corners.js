'use strict';
/* 四隅を指でドラッグして調整する画面（動かしている角は拡大鏡で表示） */
class CornerEditor {
  constructor(stage, canvas, loupe) {
    this.stage = stage; this.canvas = canvas; this.loupe = loupe;
    this.ctx = canvas.getContext('2d');
    this.lctx = loupe.getContext('2d');
    this.img = null; this.corners = null; this.active = -1;
    this.margin = 28; // 端の角もつかめるように余白をとる
    canvas.addEventListener('pointerdown', e => this.down(e));
    canvas.addEventListener('pointermove', e => this.move(e));
    canvas.addEventListener('pointerup', e => this.up(e));
    canvas.addEventListener('pointercancel', e => this.up(e));
    window.addEventListener('resize', () => { if (this.img && this.stage.offsetParent) this.resize(); });
  }

  load(img, corners) {
    this.img = img;
    this.corners = corners.map(p => ({ x: p.x, y: p.y }));
    this.resize();
  }

  setCorners(c) { this.corners = c.map(p => ({ x: p.x, y: p.y })); this.draw(); }

  resize() {
    const r = this.stage.getBoundingClientRect();
    if (!r.width || !r.height || !this.img) return;
    const dpr = window.devicePixelRatio || 1;
    this.cw = r.width; this.ch = r.height; this.dpr = dpr;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.canvas.style.width = r.width + 'px';
    this.canvas.style.height = r.height + 'px';
    const m = this.margin, iw = this.img.width, ih = this.img.height;
    this.s = Math.min((r.width - 2 * m) / iw, (r.height - 2 * m) / ih);
    this.ox = (r.width - iw * this.s) / 2;
    this.oy = (r.height - ih * this.s) / 2;
    this.draw();
  }

  toScreen(p) {
    return { x: this.ox + p.x * this.img.width * this.s, y: this.oy + p.y * this.img.height * this.s };
  }

  fromScreen(x, y) {
    const c = v => (v < 0 ? 0 : v > 1 ? 1 : v);
    return { x: c((x - this.ox) / (this.img.width * this.s)), y: c((y - this.oy) / (this.img.height * this.s)) };
  }

  local(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  down(e) {
    if (!this.img) return;
    const p = this.local(e);
    let best = -1, bd = 50;
    this.corners.forEach((c, i) => {
      const s = this.toScreen(c);
      const d = Math.hypot(s.x - p.x, s.y - p.y);
      if (d < bd) { bd = d; best = i; }
    });
    if (best < 0) return;
    e.preventDefault();
    this.active = best;
    const s = this.toScreen(this.corners[best]);
    this.grab = { dx: s.x - p.x, dy: s.y - p.y };
    try { this.canvas.setPointerCapture(e.pointerId); } catch (_) { /* 無視 */ }
    this.draw();
    this.drawLoupe();
  }

  move(e) {
    if (this.active < 0) return;
    e.preventDefault();
    const p = this.local(e);
    this.corners[this.active] = this.fromScreen(p.x + this.grab.dx, p.y + this.grab.dy);
    this.draw();
    this.drawLoupe();
  }

  up() {
    if (this.active < 0) return;
    this.active = -1;
    this.loupe.hidden = true;
    this.draw();
  }

  pathQuad(ctx, P) {
    ctx.moveTo(P[0].x, P[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(P[i].x, P[i].y);
    ctx.closePath();
  }

  draw() {
    if (!this.img || !this.cw) return;
    const ctx = this.ctx, iw = this.img.width, ih = this.img.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(0, 0, this.cw, this.ch);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.img, this.ox, this.oy, iw * this.s, ih * this.s);
    const P = this.corners.map(c => this.toScreen(c));
    // 範囲の外を暗くする
    ctx.beginPath();
    ctx.rect(0, 0, this.cw, this.ch);
    this.pathQuad(ctx, P);
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fill('evenodd');
    // 枠線
    ctx.beginPath();
    this.pathQuad(ctx, P);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#29b6f6';
    ctx.stroke();
    // 角の丸
    P.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, i === this.active ? 22 : 16, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(41,182,246,0.30)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#29b6f6';
      ctx.fill();
    });
  }

  drawLoupe() {
    const L = 150, dpr = this.dpr, lp = this.loupe;
    if (lp.width !== Math.round(L * dpr)) {
      lp.width = Math.round(L * dpr); lp.height = Math.round(L * dpr);
      lp.style.width = L + 'px'; lp.style.height = L + 'px';
    }
    const sc = this.toScreen(this.corners[this.active]);
    // 指で隠れない位置に表示
    const left = sc.x < this.cw / 2 ? this.cw - L - 10 : 10;
    const top = sc.y < L + 30 ? this.ch - L - 10 : 10;
    lp.style.left = left + 'px';
    lp.style.top = top + 'px';
    lp.hidden = false;

    const z = 3.5;
    const ctx = this.lctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, L, L);
    ctx.save();
    ctx.translate(L / 2, L / 2);
    ctx.scale(z, z);
    ctx.translate(-sc.x, -sc.y);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.img, this.ox, this.oy, this.img.width * this.s, this.img.height * this.s);
    ctx.beginPath();
    this.pathQuad(ctx, this.corners.map(c => this.toScreen(c)));
    ctx.lineWidth = 1.5 / z;
    ctx.strokeStyle = '#29b6f6';
    ctx.stroke();
    ctx.restore();
    // 十字の印
    ctx.strokeStyle = '#ff5252';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(L / 2 - 14, L / 2); ctx.lineTo(L / 2 + 14, L / 2);
    ctx.moveTo(L / 2, L / 2 - 14); ctx.lineTo(L / 2, L / 2 + 14);
    ctx.stroke();
  }
}
