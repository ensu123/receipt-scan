'use strict';
/*
 * 書き出し：ファイル名・CSV・ZIP・PDF を作る（外部の部品は使わない）
 */
const Exporter = (() => {
  const enc = new TextEncoder();

  // 例：2026-10-05_2100円_ヤマト運輸 / 請求書は 2026-10-31_請求書_50000円_〇〇修理
  function baseName(r) {
    const payee = (r.payee || '').replace(/[\\/:*?"<>|\s　]+/g, '').slice(0, 30);
    return `${r.date}_${r.kind === 'invoice' ? '請求書_' : ''}${r.amount || 0}円${payee ? '_' + payee : ''}`;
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

  // ---------- ZIP を読む（スタッフから受け取ったファイル用） ----------
  async function readZip(blob) {
    const u = new Uint8Array(await blob.arrayBuffer());
    const dv = new DataView(u.buffer);
    let e = -1;
    for (let i = u.length - 22; i >= Math.max(0, u.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
    }
    if (e < 0) throw new Error('ZIP ファイルではありません');
    const n = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    const dec = new TextDecoder();
    const files = new Map();
    for (let i = 0; i < n; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('ファイルが壊れています');
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      const off = dv.getUint32(p + 42, true);
      const name = dec.decode(u.subarray(p + 46, p + 46 + nl));
      const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
      files.set(name, { method, data: u.subarray(start, start + csize) });
      p += 46 + nl + xl + cl;
    }
    return {
      names: [...files.keys()],
      async get(name) {
        const f = files.get(name);
        if (!f) return null;
        if (f.method === 0) return f.data;
        if (f.method === 8) {
          if (!window.DecompressionStream) throw new Error('この端末では圧縮された ZIP を読めません');
          const s = new Blob([f.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
          return new Uint8Array(await new Response(s).arrayBuffer());
        }
        throw new Error('対応していない形式の ZIP です');
      },
    };
  }

  // ---------- Excel（.xlsx）を作る ----------
  // rows: [{ date, amount, payee, category, owner, memo, image }]
  function xmlEsc(s) {
    return String(s ?? '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
      .replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }
  function excelDate(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    if (!m) return null;
    return (Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000;
  }

  // 領収書シートの列（前の版と同じ並び）
  const RECEIPT_COLUMNS = [
    { head: '日付', key: 'date', type: 'date', width: 12 },
    { head: '金額', key: 'amount', type: 'money', width: 12, total: true },
    { head: '支払先', key: 'payee', width: 26 },
    { head: '勘定科目', key: 'category', width: 14 },
    { head: '登録者', key: 'owner', width: 12 },
    { head: 'メモ', key: 'memo', width: 30 },
    { head: '画像ファイル名', key: 'image', width: 44 },
  ];

  // sheets: [{ name, columns: [{ head, key, type: 'date'|'money'|undefined, width, total }], rows }]
  // 前の版の呼び方 makeXlsx(rows, sheetName) もそのまま使える
  function makeXlsx(sheetsOrRows, sheetName) {
    const sheets = Array.isArray(sheetsOrRows) && sheetsOrRows.length && sheetsOrRows[0].columns
      ? sheetsOrRows
      : [{ name: sheetName || '領収書', columns: RECEIPT_COLUMNS, rows: sheetsOrRows || [] }];
    const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
    const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const str = (ref, v, s) => `<c r="${ref}" t="inlineStr"${s ? ` s="${s}"` : ''}><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
    const num = (ref, v, s) => `<c r="${ref}"${s ? ` s="${s}"` : ''}><v>${v}</v></c>`;
    const col = i => String.fromCharCode(65 + i);

    function sheetXml({ columns, rows }) {
      let data = `<row r="1">${columns.map((c, i) => str(col(i) + '1', c.head, 1)).join('')}</row>`;
      const totals = columns.map(() => 0);
      rows.forEach((r, ri) => {
        const n = ri + 2;
        data += `<row r="${n}">` + columns.map((c, i) => {
          const ref = col(i) + n, v = r[c.key];
          if (c.type === 'date') {
            const d = excelDate(v);
            return d === null ? str(ref, v || '') : num(ref, d, 2);
          }
          if (c.type === 'money') { totals[i] += Number(v) || 0; return num(ref, Number(v) || 0, 3); }
          return str(ref, v);
        }).join('') + '</row>';
      });
      const tr = rows.length + 2;
      data += `<row r="${tr}">${str('A' + tr, '合計', 1)}` + columns.map((c, i) => (c.total && i > 0
        ? `<c r="${col(i)}${tr}" s="4"><f>SUM(${col(i)}2:${col(i)}${Math.max(2, tr - 1)})</f><v>${totals[i]}</v></c>` : '')).join('') + '</row>';
      return X + `<worksheet xmlns="${NS}">` +
        '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        `<cols>${columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 14}" customWidth="1"/>`).join('')}</cols>` +
        `<sheetData>${data}</sheetData></worksheet>`;
    }

    const usedNames = new Set();
    const sheetNames = sheets.map((s, i) => {
      let nm = String(s.name || `シート${i + 1}`).replace(/[\[\]:*?\/\\]/g, '').slice(0, 31) || `シート${i + 1}`;
      while (usedNames.has(nm)) nm = (nm.slice(0, 28) + '_' + (i + 1));
      usedNames.add(nm);
      return nm;
    });
    const workbook = X + `<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
      sheetNames.map((nm, i) => `<sheet name="${xmlEsc(nm)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>';
    const wbRels = X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
      `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      '</Relationships>';
    const rootRels = X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>';
    const types = X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>';
    // 書式：0=標準 1=太字 2=日付 3=金額(3桁区切り) 4=太字の金額
    const styles = X + `<styleSheet xmlns="${NS}">` +
      '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy/mm/dd"/></numFmts>' +
      '<fonts count="2"><font><sz val="11"/><name val="Yu Gothic"/><family val="3"/><charset val="128"/></font>' +
      '<font><b/><sz val="11"/><name val="Yu Gothic"/><family val="3"/><charset val="128"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="5">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="3" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
      '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
    const zip = makeZip([
      { name: '[Content_Types].xml', data: enc.encode(types) },
      { name: '_rels/.rels', data: enc.encode(rootRels) },
      { name: 'xl/workbook.xml', data: enc.encode(workbook) },
      { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(wbRels) },
      { name: 'xl/styles.xml', data: enc.encode(styles) },
      ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc.encode(sheetXml(s)) })),
    ]);
    return new Blob([zip], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  return { baseName, uniqueNamer, makeCsv, makeZip, readZip, makeXlsx, RECEIPT_COLUMNS, makePdf, shareNow, canShareFiles };
})();
