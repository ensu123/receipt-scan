'use strict';
/*
 * 文字の読み取り（OCR）
 * - Tesseract.js を iPhone の中で動かす。領収書の画像は外部に送らない。
 *   （初回だけ、読み取りの部品と日本語の辞書データをネットから読み込む。2回目からは保存済みのものを使う）
 * - 読み取った文字から「金額」と「日付」の候補を探す。
 */
const OCR = (() => {
  const LIB_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  let libPromise = null, workerPromise = null, progressCb = null;

  function loadLib() {
    if (window.Tesseract) return Promise.resolve();
    if (!libPromise) {
      libPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = LIB_URL;
        s.onload = () => resolve();
        s.onerror = () => { libPromise = null; reject(new Error('読み取りの部品を読み込めませんでした（ネットにつながっているか確認してください）')); };
        document.head.appendChild(s);
      });
    }
    return libPromise;
  }

  function getWorker() {
    if (!workerPromise) {
      workerPromise = (async () => {
        await loadLib();
        return Tesseract.createWorker('jpn', 1, { logger: m => { if (progressCb) progressCb(m); } });
      })().catch(e => { workerPromise = null; throw e; });
    }
    return workerPromise;
  }

  async function recognize(blob, onProgress) {
    progressCb = onProgress || null;
    const worker = await getWorker();
    const { data } = await worker.recognize(blob);
    return data && data.text ? data.text : '';
  }

  // ---------- 読み取った文字を整える ----------
  function normalizeLine(s) {
    s = s
      .replace(/[０-９Ａ-Ｚａ-ｚ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[，、]/g, ',')
      .replace(/[．]/g, '.')
      .replace(/[／]/g, '/')
      .replace(/[：]/g, ':')
      .replace(/[－−‐]/g, '-')
      .replace(/[￥\\]/g, '¥')
      .replace(/\s+/g, ' ');
    // 日本語の文字のとなりの空白を消す（OCRは1文字ずつ空白を入れることが多い）
    s = s.replace(/([^\x00-\x7F]) /g, '$1').replace(/ ([^\x00-\x7F])/g, '$1');
    // 「¥ 1 , 4 0 0」のように数字が1文字ずつ離れているときは、数字のあいだの空白を消す
    if ((s.match(/(^|\s)[\d,.](?=\s)/g) || []).length >= 3) {
      s = s.replace(/([\d,.¥]) (?=[\d,.])/g, '$1');
    }
    // 数字のまわりの空白・読み間違いを直す
    for (let i = 0; i < 2; i++) {
      s = s.replace(/(\d) ?([,.:/]) ?(\d)/g, '$1$2$3')
        .replace(/¥ (\d)/g, '¥$1')
        .replace(/(\d) 円/g, '$1円')
        .replace(/(\d)[Oo](?=\d)/g, (_, d) => d + '0')
        .replace(/(\d)[lI|](?=\d)/g, (_, d) => d + '1');
    }
    return s.trim();
  }

  // ---------- 日付 ----------
  function pad2(n) { return String(n).padStart(2, '0'); }

  function findDates(lines) {
    const out = [];
    const today = new Date();
    const maxY = today.getFullYear() + 1;
    const add = (y, m, d, idx, pri) => {
      if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > maxY) return;
      const dt = new Date(y, m - 1, d);
      if (dt.getMonth() !== m - 1) return;
      const future = dt - today > 2 * 86400000;
      out.push({ value: `${y}-${pad2(m)}-${pad2(d)}`, pri: pri - (future ? 5 : 0), idx });
    };
    lines.forEach((ln, idx) => {
      const t = ln.replace(/\s*([年月日.\/-])\s*/g, '$1');
      let m;
      const R1 = /(令和|R)(元|\d{1,2})[年.\/-](\d{1,2})[月.\/-](\d{1,2})/g;
      while ((m = R1.exec(t))) add(2018 + (m[2] === '元' ? 1 : Number(m[2])), Number(m[3]), Number(m[4]), idx, 3);
      const R2 = /(?:^|[^\d])((?:19|20)\d{2})[年.\/-](\d{1,2})[月.\/-](\d{1,2})/g;
      while ((m = R2.exec(t))) add(Number(m[1]), Number(m[2]), Number(m[3]), idx, 3);
      const R3 = /(?:^|[^\d令和R])(\d{2})[年.\/-](\d{1,2})[月.\/-](\d{1,2})(?!\d)/g;
      while ((m = R3.exec(t))) add(2000 + Number(m[1]), Number(m[2]), Number(m[3]), idx, 1);
    });
    out.sort((a, b) => b.pri - a.pri || a.idx - b.idx);
    const seen = new Set();
    return out.filter(d => (seen.has(d.value) ? false : (seen.add(d.value), true))).map(d => d.value);
  }

  // ---------- 金額 ----------
  const STRONG = /(合計|総計|総額|お買上|お買い上げ|買上|領収金額|領収額|請求|お支払|支払|税込)/;
  const WEAK = /(金額|計)/;
  const SUB = /小計/;
  const NEG = /(預|釣|つり|お返し|ﾁｪﾝｼﾞ|チェンジ|内税|消費税|税額|税率|対象|外税|%|ポイント|ﾎﾟｲﾝﾄ|pt|残高|値引|割引|点数|数量|個|番号|No\.|NO\.|TEL|Tel|電話|登録|会員)/;

  function stripNonAmounts(t) {
    return t
      .replace(/(令和|R)(元|\d{1,2})[年.\/-]\d{1,2}[月.\/-]\d{1,2}日?/g, ' ')
      .replace(/\d{2,4}[年.\/-]\d{1,2}[月.\/-]\d{1,2}日?/g, ' ')
      .replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ')
      .replace(/\d{2,5}-\d{2,4}-\d{3,4}/g, ' ')
      .replace(/T\d{13}/g, ' ');
  }

  function findAmounts(lines) {
    const map = new Map();
    lines.forEach((ln, idx) => {
      const t = stripNonAmounts(ln);
      const prev = idx > 0 ? lines[idx - 1] : '';
      const re = /(¥ ?)?(\d{1,3}(?:[,.]\d{3})+|\d{1,7})( ?円)?/g;
      let m;
      while ((m = re.exec(t))) {
        const before = t[m.index - 1] || '', after = t[m.index + m[0].length] || '';
        if (/[\d.,]/.test(before) || /[\d%点個枚件]/.test(after)) continue;
        if (after === '.' && /\d/.test(t[m.index + m[0].length + 1] || '')) continue;
        const hasYen = !!(m[1] || m[3]);
        const hasComma = /[,.]/.test(m[2]);
        const value = parseInt(m[2].replace(/[,.]/g, ''), 10);
        if (!value || value > 9999999) continue;
        if (!hasYen && !hasComma && value < 10) continue;
        let score = 0;
        if (hasYen) score += 3;
        if (hasComma) score += 1;
        if (SUB.test(ln)) score += 2;
        else if (STRONG.test(ln)) score += 6;
        else if (WEAK.test(ln)) score += 4;
        else if ((STRONG.test(prev) || WEAK.test(prev)) && !SUB.test(prev) && !NEG.test(prev)) score += 4;
        if (NEG.test(ln)) score -= 6;
        const old = map.get(value);
        if (!old || old.score < score) map.set(value, { value, score, hasYen, hasComma });
      }
    });
    let all = [...map.values()].sort((a, b) => b.score - a.score || b.value - a.value);
    // ¥や円のついた金額があるときは、印のない数字（サイズ・個数など）は候補から外す
    if (all.some(a => a.hasYen)) all = all.filter(a => a.hasYen || a.hasComma);
    let best = all.find(a => a.score >= 4);
    if (!best) {
      const marked = all.filter(a => a.hasYen || a.hasComma).sort((a, b) => b.value - a.value);
      best = marked[0] || all.slice().sort((a, b) => b.value - a.value)[0];
    }
    if (!best) return [];
    return [best.value, ...all.filter(a => a !== best && a.score > -3).map(a => a.value)].slice(0, 6);
  }

  function parse(text) {
    const lines = String(text || '').split(/\r?\n/).map(normalizeLine).filter(Boolean);
    const amounts = findAmounts(lines);
    const dates = findDates(lines);
    return { amounts, dates, amount: amounts[0] ?? null, date: dates[0] ?? null, lines };
  }

  return { recognize, parse };
})();
