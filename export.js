'use strict';
/*
 * 書き出し：ファイル名・CSV・ZIP・PDF を作る（外部の部品は使わない）
 */
const Exporter = (() => {
  const enc = new TextEncoder();

  // 例：2026-10-05_2100円_ヤマト運輸
  function baseName(r) {
    const payee = (r.payee || '').replace(/[\\/:*?"<>|\s　]+/g, '').slice(0, 30);
    return `${r.date}_${r.amount || 0}円${payee ? '_' + payee : ''}`;
  }

  // 同じ名前が重なったら _2, _3 をつける
  function uniqueNamer() {
    const used = new Map();
    return (name, ext) => {
      const n = (used.get(name) || 0) + 1;
      used.set(name, n);
      return (n === 1 ? name : `${name}_${n}`) + ext;
    };
  }

  // Excel で文字化けしない CSV（UTF-8 の BOM 付き・改行は CRLF）
  function makeCsv(recs) {
    const esc = v => {
      const s = String(v ?? '');
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = [['日付', '金額', '支払先', '勘定科目', 'メモ']];
    for (const r of recs) rows.push([r.date, r.amount || 0, r.payee || '', r.category || '', r.memo || '']);
    return new Blob(['\uFEFF' + rows.map(row => row.map(esc).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv' });
  }

  // ---------- ZIP（圧縮なし。画像はもともと圧縮済みなので十分） ----------
  let crcTab = null;
  function crc32(u8) {
    if (!crcTab) {
      crcTab = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        crcTab[n] = c >>> 0;
      }
    }
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = crcTab[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function dosDateTime(d) {
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }

  // entries: [{ name, data: Uint8Array }]
  function makeZip(entries) {
    const parts = [], central = [];
    let offset = 0;
    const { time, date } = dosDateTime(new Date());
    for (const e of entries) {
      const name = enc.encode(e.name);
      const crc = crc32(e.data), size = e.data.length;
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true); // ファイル名は UTF-8
      lh.setUint16(8, 0, true);
      lh.setUint16(10, time, true);
      lh.setUint16(12, date, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, size, true);
      lh.setUint32(22, size, true);
      lh.setUint16(26, name.length, true);
      lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), name, e.data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true);
      ch.setUint16(12, time, true);
      ch.setUint16(14, date, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, size, true);
      ch.setUint32(24, size, true);
      ch.setUint16(28, name.length, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + size;
    }
    const cdSize = central.reduce((s, a) => s + a.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  }

  // ---------- PDF（A4 縦・1ページに領収書1枚＋日付・金額・支払先） ----------
  function imageSize(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve({ w: img.naturalWidth, h: img.naturalHeight }); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした')); };
      img.src = url;
    });
  }

  // 上の見出し部分（日本語の文字は画像にして入れる）
  async function headerJpeg(r, jpDate) {
    const W = 1654, H = 230;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
    const font = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Yu Gothic",Meiryo,sans-serif';
    x.fillStyle = '#000';
    x.font = `bold 64px ${font}`;
    x.fillText(`${jpDate(r.date)}　¥${Number(r.amount || 0).toLocaleString('ja-JP')}`, 10, 74);
    x.font = `46px ${font}`;
    x.fillText(`${r.payee || '（支払先なし）'}　／　${r.category || '科目なし'}`, 10, 146);
    if (r.memo) { x.font = `36px ${font}`; x.fillStyle = '#444'; x.fillText(`メモ：${r.memo}`.slice(0, 60), 10, 204); }
    x.fillStyle = '#999'; x.fillRect(0, H - 3, W, 3);
    const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
    c.width = 0; c.height = 0;
    return { data: new Uint8Array(await blob.arrayBuffer()), w: W, h: H };
  }

  // items: [{ rec, img: Blob }]
  async function makePdf(items, jpDate, onProgress) {
    const PW = 595.28, PH = 841.89, M = 28, GAP = 10;
    const pages = [];
    for (let i = 0; i < items.length; i++) {
      if (onProgress) onProgress(i + 1, items.length);
      const { rec, img } = items[i];
      const size = await imageSize(img);
      pages.push({ img: new Uint8Array(await img.arrayBuffer()), iw: size.w, ih: size.h, head: await headerJpeg(rec, jpDate) });
    }
    const chunks = [];
    let pos = 0;
    const offsets = [];
    const push = x => { const b = typeof x === 'string' ? enc.encode(x) : x; chunks.push(b); pos += b.length; };
    const obj = (num, dict, stream) => {
      offsets[num] = pos;
      push(`${num} 0 obj\n${dict}`);
      if (stream) { push('\nstream\n'); push(stream); push('\nendstream'); }
      push('\nendobj\n');
    };
    const f = v => v.toFixed(2);
    push('%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n');
    const n = pages.length, total = 2 + n * 4;
    const kids = pages.map((_, i) => `${3 + i * 4} 0 R`).join(' ');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
    pages.forEach((p, i) => {
      const base = 3 + i * 4;
      const cw = PW - 2 * M;
      const hh = cw * p.head.h / p.head.w;
      const hy = PH - M - hh;
      const availH = hy - GAP - M;
      const s = Math.min(cw / p.iw, availH / p.ih);
      const iw = p.iw * s, ih = p.ih * s;
      const ix = M + (cw - iw) / 2, iy = hy - GAP - ih;
      const content = enc.encode(
        `q ${f(cw)} 0 0 ${f(hh)} ${f(M)} ${f(hy)} cm /Hd Do Q\n` +
        `q ${f(iw)} 0 0 ${f(ih)} ${f(ix)} ${f(iy)} cm /Im Do Q\n`);
      obj(base, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(PW)} ${f(PH)}] ` +
        `/Resources << /XObject << /Im ${base + 2} 0 R /Hd ${base + 3} 0 R >> >> /Contents ${base + 1} 0 R >>`);
      obj(base + 1, `<< /Length ${content.length} >>`, content);
      obj(base + 2, `<< /Type /XObject /Subtype /Image /Width ${p.iw} /Height ${p.ih} /ColorSpace /DeviceRGB ` +
        `/BitsPerComponent 8 /Filter /DCTDecode /Length ${p.img.length} >>`, p.img);
      obj(base + 3, `<< /Type /XObject /Subtype /Image /Width ${p.head.w} /Height ${p.head.h} /ColorSpace /DeviceRGB ` +
        `/BitsPerComponent 8 /Filter /DCTDecode /Length ${p.head.data.length} >>`, p.head.data);
    });
    const xref = pos;
    let x = `xref\n0 ${total + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= total; i++) x += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    push(x);
    push(`trailer\n<< /Size ${total + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }

  // ---------- iPhone の共有画面を開く（使えないパソコンなどではダウンロード） ----------
  function canShareFiles(files) {
    try { return !!(navigator.canShare && navigator.canShare({ files })); } catch (_) { return false; }
  }

  // この関数はボタンを押した直後（同じ操作の中）で呼ぶこと
  async function shareNow(files, title) {
    if (canShareFiles(files)) {
      try {
        await navigator.share({ files, title });
        return 'shared';
      } catch (e) {
        if (e && e.name === 'AbortError') return 'cancel';
        if (e && e.name === 'NotAllowedError') return 'retry';
        throw e;
      }
    }
    for (const file of files) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
    return 'downloaded';
  }

  return { baseName, uniqueNamer, makeCsv, makeZip, makePdf, shareNow, canShareFiles };
})();
