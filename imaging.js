'use strict';
/*
 * 画像処理
 *  1. decodePhoto   : カメラの写真をフル解像度で読み込む
 *  2. detectQuad    : 縮小画像で領収書の四隅を探す
 *  3. warpFull      : フル解像度の元写真から台形補正（長い辺 約2500px）
 *  4. backgroundGrid: 影・明るさのムラ（背景）を推定
 *  5. enhance       : 背景で割り算 → コントラスト調整 → 軽いシャープ
 *  6. blurScore     : ブレ判定（ラプラシアン分散）
 */
const Imaging = (() => {
  const MAX_SRC_PIXELS = 16000000; // iPhone の Safari で扱える画像の大きさの上限（約1600万画素）
  const OUT_LONG = 2500;           // 補正後の長い辺(px)

  // ---------- 共通 ----------
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  // iPhone はキャンバスのメモリ上限が厳しいので、使い終わったら必ず解放する
  function freeCanvas(c) { if (c) { c.width = 0; c.height = 0; } }
  function ctx2d(c) { return c.getContext('2d', { willReadFrequently: true }); }
  const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);

  function canvasToBlob(c, quality) {
    return new Promise((resolve, reject) => {
      c.toBlob(b => (b ? resolve(b) : reject(new Error('画像の書き出しに失敗しました'))), 'image/jpeg', quality);
    });
  }

  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => resolve({ img, url });
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('画像を読み込めませんでした（対応していない形式かもしれません）'));
      };
      img.src = url;
    });
  }

  // ---------- 1. 読み込み ----------
  async function decodePhoto(blob) {
    const { img, url } = await loadImage(blob);
    try {
      const w0 = img.naturalWidth, h0 = img.naturalHeight; // Safari は写真の向き(EXIF)を反映済み
      const s = Math.min(1, Math.sqrt(MAX_SRC_PIXELS / (w0 * h0)));
      const W = Math.max(1, Math.round(w0 * s)), H = Math.max(1, Math.round(h0 * s));
      const c = makeCanvas(W, H);
      const cx = ctx2d(c);
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(img, 0, 0, W, H);
      const data = cx.getImageData(0, 0, W, H).data;
      // 四隅の調整画面用の見本（長い辺 1600px）
      const ps = Math.min(1, 1600 / Math.max(W, H));
      const pv = makeCanvas(Math.max(1, Math.round(W * ps)), Math.max(1, Math.round(H * ps)));
      const pcx = pv.getContext('2d');
      pcx.imageSmoothingQuality = 'high';
      pcx.drawImage(c, 0, 0, pv.width, pv.height);
      freeCanvas(c);
      return { src: { data, width: W, height: H }, preview: pv };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ---------- 小さな道具 ----------
  function boxBlurF(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    const win = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      const o = y * w;
      let s = 0;
      for (let i = -r; i <= r; i++) s += src[o + Math.min(w - 1, Math.max(0, i))];
      for (let x = 0; x < w; x++) {
        tmp[o + x] = s / win;
        s += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -r; i <= r; i++) s += tmp[Math.min(h - 1, Math.max(0, i)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / win;
        s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  }

  function maxFilterF(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let m = -Infinity;
        for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) m = Math.max(m, src[y * w + i]);
        tmp[y * w + x] = m;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let m = -Infinity;
        for (let i = Math.max(0, y - r); i <= Math.min(h - 1, y + r); i++) m = Math.max(m, tmp[i * w + x]);
        out[y * w + x] = m;
      }
    }
    return out;
  }

  // 白黒マスクの膨張(dilate)・収縮(erode)
  function morph1D(src, dst, w, h, r, dilate, horizontal) {
    const n = horizontal ? w : h, lines = horizontal ? h : w;
    const step = horizontal ? 1 : w, lstep = horizontal ? w : 1;
    const win = 2 * r + 1, outside = dilate ? 0 : 1;
    for (let l = 0; l < lines; l++) {
      const base = l * lstep;
      let s = 0;
      for (let i = -r; i <= r; i++) s += (i < 0 || i >= n) ? outside : src[base + i * step];
      for (let i = 0; i < n; i++) {
        dst[base + i * step] = dilate ? (s > 0 ? 1 : 0) : (s === win ? 1 : 0);
        const a = i + r + 1, b = i - r;
        s += ((a >= n) ? outside : src[base + a * step]) - ((b < 0) ? outside : src[base + b * step]);
      }
    }
  }
  function morph(mask, w, h, r, dilate) {
    const t = new Uint8Array(w * h), o = new Uint8Array(w * h);
    morph1D(mask, t, w, h, r, dilate, true);
    morph1D(t, o, w, h, r, dilate, false);
    return o;
  }

  function otsu(hist, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = -1, th = 127;
    for (let i = 0; i < 256; i++) {
      wB += hist[i];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += i * hist[i];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; th = i; }
    }
    return th;
  }

  // 一番大きく、中央に近い白いかたまりを探す
  function bestComponent(mask, w, h) {
    const N = w * h;
    const lab = new Int32Array(N);
    const stack = new Int32Array(N);
    let cur = 0, best = null;
    for (let i = 0; i < N; i++) {
      if (!mask[i] || lab[i]) continue;
      cur++;
      let sp = 0, area = 0, sx = 0, sy = 0;
      stack[sp++] = i; lab[i] = cur;
      while (sp) {
        const p = stack[--sp];
        const x = p % w, y = (p / w) | 0;
        area++; sx += x; sy += y;
        if (x > 0 && mask[p - 1] && !lab[p - 1]) { lab[p - 1] = cur; stack[sp++] = p - 1; }
        if (x < w - 1 && mask[p + 1] && !lab[p + 1]) { lab[p + 1] = cur; stack[sp++] = p + 1; }
        if (y > 0 && mask[p - w] && !lab[p - w]) { lab[p - w] = cur; stack[sp++] = p - w; }
        if (y < h - 1 && mask[p + w] && !lab[p + w]) { lab[p + w] = cur; stack[sp++] = p + w; }
      }
      const cx = sx / area / w - 0.5, cy = sy / area / h - 0.5;
      const score = area * (1 - 0.8 * Math.hypot(cx, cy));
      if (!best || score > best.score) best = { label: cur, area, score };
    }
    return best ? { lab, ...best } : null;
  }

  function cross(o, a, b) { return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); }

  function convexHull(points) {
    const P = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    if (P.length < 3) return P;
    const lo = [], up = [];
    for (const p of P) {
      while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
      lo.push(p);
    }
    for (let i = P.length - 1; i >= 0; i--) {
      const p = P[i];
      while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
      up.push(p);
    }
    lo.pop(); up.pop();
    return lo.concat(up);
  }

  const triArea = (a, b, c) => Math.abs(cross(a, b, c)) / 2;

  // 角の少ない点を間引く（角の点は残る）
  function simplifyHull(hull, maxN) {
    const H = hull.slice();
    while (H.length > maxN) {
      let mi = 0, ma = Infinity;
      for (let i = 0; i < H.length; i++) {
        const a = triArea(H[(i - 1 + H.length) % H.length], H[i], H[(i + 1) % H.length]);
        if (a < ma) { ma = a; mi = i; }
      }
      H.splice(mi, 1);
    }
    return H;
  }

  // 凸包の頂点から、面積が最大になる四角形を選ぶ
  function maxQuad(P) {
    const n = P.length;
    if (n < 4) return null;
    let best = -1, bq = null;
    for (let i = 0; i < n; i++) {
      for (let k = i + 2; k < n; k++) {
        if (i === 0 && k === n - 1) continue;
        let bj = -1, ba = -1;
        for (let j = i + 1; j < k; j++) {
          const a = triArea(P[i], P[j], P[k]);
          if (a > ba) { ba = a; bj = j; }
        }
        let bl = -1, bb = -1;
        for (let l = k + 1; l < n + i; l++) {
          const a = triArea(P[i], P[k], P[l % n]);
          if (a > bb) { bb = a; bl = l % n; }
        }
        if (bj < 0 || bl < 0) continue;
        if (ba + bb > best) { best = ba + bb; bq = [P[i], P[bj], P[k], P[bl]]; }
      }
    }
    return bq;
  }

  function polyArea(q) {
    let a = 0;
    for (let i = 0; i < q.length; i++) {
      const p = q[i], n = q[(i + 1) % q.length];
      a += p.x * n.y - n.x * p.y;
    }
    return a / 2;
  }

  // 左上・右上・右下・左下 の順にそろえる
  function orderQuad(q) {
    let pts = q.slice();
    if (polyArea(pts) < 0) pts.reverse();
    let s = 0;
    for (let i = 1; i < 4; i++) if (pts[i].x + pts[i].y < pts[s].x + pts[s].y) s = i;
    return [0, 1, 2, 3].map(k => pts[(s + k) % 4]);
  }

  // 指で動かした後の四隅（順番がねじれていても直す）
  function normalizeQuad(corners) {
    const cx = corners.reduce((s, p) => s + p.x, 0) / 4;
    const cy = corners.reduce((s, p) => s + p.y, 0) / 4;
    const sorted = corners.map(p => ({ x: p.x, y: p.y }))
      .sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    return orderQuad(sorted);
  }

  function defaultQuad() {
    return [{ x: 0.08, y: 0.08 }, { x: 0.92, y: 0.08 }, { x: 0.92, y: 0.92 }, { x: 0.08, y: 0.92 }];
  }
  function fullQuad() {
    return [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  }

  // ---------- 2. 四隅の検出（縮小画像で） ----------
  function detectQuad(preview) {
    const S = 480;
    const sc = Math.min(1, S / Math.max(preview.width, preview.height));
    const w = Math.max(8, Math.round(preview.width * sc)), h = Math.max(8, Math.round(preview.height * sc));
    const c = makeCanvas(w, h);
    const cx = ctx2d(c);
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(preview, 0, 0, w, h);
    const d = cx.getImageData(0, 0, w, h).data;
    freeCanvas(c);

    const N = w * h;
    // 紙 ＝ 明るくて色が薄い。明るさ − 色の濃さ で「紙らしさ」を出す
    let g = new Float32Array(N);
    for (let i = 0, p = 0; i < N; i++, p += 4) {
      const r = d[p], gg = d[p + 1], b = d[p + 2];
      const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
      g[i] = 0.299 * r + 0.587 * gg + 0.114 * b - 0.6 * (mx - mn);
    }
    g = boxBlurF(boxBlurF(g, w, h, 2), w, h, 2);
    const hist = new Uint32Array(256);
    for (let i = 0; i < N; i++) hist[g[i] < 0 ? 0 : g[i] > 255 ? 255 : g[i] | 0]++;
    const t = otsu(hist, N);
    let mask = new Uint8Array(N);
    for (let i = 0; i < N; i++) mask[i] = g[i] > t ? 1 : 0;
    mask = morph(mask, w, h, 2, false); // 小さなゴミを消す
    mask = morph(mask, w, h, 2, true);

    const comp = bestComponent(mask, w, h);
    if (!comp || comp.area < N * 0.04 || comp.area > N * 0.97) return null;

    const pts = [];
    for (let y = 0; y < h; y++) {
      let minX = -1, maxX = -1;
      const o = y * w;
      for (let x = 0; x < w; x++) {
        if (comp.lab[o + x] === comp.label) { if (minX < 0) minX = x; maxX = x; }
      }
      if (minX >= 0) {
        pts.push({ x: minX, y }, { x: minX, y: y + 1 }, { x: maxX + 1, y }, { x: maxX + 1, y: y + 1 });
      }
    }
    const hull = simplifyHull(convexHull(pts), 48);
    const q = maxQuad(hull);
    if (!q || Math.abs(polyArea(q)) < N * 0.04) return null;
    return orderQuad(q).map(p => ({ x: clamp01(p.x / w), y: clamp01(p.y / h) }));
  }

  // ---------- 3. 台形補正（フル解像度） ----------
  function solve(A, b) {
    const n = b.length;
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]];
      [b[c], b[p]] = [b[p], b[c]];
      const dv = A[c][c];
      if (Math.abs(dv) < 1e-12) throw new Error('四隅の位置が正しくありません（4つの点が一直線などになっています）');
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = A[r][c] / dv;
        if (!f) continue;
        for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    return b.map((v, i) => v / A[i][i]);
  }

  function homography(from, to) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = from[i], u = to[i].x, v = to[i].y;
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const h = solve(A, b);
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function warp(src, quadPx, outW, outH, ss) {
    const Hm = homography(
      [{ x: 0, y: 0 }, { x: outW, y: 0 }, { x: outW, y: outH }, { x: 0, y: outH }], quadPx);
    const [h0, h1, h2, h3, h4, h5, h6, h7] = Hm;
    const sd = src.data, sw = src.width, sh = src.height;
    const maxX = sw - 1.001, maxY = sh - 1.001;
    const out = new Uint8ClampedArray(outW * outH * 4);
    const offs = ss === 2 ? [0.25, 0.75] : [0.5];
    const no = offs.length, ns = no * no;
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        let r = 0, g = 0, b = 0;
        for (let a = 0; a < no; a++) {
          const v = y + offs[a];
          for (let c = 0; c < no; c++) {
            const u = x + offs[c];
            const wz = h6 * u + h7 * v + 1;
            let sx = (h0 * u + h1 * v + h2) / wz - 0.5;
            let sy = (h3 * u + h4 * v + h5) / wz - 0.5;
            if (sx < 0) sx = 0; else if (sx > maxX) sx = maxX;
            if (sy < 0) sy = 0; else if (sy > maxY) sy = maxY;
            const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
            const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
            const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
            r += sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
            g += sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
            b += sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
          }
        }
        const o = (y * outW + x) * 4;
        out[o] = r / ns; out[o + 1] = g / ns; out[o + 2] = b / ns; out[o + 3] = 255;
      }
    }
    return { data: out, width: outW, height: outH };
  }

  function warpFull(src, corners) {
    const q = corners.map(p => ({ x: p.x * src.width, y: p.y * src.height }));
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const qw = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
    const qh = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
    let s = OUT_LONG / Math.max(qw, qh, 1);
    s = Math.min(s, 3);
    const W = Math.max(16, Math.round(qw * s)), H = Math.max(16, Math.round(qh * s));
    // 縮める倍率が大きいときは 2×2 で平均して、文字のギザギザを防ぐ
    const ss = (1 / s) > 1.4 ? 2 : 1;
    return warp(src, q, W, H, ss);
  }

  // ---------- 4. 背景（影・明るさのムラ）の推定 ----------
  function percentile(arr, p) {
    const a = Float32Array.from(arr).sort();
    return a[Math.min(a.length - 1, Math.floor(a.length * p))];
  }

  function backgroundGrid(img) {
    const { data, width: w, height: h } = img;
    const cell = Math.max(4, Math.round(Math.max(w, h) / 160)); // 2500px なら約16px四方
    const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell), G = gw * gh;
    const R = new Float32Array(G), Gc = new Float32Array(G), B = new Float32Array(G), L = new Float32Array(G);
    const gx = new Int32Array(w);
    for (let x = 0; x < w; x++) gx[x] = (x / cell) | 0;
    // 2×2 の平均を取ってからブロックごとの「一番明るい値」＝ 紙の色
    for (let y = 0; y < h; y += 2) {
      const y1 = Math.min(h - 1, y + 1);
      const gy = ((y / cell) | 0) * gw;
      for (let x = 0; x < w; x += 2) {
        const x1 = Math.min(w - 1, x + 1);
        const p00 = (y * w + x) * 4, p10 = (y * w + x1) * 4, p01 = (y1 * w + x) * 4, p11 = (y1 * w + x1) * 4;
        const r = (data[p00] + data[p10] + data[p01] + data[p11]) / 4;
        const g = (data[p00 + 1] + data[p10 + 1] + data[p01 + 1] + data[p11 + 1]) / 4;
        const b = (data[p00 + 2] + data[p10 + 2] + data[p01 + 2] + data[p11 + 2]) / 4;
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        const gi = gy + gx[x];
        if (r > R[gi]) R[gi] = r;
        if (g > Gc[gi]) Gc[gi] = g;
        if (b > B[gi]) B[gi] = b;
        if (l > L[gi]) L[gi] = l;
      }
    }
    const smooth = (a) => {
      let t = maxFilterF(a, gw, gh, 1);            // 太い文字の部分を周りの紙の色で埋める
      t = boxBlurF(boxBlurF(t, gw, gh, 2), gw, gh, 2); // なめらかにする
      const floor = Math.max(8, percentile(t, 0.95) * 0.25); // 真っ黒な部分で割りすぎない
      for (let i = 0; i < t.length; i++) if (t[i] < floor) t[i] = floor;
      return t;
    };
    return { R: smooth(R), G: smooth(Gc), B: smooth(B), L: smooth(L), gw, gh, cell };
  }

  // ---------- 5. 鮮明化 ----------
  // n = 元の明るさ ÷ 背景の明るさ（紙 ≒ 1.0、文字は小さい値）
  // bp 以下は真っ黒、wp 以上は真っ白、その間を gamma で濃くする（2値化はしない）
  const PARAMS = {
    auto:  s => ({ bp: 0.10 + 0.32 * s, wp: 0.95 - 0.06 * s, gamma: 1.0 + 1.6 * s, sharp: 0.7, gray: true }),
    bw:    s => ({ bp: 0.30 + 0.25 * s, wp: 0.93 - 0.06 * s, gamma: 1.6 + 1.6 * s, sharp: 0.9, gray: true }),
    color: s => ({ bp: 0.05 + 0.20 * s, wp: 0.96 - 0.05 * s, gamma: 1.0 + 0.7 * s, sharp: 0.5, gray: false }),
  };
  const LUT_N = 1024, LUT_MAX = 1.25, LUT_K = (LUT_N - 1) / LUT_MAX;

  function makeLut(p) {
    const lut = new Uint8ClampedArray(LUT_N);
    for (let i = 0; i < LUT_N; i++) {
      const n = i / LUT_K;
      let t = (n - p.bp) / (p.wp - p.bp);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      lut[i] = Math.round(255 * Math.pow(t, p.gamma));
    }
    return lut;
  }

  // 軽いシャープ（アンシャープマスク 3×3）
  function sharpen(src, w, h, amount) {
    if (amount <= 0) return src;
    const tmp = new Uint16Array(w * h), out = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        tmp[o + x] = src[o + (x > 0 ? x - 1 : 0)] + 2 * src[o + x] + src[o + (x < w - 1 ? x + 1 : x)];
      }
    }
    for (let y = 0; y < h; y++) {
      const o = y * w, up = (y > 0 ? y - 1 : 0) * w, dn = (y < h - 1 ? y + 1 : y) * w;
      for (let x = 0; x < w; x++) {
        const blur = (tmp[up + x] + 2 * tmp[o + x] + tmp[dn + x]) / 16;
        const c = src[o + x];
        out[o + x] = c + amount * (c - blur);
      }
    }
    return out;
  }

  function enhance(img, bg, mode, strength) {
    const p = (PARAMS[mode] || PARAMS.auto)(strength / 100);
    const lut = makeLut(p);
    const { data, width: w, height: h } = img;
    const { gw, gh, cell } = bg;
    const X0 = new Int32Array(w), X1 = new Int32Array(w), FX = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      let g = (x + 0.5) / cell - 0.5;
      if (g < 0) g = 0; if (g > gw - 1) g = gw - 1;
      X0[x] = g | 0; X1[x] = Math.min(X0[x] + 1, gw - 1); FX[x] = g - X0[x];
    }
    const rowInfo = (y) => {
      let g = (y + 0.5) / cell - 0.5;
      if (g < 0) g = 0; if (g > gh - 1) g = gh - 1;
      const y0 = g | 0;
      return [y0 * gw, Math.min(y0 + 1, gh - 1) * gw, g - y0];
    };
    const N = w * h;

    // 1チャンネル分：背景で割り算してLUTを通す
    const channel = (bgA, getV) => {
      const out = new Uint8ClampedArray(N);
      for (let y = 0; y < h; y++) {
        const [r0, r1, fy] = rowInfo(y);
        const o = y * w;
        for (let x = 0; x < w; x++) {
          const a = X0[x], b = X1[x], fx = FX[x];
          const top = bgA[r0 + a] + (bgA[r0 + b] - bgA[r0 + a]) * fx;
          const bot = bgA[r1 + a] + (bgA[r1 + b] - bgA[r1 + a]) * fx;
          const B = top + (bot - top) * fy;
          let idx = (getV((o + x) * 4) / B * LUT_K) | 0;
          if (idx > LUT_N - 1) idx = LUT_N - 1;
          out[o + x] = lut[idx];
        }
      }
      return sharpen(out, w, h, p.sharp);
    };

    const rgba = new Uint8ClampedArray(N * 4);
    if (p.gray) {
      const v = channel(bg.L, i => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      for (let i = 0, j = 0; i < N; i++, j += 4) { rgba[j] = rgba[j + 1] = rgba[j + 2] = v[i]; rgba[j + 3] = 255; }
    } else {
      const r = channel(bg.R, i => data[i]);
      const g = channel(bg.G, i => data[i + 1]);
      const b = channel(bg.B, i => data[i + 2]);
      for (let i = 0, j = 0; i < N; i++, j += 4) { rgba[j] = r[i]; rgba[j + 1] = g[i]; rgba[j + 2] = b[i]; rgba[j + 3] = 255; }
    }
    return { data: rgba, width: w, height: h };
  }

  // ---------- 6. ブレ判定 ----------
  // 文字がある部分だけで「細かい変化の強さ ÷ 明暗の差」を見る（薄い印字でも判定がぶれにくい）
  function blurScore(img) {
    const { data, width: w, height: h } = img;
    const w2 = w >> 1, h2 = h >> 1;
    const g = new Float32Array(w2 * h2);
    for (let y = 0; y < h2; y++) {
      for (let x = 0; x < w2; x++) {
        const p = ((2 * y) * w + 2 * x) * 4, q = p + w * 4;
        g[y * w2 + x] = (0.299 * (data[p] + data[p + 4] + data[q] + data[q + 4]) +
          0.587 * (data[p + 1] + data[p + 5] + data[q + 1] + data[q + 5]) +
          0.114 * (data[p + 2] + data[p + 6] + data[q + 2] + data[q + 6])) / 4;
      }
    }
    const T = 24, tiles = [];
    for (let ty = 1; ty + T < h2 - 1; ty += T) {
      for (let tx = 1; tx + T < w2 - 1; tx += T) {
        let s = 0, s2 = 0, l = 0, l2 = 0;
        for (let y = ty; y < ty + T; y++) {
          for (let x = tx; x < tx + T; x++) {
            const i = y * w2 + x, v = g[i];
            const lap = g[i - 1] + g[i + 1] + g[i - w2] + g[i + w2] - 4 * v;
            s += v; s2 += v * v; l += lap; l2 += lap * lap;
          }
        }
        const n = T * T;
        const varG = s2 / n - (s / n) ** 2;
        const varL = l2 / n - (l / n) ** 2;
        if (varG > 100) tiles.push({ varG, ratio: varL / varG });
      }
    }
    if (tiles.length < 4) return null; // 文字が少なすぎて判定できない
    tiles.sort((a, b) => b.varG - a.varG);
    const top = tiles.slice(0, Math.max(4, Math.ceil(tiles.length * 0.3))).map(t => t.ratio).sort((a, b) => a - b);
    return Math.round(top[top.length >> 1] * 100);
  }

  // ---------- 仕上げ ----------
  function toCanvas(img, rotation) {
    const c = makeCanvas(img.width, img.height);
    c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    const r = ((rotation % 4) + 4) % 4;
    if (!r) return c;
    const c2 = makeCanvas(r % 2 ? img.height : img.width, r % 2 ? img.width : img.height);
    const x = c2.getContext('2d');
    x.translate(c2.width / 2, c2.height / 2);
    x.rotate(r * Math.PI / 2);
    x.drawImage(c, -img.width / 2, -img.height / 2);
    freeCanvas(c);
    return c2;
  }

  async function makeThumb(canvas, size = 360) {
    let src = canvas, temp = [];
    while (Math.max(src.width, src.height) > size * 2) {
      const t = makeCanvas(Math.round(src.width / 2), Math.round(src.height / 2));
      t.getContext('2d').drawImage(src, 0, 0, t.width, t.height);
      temp.push(t); src = t;
    }
    const s = Math.min(1, size / Math.max(src.width, src.height));
    const out = makeCanvas(Math.max(1, Math.round(src.width * s)), Math.max(1, Math.round(src.height * s)));
    const cx = out.getContext('2d');
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(src, 0, 0, out.width, out.height);
    temp.forEach(freeCanvas);
    const b = await canvasToBlob(out, 0.8);
    freeCanvas(out);
    return b;
  }

  return {
    decodePhoto, detectQuad, defaultQuad, fullQuad, normalizeQuad, warpFull,
    backgroundGrid, enhance, blurScore, toCanvas, canvasToBlob, makeThumb, freeCanvas,
  };
})();
