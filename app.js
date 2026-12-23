'use strict';
/* 画面の動き（撮影 → 四隅 → 仕上がり → 入力 → 保存、一覧、設定） */

const APP_VERSION = '0.5.3';
const JPEG_QUALITY = 0.92;
// 古い名前 → マネーフォワードの名前（前の版で保存した科目を読み替える）
const CATEGORY_RENAME = { '消耗品費': '備品・消耗品費' };
const DEFAULT_SETTINGS = {
  categories: ['仕入高', '荷造運賃', '備品・消耗品費', '旅費交通費', '通信費', '雑費'],
  guideCache: null,   // 最後に読み込んだ勘定科目ガイド（電波がないとき用）
  guideAdded: [],     // ガイドから科目の選択肢に足した名前（設定で消したら、もう足さない）
  catMigrated: 0,     // 科目名の読み替えを済ませたか
  blurThreshold: 30,
  lastMode: 'auto',
  lastStrength: 50,
  lastCategory: '',
  lastKind: 'receipt', // 最後に選んだ種類（領収書／請求書）
  userName: '',     // 使う人の名前（登録者）
  deviceId: '',     // この iPhone の番号（自分の領収書かスタッフの領収書かを見分ける）
};
const SHARE_FORMAT = 'receipt-scan-share';
const INVOICE_CATEGORY = '業務委託料'; // 請求書（委託修理）の最初の勘定科目

const $ = sel => document.querySelector(sel);
const state = {
  screen: 'home',
  settings: null,
  cap: null,      // 撮影〜加工中のデータ
  form: null,     // 入力画面のデータ
  formUrl: null,
  listMonth: null,
  listUrls: [],
};
let cornerEditor, resultZoom, viewerZoom, viewerUrl = null;

// ---------- 小さな道具 ----------
function pad2(n) { return String(n).padStart(2, '0'); }
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function ymOf(date) { return date.slice(0, 7); }
// 請求書の支払予定日：請求日の翌月15日（末締め・翌月15日払い）
function nextMonth15(date) {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(date || '');
  if (!m) return '';
  const d = new Date(+m[1], +m[2], 15);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-15`;
}
function isInvoice(r) { return !!r && r.kind === 'invoice'; }
function kindOf(r) { return isInvoice(r) ? 'invoice' : 'receipt'; }
function kindWord(k) { return k === 'invoice' ? '請求書' : '領収書'; }
function shortDate(date) { const [, m, d] = (date || '').split('-'); return m ? `${Number(m)}/${Number(d)}` : ''; }
function yen(n) { return '¥' + Number(n || 0).toLocaleString('ja-JP'); }
function parseAmount(s) {
  s = String(s || '')
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[^0-9]/g, '');
  return s ? parseInt(s, 10) : null;
}
function fmtAmountInput(s) { const n = parseAmount(s); return n === null ? '' : n.toLocaleString('ja-JP'); }
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function jpDate(date) {
  const d = new Date(date + 'T00:00:00');
  const w = '日月火水木金土'[d.getDay()];
  return `${d.getMonth() + 1}月${d.getDate()}日(${w})`;
}
// 画面に「処理中」を描かせてから重い処理に入るための待ち
function paint() { return new Promise(r => requestAnimationFrame(() => setTimeout(r, 30))); }
function busy(text) {
  if (text) { $('#busyText').textContent = text; $('#busy').hidden = false; }
  else $('#busy').hidden = true;
}
let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
function showError(err, what) {
  console.error(err);
  const msg = err && err.message ? err.message : String(err);
  let hint = '';
  if (/quota|容量/i.test(msg)) hint = '\n\niPhoneの空き容量が足りない可能性があります。';
  alert(`${what}に失敗しました。\n${msg}${hint}`);
}

// ---------- 設定 ----------
async function loadSettings() {
  const s = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    s[k] = await DB.getSetting(k, JSON.parse(JSON.stringify(DEFAULT_SETTINGS[k])));
  }
  state.settings = s;
  if (!s.deviceId) await setSetting('deviceId', 'd' + newId() + Math.random().toString(36).slice(2, 8));
}

// 自分（この iPhone）で登録した領収書か
function isMine(r) { return !r.deviceId || r.deviceId === state.settings.deviceId; }
function ownerOf(r) { return isMine(r) ? (state.settings.userName || r.owner || '自分') : (r.owner || '不明'); }
function setSetting(k, v) {
  state.settings[k] = v;
  return DB.setSetting(k, v).catch(e => console.error(e));
}

// ---------- 画面の切り替え ----------
const SCREENS = {
  home:     { title: '領収書スキャン', tab: 'home' },
  corners:  { title: '四隅を合わせる', back: true, flow: true },
  result:   { title: '仕上がりの確認', back: true, flow: true },
  form:     { title: '内容の入力', back: true, flow: true },
  list:     { title: '領収書の一覧', tab: 'list' },
  settings: { title: '設定', tab: 'settings' },
  help:     { title: '使い方', back: true },
  guide:    { title: '勘定科目ガイド', back: true },
};
function show(name, title) {
  const conf = SCREENS[name];
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === 'scr-' + name));
  state.screen = name;
  $('#title').textContent = title || conf.title;
  $('#backBtn').hidden = !conf.back;
  document.body.classList.toggle('flow', !!conf.flow);
  document.querySelectorAll('#tabbar button').forEach(b => b.classList.toggle('on', b.dataset.tab === conf.tab));
  $('#main').scrollTop = 0;
}

async function openTab(tab) {
  try {
    if (tab === 'home') await renderHome();
    if (tab === 'list') await renderList();
    if (tab === 'settings') renderSettings();
  } catch (e) { showError(e, '表示'); }
  show(tab);
}

async function goBack() {
  const cap = state.cap;
  switch (state.screen) {
    case 'corners':
      if (cap && cap.purpose === 'redo') { discardCap(); openForm(); }
      else if (confirm('撮影した写真を使わずに戻りますか？')) { discardCap(); state.form = null; await openTab('home'); }
      break;
    case 'result':
      show('corners');
      await paint();
      cornerEditor.resize();
      break;
    case 'form':
      if (state.form && state.form.mode === 'new') { readForm(); show('result'); resultZoom.fit(); }
      else {
        readForm();
        if (isFormDirty() && !confirm('変更を保存せずに戻りますか？')) return;
        closeForm();
        await openTab('list');
      }
      break;
    case 'help':
      await openTab(state.helpFrom || 'home');
      break;
    case 'guide':
      closeGuide();
      break;
  }
}

function openHelp() {
  if (state.screen !== 'help') state.helpFrom = state.screen;
  show('help');
}

// ---------- 勘定科目ガイド（中身は guide.json） ----------
function normText(s) {
  // 全角・半角、ひらがな・カタカナ、大文字・小文字の違いをなくしてから比べる
  return String(s || '').normalize('NFKC').toLowerCase()
    .replace(/[\u3041-\u3096]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[\s　・･\-ー－]/g, '');
}
function stripParen(s) { return String(s || '').replace(/[（(][^）)]*[）)]/g, '').trim(); }

function setGuide(g) {
  if (!g || !Array.isArray(g.categories)) return false;
  // 自動提案に使う言葉（長い言葉ほど優先）
  for (const c of g.categories) {
    const words = new Set();
    for (const k of c.keywords || []) if (normText(k).length >= 2) words.add(normText(k));
    for (const e of c.examples || []) { const w = normText(stripParen(e)); if (w.length >= 2) words.add(w); }
    c._words = [...words];
    c._stores = (c.stores || []).map(normText).filter(w => w.length >= 2);
    c._search = [c.name, c.desc, ...(c.examples || []), ...(c.keywords || []), ...(c.stores || [])].map(normText);
  }
  g._ignore = (g.ignore || []).map(normText).filter(Boolean);
  state.guide = g;
  return true;
}

async function loadGuide() {
  try {
    const res = await fetch('guide.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const g = await res.json();
    if (setGuide(g)) {
      const plain = JSON.parse(JSON.stringify(g, (k, v) => (k.startsWith('_') ? undefined : v)));
      setSetting('guideCache', plain);
    }
  } catch (e) {
    console.warn('guide', e);
    if (!state.guide && state.settings.guideCache) setGuide(state.settings.guideCache);
  }
  if (state.guide) await addGuideCategories();
  if (state.screen === 'guide') renderGuide();
}

// ガイドにある科目を、入力画面の選択肢に足す（設定で消したものは足さない）
async function addGuideCategories() {
  const cats = [...state.settings.categories];
  const added = [...(state.settings.guideAdded || [])];
  let changed = false;
  for (const c of state.guide.categories) {
    if (cats.includes(c.name) || added.includes(c.name)) continue;
    cats.push(c.name); added.push(c.name); changed = true;
  }
  if (!changed) return;
  // ガイドの順番に並べ直す（自分で足した科目はうしろ）
  const order = state.guide.categories.map(c => c.name);
  const sorted = order.filter(n => cats.includes(n)).concat(cats.filter(n => !order.includes(n)));
  cats.splice(0, cats.length, ...sorted);
  await setSetting('categories', cats);
  await setSetting('guideAdded', added);
  if (state.screen === 'form') fillCategorySelect($('#fCategory').value);
}

function guideContact() { return (state.guide && state.guide.contact) || '社長'; }

// 文字の中からガイドの言葉を探す → { name, word } または null
// field: '_words'（品目の言葉）か '_stores'（お店の名前）
function matchGuide(text, field = '_words') {
  const g = state.guide;
  if (!g || !text) return null;
  const lines = String(text).split(/\n/).map(normText)
    .filter(l => l && !g._ignore.some(w => l.includes(w)));
  const t = lines.join('\n');
  let best = null;
  for (const c of g.categories) {
    for (const w of c[field] || []) {
      if (t.includes(w) && (!best || w.length > best.len)) best = { name: c.name, word: w, len: w.length };
    }
  }
  return best;
}

function suggestCategory() {
  const f = state.form;
  if (!f || !state.guide) return;
  f.auto = f.auto || {};
  f.touched = f.touched || {};
  if (f.touched.category) return;                       // 自分で選んだら変えない
  if (f.data && f.data.kind === 'invoice') return;      // 請求書は「業務委託料」から始める
  if (f.mode === 'edit' && !f.auto.category && $('#fCategory').value) return; // 保存済みの科目は変えない
  // 品目の言葉を 支払先 → メモ → 読み取った文字 の順に探し、なければお店の名前で探す
  const srcs = [$('#fPayee').value, $('#fMemo').value, f.ocrText];
  let hit = null;
  for (const field of ['_words', '_stores']) {
    for (const s of srcs) { hit = matchGuide(s, field); if (hit) break; }
    if (hit) break;
  }
  if (!hit) return;
  if (![...$('#fCategory').options].some(o => o.value === hit.name)) fillCategorySelect(hit.name);
  $('#fCategory').value = hit.name;
  f.auto.category = hit.name;
  f.autoWord = hit.word;
  readForm();
  renderCategoryNote();
}

function renderCategoryNote() {
  const f = state.form;
  const on = !!(f && f.auto && f.auto.category && $('#fCategory').value === f.auto.category);
  $('#fCategory').classList.toggle('auto', on);
  $('#categoryAutoNote').hidden = !on;
  if (on) $('#categoryAutoNote').textContent = `ガイドから提案：${f.auto.category}（違ったら選び直してください）`;
}

function openGuide() {
  if (state.screen !== 'guide') {
    state.guideFrom = state.screen;
    state.guideFromTitle = $('#title').textContent;
    if (state.screen === 'form') readForm();
  }
  $('#guideSearch').value = '';
  renderGuide();
  show('guide');
  if (!state.guide) loadGuide();
}

function closeGuide() {
  const from = state.guideFrom || 'home';
  if (from === 'form' && state.form) { show('form', state.guideFromTitle); renderCategoryNote(); }
  else openTab(['home', 'list', 'settings'].includes(from) ? from : 'home');
}

function pickFromGuide(name) {
  if (state.guideFrom !== 'form' || !state.form) return;
  if (![...$('#fCategory').options].some(o => o.value === name)) fillCategorySelect(name);
  $('#fCategory').value = name;
  markUser('category');
  readForm();
  closeGuide();
  toast(`勘定科目を「${name}」にしました`);
}

function renderGuide() {
  const box = $('#guideList');
  const g = state.guide;
  const q = normText($('#guideSearch').value);
  const contact = guideContact();
  $('#guideContact').textContent = `どれにも当てはまらないとき・わからないときは、${contact}に確認してください。`;
  box.innerHTML = '';
  $('#guideAnswer').hidden = true;
  if (!g) {
    box.innerHTML = '<p class="sub">ガイドを読み込めませんでした。電波のよい所で開き直してください。</p>';
    return;
  }
  const fromForm = state.guideFrom === 'form' && !!state.form;
  const hits = g.categories.filter(c => !q || c._search.some(s => s.includes(q))
    || c._words.some(w => q.includes(w)) || c._stores.some(w => q.includes(w)));
  if (q) {
    const ans = $('#guideAnswer');
    ans.hidden = false;
    if (hits.length) {
      ans.className = 'guide-answer ok';
      ans.textContent = `「${$('#guideSearch').value.trim()}」は → ${hits.map(c => c.name).join(' / ')}`;
    } else {
      ans.className = 'guide-answer none';
      ans.textContent = `「${$('#guideSearch').value.trim()}」はガイドに見つかりませんでした。わからないときは${contact}に確認してください。`;
    }
  }
  for (const c of hits) {
    const card = document.createElement('div');
    card.className = 'card guide-card';
    const h = document.createElement('h2');
    h.textContent = c.name;
    card.appendChild(h);
    if (c.desc) {
      const p = document.createElement('p');
      p.className = 'sub';
      p.textContent = c.desc;
      card.appendChild(p);
    }
    const ex = document.createElement('div');
    ex.className = 'guide-ex';
    for (const e of c.examples || []) {
      const s = document.createElement('span');
      s.textContent = e;
      if (q && normText(e).includes(q)) s.className = 'hit';
      ex.appendChild(s);
    }
    card.appendChild(ex);
    if (c.stores && c.stores.length) {
      const st = document.createElement('p');
      st.className = 'guide-stores';
      st.textContent = 'お店の例：' + c.stores.join('、');
      card.appendChild(st);
    }
    if (fromForm) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn small primary';
      b.textContent = 'この科目にする';
      b.onclick = () => pickFromGuide(c.name);
      card.appendChild(b);
    }
    box.appendChild(card);
  }
}

// 前の版の科目名（消耗品費）をマネーフォワードの名前に読み替える（1回だけ）
async function migrateCategories() {
  if (state.settings.catMigrated >= 1) return;
  const cats = [];
  for (const c of state.settings.categories) {
    const n = CATEGORY_RENAME[c] || c;
    if (!cats.includes(n)) cats.push(n);
  }
  await setSetting('categories', cats);
  if (CATEGORY_RENAME[state.settings.lastCategory]) await setSetting('lastCategory', CATEGORY_RENAME[state.settings.lastCategory]);
  for (const r of await DB.allReceipts()) {
    // 更新日時は変えない（スタッフの「まだ送っていない分」に入らないように）
    if (CATEGORY_RENAME[r.category]) await DB.saveReceipt(Object.assign({}, r, { category: CATEGORY_RENAME[r.category] }), {});
  }
  await setSetting('catMigrated', 1);
}

// ---------- 使う人の名前 ----------
function askName(first) {
  return new Promise(resolve => {
    $('#sheetTitle').textContent = first ? 'はじめに：使う人の名前を入れてください' : '使う人の名前';
    $('#sheetText').textContent = '領収書を保存するとき「登録者」として記録されます。\nスタッフとデータをやり取りするとき、誰の領収書かわかるようにするためです。';
    const box = $('#sheetButtons');
    box.innerHTML = '';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'sheet-input';
    inp.placeholder = '例：山田';
    inp.value = state.settings.userName || '';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn primary';
    ok.textContent = '決定';
    const later = document.createElement('button');
    later.type = 'button';
    later.className = 'btn';
    later.textContent = 'あとで';
    const close = v => { $('#sheet').hidden = true; resolve(v); };
    ok.onclick = () => {
      const v = inp.value.trim();
      if (!v) { inp.focus(); return; }
      close(v);
    };
    later.onclick = () => close(null);
    box.append(inp, ok, later);
    $('#sheet').hidden = false;
  });
}

async function saveUserName(name) {
  const old = state.settings.userName;
  await setSetting('userName', name);
  // 自分の領収書の「登録者」もそろえる
  const all = await DB.allReceipts();
  for (const r of all) {
    if (isMine(r) && r.owner !== name) {
      await DB.saveReceipt(Object.assign({}, r, { owner: name, deviceId: state.settings.deviceId }), {});
    }
  }
  if (old !== name) toast(`名前を「${name}」にしました`);
}

async function ensureName() {
  if (state.settings.userName) return true;
  const v = await askName(true);
  if (!v) return false;
  await saveUserName(v);
  return true;
}

// ---------- 撮影 ----------
async function onFilePicked(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  busy('写真を読み込んでいます…');
  await paint();
  try {
    // iPhone では選んだファイルが後で読めなくなることがあるので、すぐに中身を取り出す
    const buf = await file.arrayBuffer();
    const origBlob = new Blob([buf], { type: file.type || 'image/jpeg' });
    state.form = null;
    await startCapture({ origBlob, purpose: 'new' });
  } catch (e) {
    showError(e, '写真の読み込み');
  } finally {
    input.value = '';
    busy(false);
  }
}

async function startCapture({ origBlob, purpose, recordId, edit }) {
  discardCap();
  const { src, preview } = await Imaging.decodePhoto(origBlob);
  let corners = edit && edit.corners, found = true;
  if (!corners) {
    corners = Imaging.detectQuad(preview);
    if (!corners) { found = false; corners = Imaging.defaultQuad(); }
  }
  state.cap = {
    id: newId(), origBlob, src, preview, corners, purpose, recordId,
    mode: (edit && edit.mode) || state.settings.lastMode,
    strength: edit && edit.strength != null ? edit.strength : state.settings.lastStrength,
    rotation: (edit && edit.rotation) || 0,
  };
  $('#cornerHint').textContent = found
    ? '●を指で動かして、領収書の四隅に合わせてください'
    : '⚠️ 四隅を自動で見つけられませんでした。●を指で動かして合わせてください';
  show('corners');
  await paint();
  cornerEditor.load(preview, corners);
}

function discardCap() {
  const c = state.cap;
  if (!c) return;
  if (c.preview) Imaging.freeCanvas(c.preview);
  if (c.outUrl) URL.revokeObjectURL(c.outUrl);
  state.cap = null;
  resultZoom.clear();
}

// 四隅を決めて補正
async function confirmCorners() {
  const cap = state.cap;
  if (!cap) return;
  cap.corners = Imaging.normalizeQuad(cornerEditor.corners);
  busy('真上から見た形に補正しています…');
  await paint();
  try {
    cap.warped = null; cap.enh = null; cap.enhKey = null;
    cap.warped = Imaging.warpFull(cap.src, cap.corners);
    busy('文字をくっきりさせています…');
    await paint();
    cap.bg = Imaging.backgroundGrid(cap.warped);
    cap.blur = Imaging.blurScore(cap.warped);
    show('result');
    await paint();
    await renderResult();
  } catch (e) {
    showError(e, '補正');
  } finally {
    busy(false);
  }
}

async function renderResult() {
  const cap = state.cap;
  const key = cap.mode + ':' + cap.strength;
  if (cap.enhKey !== key) {
    cap.enh = null;
    cap.enh = Imaging.enhance(cap.warped, cap.bg, cap.mode, cap.strength);
    cap.enhKey = key;
  }
  const canvas = Imaging.toCanvas(cap.enh, cap.rotation);
  try {
    cap.outBlob = await Imaging.canvasToBlob(canvas, JPEG_QUALITY);
    cap.thumbBlob = await Imaging.makeThumb(canvas);
    cap.outSize = { w: canvas.width, h: canvas.height };
  } finally {
    Imaging.freeCanvas(canvas);
  }
  if (cap.outUrl) URL.revokeObjectURL(cap.outUrl);
  cap.outUrl = URL.createObjectURL(cap.outBlob);
  await resultZoom.setSrc(cap.outUrl);
  updateResultControls();
}

function updateResultControls() {
  const cap = state.cap;
  document.querySelectorAll('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === cap.mode));
  $('#strength').value = cap.strength;
  $('#strengthVal').textContent = cap.strength;
  const th = Number(state.settings.blurThreshold) || 0;
  $('#blurWarn').hidden = !(cap.blur !== null && cap.blur < th);
  $('#btnRetake').hidden = cap.purpose === 'redo';
  $('#btnImageOnly').hidden = cap.purpose === 'redo';
  $('#sharpScore').textContent = cap.blur === null
    ? '（鮮明度：判定できず）'
    : `（鮮明度 ${cap.blur}／${cap.outSize.w}×${cap.outSize.h}px）`;
  $('#btnResultNext').textContent = cap.purpose === 'redo' ? 'この仕上がりにする →' : '次へ（内容を入力）→';
}

async function rerender(msg) {
  busy(msg || '仕上げています…');
  await paint();
  try { await renderResult(); } catch (e) { showError(e, '画像の加工'); } finally { busy(false); }
}

async function resultNext() {
  const cap = state.cap;
  if (!cap || !cap.outBlob) return;
  const edit = { corners: cap.corners, mode: cap.mode, strength: cap.strength, rotation: cap.rotation };
  if (cap.purpose === 'redo') {
    const f = state.form;
    f.imgBlob = cap.outBlob;
    f.thumbBlob = cap.thumbBlob;
    f.newEdit = edit;
    f.newBlur = cap.blur;
    discardCap();
    openForm();
    return;
  }
  if (!state.form || state.form.capId !== cap.id) {
    const kind = state.settings.lastKind === 'invoice' ? 'invoice' : 'receipt';
    const date = todayStr();
    state.form = {
      mode: 'new',
      capId: cap.id,
      data: {
        kind, date, amount: '', payee: '', memo: '',
        category: kind === 'invoice' ? INVOICE_CATEGORY : (state.settings.lastCategory || ''),
        dueDate: kind === 'invoice' ? nextMonth15(date) : '', paidAt: '',
      },
      auto: kind === 'invoice' ? { due: true } : {},
    };
  }
  Object.assign(state.form, { imgBlob: cap.outBlob, thumbBlob: cap.thumbBlob, origBlob: cap.origBlob, edit, blur: cap.blur });
  openForm();
  // 画像が変わっていたら、金額と日付を自動で読み取る
  if (state.form.ocrBlob !== state.form.imgBlob) runOcr(false);
}

// ---------- 金額・日付の自動読み取り ----------
function setOcrStatus(text, cls) {
  const el = $('#ocrStatus');
  el.textContent = text || '';
  el.className = 'ocr-status' + (cls ? ' ' + cls : '');
  if (state.form) state.form.ocrStatus = { text, cls };
}

function markUser(field) {
  const f = state.form;
  if (!f) return;
  f.auto = f.auto || {};
  f.touched = f.touched || {};
  f.auto[field] = false;
  f.touched[field] = true;
}

function renderChips(sel, values, label, current, onPick) {
  const box = $(sel);
  box.innerHTML = '';
  if (!values || values.length < 2) return; // 候補が複数あるときだけ並べる
  const lab = document.createElement('span');
  lab.className = 'chips-label';
  lab.textContent = '候補：';
  box.appendChild(lab);
  for (const v of values) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (v === current ? ' on' : '');
    b.textContent = label(v);
    b.onclick = () => onPick(v);
    box.appendChild(b);
  }
}

function renderOcrUi() {
  const f = state.form;
  if (!f) return;
  updateDue();
  const a = f.auto || {};
  $('#fAmount').classList.toggle('auto', !!a.amount);
  $('#amountAutoNote').hidden = !a.amount;
  $('#fDate').classList.toggle('auto', !!a.date);
  $('#dateAutoNote').hidden = !a.date;
  renderCategoryNote();
  const ocr = f.ocr || {};
  renderChips('#amountChips', ocr.amounts, v => yen(v), parseAmount($('#fAmount').value), v => {
    $('#fAmount').value = fmtAmountInput(String(v));
    markUser('amount');
    renderOcrUi();
  });
  renderChips('#dateChips', ocr.dates, v => v.replace(/-/g, '/'), $('#fDate').value, v => {
    $('#fDate').value = v;
    markUser('date');
    renderOcrUi();
  });
}

async function runOcr(manual) {
  const f = state.form;
  if (!f || !f.imgBlob) return;
  const token = newId();
  f.ocrToken = token;
  f.ocrBlob = f.imgBlob;
  const mine = () => state.form === f && f.ocrToken === token;
  setOcrStatus('🔍 読み取り中…');
  $('#btnOcr').disabled = true;
  try {
    const text = await OCR.recognize(f.imgBlob, m => {
      if (!mine()) return;
      if (m.status === 'recognizing text') setOcrStatus(`🔍 読み取り中… ${Math.round((m.progress || 0) * 100)}%`);
      else setOcrStatus('🔍 読み取り中…（初回は準備に少し時間がかかります）');
    });
    if (!mine()) return;
    const r = OCR.parse(text);
    f.ocr = r;
    f.ocrText = text;
    f.auto = f.auto || {};
    f.touched = f.touched || {};
    // 自分で入力した欄は上書きしない（「読み取る」ボタンを押したときは上書きする）
    if (r.amount != null && (manual || !f.touched.amount)) {
      $('#fAmount').value = fmtAmountInput(String(r.amount));
      f.auto.amount = true;
    }
    if (r.date && (manual || !f.touched.date)) {
      $('#fDate').value = r.date;
      f.auto.date = true;
    }
    readForm();
    suggestCategory();
    const got = [r.amount != null ? '金額' : '', r.date ? '日付' : '', f.auto.category ? '勘定科目' : ''].filter(Boolean).join('・');
    if (got) setOcrStatus(`✅ ${got}を自動で入れました（黄色の欄）`, 'ok');
    else setOcrStatus('読み取れませんでした。手で入力してください', 'err');
    renderOcrUi();
  } catch (e) {
    console.error(e);
    if (mine()) setOcrStatus('⚠️ 読み取りできませんでした：' + (e && e.message ? e.message : e), 'err');
  } finally {
    if (mine()) $('#btnOcr').disabled = false;
  }
}

// ---------- 選択・確認のパネル ----------
function sheet({ title, text, buttons }) {
  return new Promise(resolve => {
    $('#sheetTitle').textContent = title;
    $('#sheetText').textContent = text || '';
    const box = $('#sheetButtons');
    box.innerHTML = '';
    const close = v => { $('#sheet').hidden = true; resolve(v); };
    for (const b of buttons) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'btn col' + (b.primary ? ' primary' : '');
      const t = document.createElement('span');
      t.textContent = b.label;
      el.appendChild(t);
      if (b.desc) {
        const d = document.createElement('span');
        d.className = 'desc';
        d.textContent = b.desc;
        el.appendChild(d);
      }
      // onClick はボタンを押した直後に実行する（iPhone の共有画面はこうしないと開かない）
      el.onclick = () => { const r = b.onClick ? b.onClick() : b.value; close(r); };
      box.appendChild(el);
    }
    $('#sheet').hidden = false;
  });
}

// ---------- iPhone への保存（共有画面） ----------
const HINT_PHOTO = '共有画面で「画像を保存」を押すと写真アプリに保存されます。\n「"ファイル"に保存」でファイルアプリ、ドライブのアイコンで Google ドライブにも送れます。';
const HINT_FILE = '共有画面で「"ファイル"に保存」を押すとファイルアプリに保存されます。\nGoogle ドライブに送るときは、ドライブのアイコンを選んでください（ドライブのアプリが必要です）。';

function afterShare(res) {
  if (res === 'shared') toast('保存（共有）しました');
  else if (res === 'downloaded') toast('ダウンロードしました');
}

async function offerShare(files, title, hint) {
  try {
    const res = await sheet({
      title: '保存の準備ができました',
      text: hint,
      buttons: [
        { label: '📤 共有画面を開く', primary: true, onClick: () => Exporter.shareNow(files, title) },
        { label: 'やめる', value: 'cancel' },
      ],
    });
    if (res === 'retry') return offerShare(files, title, hint);
    afterShare(res);
    return res;
  } catch (e) { showError(e, '保存'); return 'error'; }
}

// 詳細画面の「この領収書を保存」：画像は手元にあるので、すぐに共有画面を開ける
async function shareCurrent() {
  const f = state.form;
  if (!f || !f.imgBlob) return;
  readForm();
  const rec = Object.assign({}, f.record, { kind: f.data.kind, date: f.data.date, amount: parseAmount(f.data.amount) || 0, payee: f.data.payee });
  const file = new File([f.imgBlob], Exporter.baseName(rec) + '.jpg', { type: 'image/jpeg' });
  try {
    const res = await Exporter.shareNow([file], '領収書');
    if (res === 'retry') return offerShare([file], '領収書', HINT_PHOTO);
    afterShare(res);
  } catch (e) { showError(e, '保存'); }
}

// 一覧の 📤 ボタン
async function shareRecord(id) {
  try {
    const rec = await DB.getReceipt(id);
    const img = await DB.getBlob(id, 'img');
    if (!rec || !img) throw new Error('画像が見つかりません');
    const file = new File([img], Exporter.baseName(rec) + '.jpg', { type: 'image/jpeg' });
    await offerShare([file], '領収書', HINT_PHOTO);
  } catch (e) { showError(e, '保存'); }
}

// 仕上がり画面の「画像だけ保存」：通帳など、記録はせず画像だけほしいとき
function scanFileName() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `スキャン_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
}

async function saveImageOnly() {
  const cap = state.cap;
  if (!cap || !cap.outBlob) return;
  const file = new File([cap.outBlob], scanFileName(), { type: 'image/jpeg' });
  let res;
  try {
    // ボタンを押した直後に共有画面を開く（iPhone はこうしないと開かない）
    res = await Exporter.shareNow([file], 'スキャン');
    if (res === 'retry') res = await offerShare([file], 'スキャン', HINT_PHOTO);
    else afterShare(res);
  } catch (e) { showError(e, '保存'); return; }
  if (res !== 'shared' && res !== 'downloaded') return; // やめたときは仕上がり画面のまま
  await sheet({
    title: '画像を保存しました',
    text: '続けて次のページをスキャンできます。',
    buttons: [
      { label: '📷 続けてスキャン', primary: true, onClick: () => { discardCap(); state.form = null; show('home'); $('#camInput').click(); } },
      { label: '🏠 ホームにもどる', onClick: () => { discardCap(); state.form = null; show('home'); } },
      { label: '↩ この画像にもどる', value: 'stay' },
    ],
  });
}

// 「この月をまとめて保存」
async function exportMonth() {
  const ym = state.listMonth;
  const [y, m] = ym.split('-');
  const label = `${y}年${Number(m)}月`;
  const kind = state.listKind === 'invoice' ? 'invoice' : 'receipt';
  const word = kindWord(kind);
  let recs;
  try {
    recs = (await DB.allReceipts()).filter(r => kindOf(r) === kind && r.date && r.date.startsWith(ym) && ownerMatch(r))
      .sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  } catch (e) { showError(e, '読み込み'); return; }
  if (!recs.length) { alert(`${label}の${word}はありません`); return; }
  const choice = await sheet({
    title: `${label}の${word} ${recs.length}件をまとめて保存`,
    text: '保存のしかたを選んでください',
    buttons: [
      { label: '📄 1つのPDFにする', desc: `1ページに${word}1枚＋日付・金額・${kind === 'invoice' ? '取引先' : '支払先'}`, value: 'pdf', primary: true },
      { label: '🖼️ 画像を写真アプリに保存', desc: `${recs.length}枚の画像をまとめて保存`, value: 'photos' },
      { label: '🗜️ ZIP（画像すべて＋CSV）', desc: 'ファイルアプリや Google ドライブに保存', value: 'zip' },
      { label: 'やめる', value: null },
    ],
  });
  if (!choice) return;
  busy('準備しています…');
  await paint();
  try {
    const namer = Exporter.uniqueNamer();
    const items = [];
    for (let i = 0; i < recs.length; i++) {
      busy(`画像を集めています…（${i + 1}/${recs.length}）`);
      const img = await DB.getBlob(recs[i].id, 'img');
      if (img) items.push({ rec: recs[i], img, name: namer(Exporter.baseName(recs[i]), '.jpg') });
    }
    let files, hint;
    if (choice === 'pdf') {
      const pdf = await Exporter.makePdf(items, jpDate, (i, n) => busy(`PDFを作っています…（${i}/${n}）`));
      files = [new File([pdf], `${word}_${ym}.pdf`, { type: 'application/pdf' })];
      hint = HINT_FILE;
    } else if (choice === 'photos') {
      files = items.map(it => new File([it.img], it.name, { type: 'image/jpeg' }));
      hint = HINT_PHOTO;
    } else {
      busy('ZIPを作っています…');
      await paint();
      const entries = [];
      for (const it of items) entries.push({ name: it.name, data: new Uint8Array(await it.img.arrayBuffer()) });
      entries.push({ name: `${word}_${ym}.csv`, data: new Uint8Array(await Exporter.makeCsv(recs).arrayBuffer()) });
      files = [new File([Exporter.makeZip(entries)], `${word}_${ym}.zip`, { type: 'application/zip' })];
      hint = HINT_FILE;
    }
    busy(false);
    await offerShare(files, `${word} ${label}`, hint);
  } catch (e) {
    showError(e, '書き出し');
  } finally {
    busy(false);
  }
}

// ---------- スタッフとの共有：書き出す ----------
const HINT_LINE = '共有画面で「LINE」を選び、送る相手（トークルーム）を選んで送信してください。\nLINE が見当たらないときは、アイコンの列を右にスクロールするか「その他」から選べます。';

function compactDate(d) { return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`; }

async function exportForShare() {
  if (!(await ensureName())) { alert('名前を入れると書き出せます'); return; }
  let mine;
  try {
    mine = (await DB.allReceipts()).filter(isMine)
      .sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  } catch (e) { showError(e, '読み込み'); return; }
  if (!mine.length) { alert('まだ領収書が保存されていません'); return; }
  const isNotSent = r => !r.sharedAt || (r.updatedAt || '') > r.sharedAt;
  const sum = list => yen(list.reduce((s, r) => s + (r.amount || 0), 0));
  // ① 種類を選ぶ（現金の領収書／請求書／両方）
  const nsR = mine.filter(r => !isInvoice(r) && isNotSent(r));
  const nsI = mine.filter(r => isInvoice(r) && isNotSent(r));
  const kindChoice = await sheet({
    title: '共有用に書き出す',
    text: 'どちらを送りますか？',
    buttons: [
      { label: '🧾 現金の領収書', desc: `まだ送っていない分：${nsR.length}件（${sum(nsR)}）`, value: 'receipt', primary: true },
      { label: '📄 請求書（あとで振込）', desc: `まだ送っていない分：${nsI.length}件（${sum(nsI)}）`, value: 'invoice' },
      { label: '🗂️ 両方まとめて', desc: `まだ送っていない分：${nsR.length + nsI.length}件`, value: 'both' },
      { label: 'やめる', value: null },
    ],
  });
  if (!kindChoice) return;
  if (kindChoice !== 'both') mine = mine.filter(r => kindOf(r) === kindChoice);
  const what = kindChoice === 'receipt' ? '現金の領収書' : kindChoice === 'invoice' ? '請求書' : '領収書・請求書';
  if (!mine.length) { alert(`${what}はまだ保存されていません`); return; }
  // ② 範囲を選ぶ
  const ym = state.screen === 'list' && state.listMonth ? state.listMonth : ymOf(todayStr());
  const [y, m] = ym.split('-');
  const monthLabel = `${y}年${Number(m)}月`;
  const notSent = mine.filter(isNotSent);
  const inMonth = mine.filter(r => r.date.startsWith(ym));
  const choice = await sheet({
    title: `${what}を書き出す`,
    text: 'どの分を送りますか？',
    buttons: [
      { label: '🆕 まだ送っていない分', desc: `前回の書き出し以降に登録・修正したもの：${notSent.length}件（${sum(notSent)}）`, value: 'new', primary: true },
      { label: `📅 ${monthLabel}の分`, desc: `${inMonth.length}件（${sum(inMonth)}）`, value: 'month' },
      { label: '📚 全部', desc: `${mine.length}件（${sum(mine)}）`, value: 'all' },
      { label: 'やめる', value: null },
    ],
  });
  if (!choice) return;
  const recs = choice === 'new' ? notSent : choice === 'month' ? inMonth : mine;
  if (!recs.length) { alert(`送る${what}がありません`); return; }
  busy('まとめています…');
  await paint();
  let file;
  try {
    const enc = new TextEncoder();
    const entries = [];
    const list = [];
    for (let i = 0; i < recs.length; i++) {
      busy(`まとめています…（${i + 1}/${recs.length}）`);
      const r = recs[i];
      const img = await DB.getBlob(r.id, 'img');
      if (!img) continue;
      const path = `images/${r.id}.jpg`;   // ZIP の中の名前は英数字だけ（文字化け防止）
      entries.push({ name: path, data: new Uint8Array(await img.arrayBuffer()) });
      list.push({
        id: r.id, date: r.date, amount: r.amount || 0, payee: r.payee || '', category: r.category || '', memo: r.memo || '',
        kind: kindOf(r), dueDate: isInvoice(r) ? (r.dueDate || '') : '',
        owner: state.settings.userName, deviceId: state.settings.deviceId,
        createdAt: r.createdAt, updatedAt: r.updatedAt, image: path,
      });
    }
    const manifest = {
      format: SHARE_FORMAT, version: 1, appVersion: APP_VERSION,
      from: { name: state.settings.userName, deviceId: state.settings.deviceId },
      exportedAt: new Date().toISOString(), records: list,
    };
    entries.unshift({ name: 'receipt-scan.json', data: enc.encode(JSON.stringify(manifest)) });
    const name = state.settings.userName.replace(/[\\/:*?"<>|\s　]+/g, '');
    const prefix = kindChoice === 'invoice' ? '請求書共有' : kindChoice === 'receipt' ? '領収書共有' : '領収書請求書共有';
    file = new File([Exporter.makeZip(entries)], `${prefix}_${name}_${compactDate(new Date())}.zip`, { type: 'application/zip' });
  } catch (e) {
    busy(false);
    showError(e, '書き出し');
    return;
  }
  busy(false);
  const res = await offerShare([file], `${what}（${state.settings.userName}）`, HINT_LINE);
  if (res === 'shared' || res === 'downloaded') {
    const now = new Date().toISOString();
    for (const r of recs) await DB.saveReceipt(Object.assign({}, r, { sharedAt: now }), {});
    toast(`${recs.length}件に「共有済み」の印をつけました`);
    if (state.screen === 'list') renderList().catch(() => {});
  }
}

// ---------- スタッフとの共有：取り込む ----------
async function thumbFromBlob(blob) {
  const { src, preview } = await Imaging.decodePhoto(blob);
  src.data = null;
  const b = await Imaging.makeThumb(preview);
  Imaging.freeCanvas(preview);
  return b;
}

async function importShare(file) {
  busy('ファイルを読み込んでいます…');
  await paint();
  let zip, mf;
  try {
    zip = await Exporter.readZip(file);
    const j = await zip.get('receipt-scan.json');
    if (!j) throw new Error('このアプリの「共有用に書き出す」で作ったファイルではありません');
    mf = JSON.parse(new TextDecoder().decode(j));
    if (mf.format !== SHARE_FORMAT || !Array.isArray(mf.records)) throw new Error('このアプリの共有ファイルではありません');
  } catch (e) {
    busy(false);
    showError(e, '読み込み');
    return;
  }
  busy(false);
  const from = (mf.from && mf.from.name) || '名前なし';
  if (mf.from && mf.from.deviceId === state.settings.deviceId) {
    alert('これはこの iPhone で書き出したファイルです（自分の領収書なので取り込む必要はありません）');
    return;
  }
  const existing = new Map((await DB.allReceipts()).map(r => [r.id, r]));
  const valid = mf.records.filter(r => r && typeof r.id === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date || ''));
  const plan = valid.map(r => {
    const old = existing.get(r.id);
    return { r, kind: !old ? 'new' : ((r.updatedAt || '') > (old.updatedAt || '') ? 'update' : 'skip') };
  });
  const nNew = plan.filter(p => p.kind === 'new').length;
  const nUpd = plan.filter(p => p.kind === 'update').length;
  const nSkip = plan.filter(p => p.kind === 'skip').length;
  const total = valid.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  if (!nNew && !nUpd) {
    alert(`${from}さんの領収書・請求書 ${valid.length}件は、すべて取り込み済みです。`);
    return;
  }
  const nInv = valid.filter(r => r.kind === 'invoice').length;
  // 別の人が同じ領収書を登録しているかもしれないもの（日付・金額・勘定科目が同じ）
  const allExisting = [...existing.values()];
  const dupNew = plan.filter(p => p.kind === 'new' && findDupes(allExisting, {
    id: p.r.id, date: p.r.date, amount: Number(p.r.amount) || 0, category: CATEGORY_RENAME[p.r.category] || String(p.r.category || ''),
  }).length);
  const dupText = dupNew.length
    ? `\n\n⚠️ 日付・金額・勘定科目が同じものが、すでに${dupNew.length}件あります：\n` +
      dupNew.slice(0, 5).map(p => `・${jpDate(p.r.date)} ${yen(p.r.amount)} ${p.r.payee || ''}`).join('\n') +
      '\n取り込んだあと、一覧で二重になっていないか確認してください。'
    : '';
  const ok = await sheet({
    title: `${from}さんの${nInv ? '領収書・請求書' : '領収書'} ${valid.length}件（合計 ${yen(total)}）を取り込みますか？`,
    text: (nInv ? `うち請求書：${nInv}件\n` : '') +
      `新しく追加：${nNew}件\n内容を更新：${nUpd}件` + (nSkip ? `\n取り込み済み（そのまま）：${nSkip}件` : '') + dupText,
    buttons: [
      { label: '📥 取り込む', value: true, primary: true },
      { label: 'やめる', value: false },
    ],
  });
  if (!ok) return;
  let done = 0, firstDate = null, firstKind = 'receipt';
  try {
    const todo = plan.filter(p => p.kind !== 'skip');
    for (let i = 0; i < todo.length; i++) {
      busy(`取り込んでいます…（${i + 1}/${todo.length}）`);
      const r = todo[i].r;
      const data = await zip.get(r.image);
      if (!data) continue;
      const img = new Blob([data], { type: 'image/jpeg' });
      const thumb = await thumbFromBlob(img);
      const old = existing.get(r.id) || {};
      const rec = Object.assign({}, old, {
        id: r.id, date: r.date, amount: Number(r.amount) || 0, payee: String(r.payee || ''),
        category: CATEGORY_RENAME[r.category] || String(r.category || ''), memo: String(r.memo || ''),
        // 種類と支払予定日（支払済みかどうかは受け取った側＝払う人が管理するので上書きしない）
        kind: r.kind === 'invoice' ? 'invoice' : 'receipt',
        dueDate: r.kind === 'invoice' && /^\d{4}-\d{2}-\d{2}$/.test(r.dueDate || '') ? r.dueDate : (r.kind === 'invoice' ? nextMonth15(r.date) : ''),
        paidAt: r.kind === 'invoice' ? (old.paidAt || '') : '',
        owner: String(r.owner || from), deviceId: String(r.deviceId || (mf.from && mf.from.deviceId) || 'unknown'),
        createdAt: r.createdAt || new Date().toISOString(), updatedAt: r.updatedAt || new Date().toISOString(),
        importedAt: new Date().toISOString(), hasOrig: false,
      });
      await DB.saveReceipt(rec, { img, thumb });
      done++;
      if (!firstDate || rec.date > firstDate) { firstDate = rec.date; firstKind = kindOf(rec); }
    }
  } catch (e) {
    showError(e, '取り込み');
  } finally {
    busy(false);
  }
  if (done) {
    requestPersist();
    state.listMonth = ymOf(firstDate);
    state.listKind = firstKind;
    state.listOwner = 'all';
    await openTab('list');
    toast(`${from}さんの${kindWord(firstKind)}などを${done}件取り込みました`);
  }
}

// ---------- Excel で書き出す ----------
async function exportExcel() {
  const ym = state.listMonth;
  const [y, m] = ym.split('-');
  const label = `${y}年${Number(m)}月`;
  let monthRecs;
  try {
    monthRecs = (await DB.allReceipts()).filter(r => r.date && r.date.startsWith(ym))
      .sort((a, b) => a.date.localeCompare(b.date) || ownerOf(a).localeCompare(ownerOf(b)) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  } catch (e) { showError(e, '読み込み'); return; }
  if (!monthRecs.length) { alert(`${label}の領収書・請求書はありません`); return; }
  const mineN = monthRecs.filter(isMine).length;
  const nInv = monthRecs.filter(isInvoice).length;
  const who = await sheet({
    title: `${label}を Excel で書き出す`,
    text: '誰の分を出しますか？' + (nInv ? `\n（請求書 ${nInv}件は、現金の領収書とは別のシートに分けます）` : ''),
    buttons: [
      { label: '👥 全員分', desc: `${monthRecs.length}件`, value: 'all', primary: true },
      { label: '🙋 自分だけ', desc: `${mineN}件`, value: 'me' },
      { label: '👤 登録者を選ぶ', value: 'pick' },
      { label: 'やめる', value: null },
    ],
  });
  if (!who) return;
  let recs = monthRecs, whoLabel = '全員';
  if (who === 'me') { recs = monthRecs.filter(isMine); whoLabel = state.settings.userName || '自分'; }
  if (who === 'pick') {
    const names = [...new Set(monthRecs.map(ownerOf))];
    const picked = await sheet({
      title: '登録者を選んでください',
      buttons: [
        ...names.map(n => ({ label: n, desc: `${monthRecs.filter(r => ownerOf(r) === n).length}件`, value: n })),
        { label: 'やめる', value: null },
      ],
    });
    if (!picked) return;
    recs = monthRecs.filter(r => ownerOf(r) === picked);
    whoLabel = picked;
  }
  if (!recs.length) { alert('対象の領収書がありません'); return; }
  const fmt = await sheet({
    title: `${label}・${whoLabel}（${recs.length}件）`,
    text: '書き出す形を選んでください',
    buttons: [
      { label: '📊 Excel だけ', desc: '.xlsx ファイル1つ', value: 'xlsx', primary: true },
      { label: '🗜️ Excel＋画像を ZIP でまとめる', desc: '画像の名前は Excel の「画像ファイル名」と同じ', value: 'zip' },
      { label: 'やめる', value: null },
    ],
  });
  if (!fmt) return;
  busy('Excel を作っています…');
  await paint();
  try {
    const namer = Exporter.uniqueNamer();
    const rows = recs.map(r => ({
      kind: kindOf(r),
      date: r.date, amount: r.amount || 0, payee: r.payee || '', category: r.category || '',
      owner: ownerOf(r), memo: r.memo || '', image: namer(Exporter.baseName(r), '.jpg'), id: r.id,
      dueDate: r.dueDate || '', paidAt: r.paidAt || '', status: isInvoice(r) ? (r.paidAt ? '支払済み' : '未払い') : '',
    }));
    const safeWho = whoLabel.replace(/[\\/:*?"<>|\s　]+/g, '');
    const base = `領収書_${ym}_${safeWho}`;
    // 現金の領収書と、振込の請求書はシートを分ける
    const rRows = rows.filter(r => r.kind === 'receipt');
    const iRows = rows.filter(r => r.kind === 'invoice');
    const sheets = [];
    if (rRows.length || !iRows.length) sheets.push({ name: `領収書（現金）${label}`, columns: Exporter.RECEIPT_COLUMNS, rows: rRows });
    if (iRows.length) {
      sheets.push({
        name: `請求書（振込）${label}`,
        rows: iRows,
        columns: [
          { head: '請求日', key: 'date', type: 'date', width: 12 },
          { head: '金額', key: 'amount', type: 'money', width: 12, total: true },
          { head: '取引先', key: 'payee', width: 24 },
          { head: '勘定科目', key: 'category', width: 14 },
          { head: '支払予定日', key: 'dueDate', type: 'date', width: 12 },
          { head: '支払日', key: 'paidAt', type: 'date', width: 12 },
          { head: '状態', key: 'status', width: 10 },
          { head: '登録者', key: 'owner', width: 12 },
          { head: 'メモ', key: 'memo', width: 26 },
          { head: '画像ファイル名', key: 'image', width: 48 },
        ],
      });
    }
    const xlsx = Exporter.makeXlsx(sheets);
    let file;
    if (fmt === 'xlsx') {
      file = new File([xlsx], base + '.xlsx', { type: xlsx.type });
    } else {
      const entries = [{ name: base + '.xlsx', data: new Uint8Array(await xlsx.arrayBuffer()) }];
      for (let i = 0; i < rows.length; i++) {
        busy(`画像を集めています…（${i + 1}/${rows.length}）`);
        const img = await DB.getBlob(rows[i].id, 'img');
        if (img) entries.push({ name: rows[i].image, data: new Uint8Array(await img.arrayBuffer()) });
      }
      file = new File([Exporter.makeZip(entries)], base + '.zip', { type: 'application/zip' });
    }
    busy(false);
    await offerShare([file], `領収書 ${label}`, HINT_FILE + '\nメールで送ることもできます。');
  } catch (e) {
    showError(e, '書き出し');
  } finally {
    busy(false);
  }
}

// ---------- 入力画面 ----------
function fillCategorySelect(current) {
  const sel = $('#fCategory');
  sel.innerHTML = '';
  const cats = [...state.settings.categories];
  if (current && !cats.includes(current)) cats.push(current);
  const blank = document.createElement('option');
  blank.value = ''; blank.textContent = '（選んでください）';
  sel.appendChild(blank);
  for (const c of cats) {
    const o = document.createElement('option');
    o.value = c; o.textContent = c;
    sel.appendChild(o);
  }
  sel.value = current || '';
}

async function fillPayeeList() {
  try {
    const all = await DB.allReceipts();
    all.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    const seen = new Set();
    const dl = $('#payeeList');
    dl.innerHTML = '';
    for (const r of all) {
      if (!r.payee || seen.has(r.payee)) continue;
      seen.add(r.payee);
      const o = document.createElement('option');
      o.value = r.payee;
      dl.appendChild(o);
      if (seen.size >= 50) break;
    }
  } catch (e) { console.error(e); }
}

// ---------- 領収書／請求書の切り替え ----------
function updateDue() {
  const f = state.form;
  if (!f || f.data.kind !== 'invoice') return;
  f.auto = f.auto || {};
  f.touched = f.touched || {};
  if (!f.touched.due && (f.mode === 'new' || f.auto.due || !$('#fDue').value)) {
    const v = nextMonth15($('#fDate').value);
    if (v) { $('#fDue').value = v; f.auto.due = true; }
  }
  $('#dueAutoNote').hidden = !f.auto.due;
  $('#fDue').classList.toggle('auto', !!f.auto.due);
}

function setKind(kind) {
  const f = state.form;
  if (!f) return;
  readForm();
  if (f.data.kind === kind) return;
  f.data.kind = kind;
  f.auto = f.auto || {};
  f.touched = f.touched || {};
  if (!f.touched.category) {
    let cat = '';
    if (kind === 'invoice') cat = INVOICE_CATEGORY;
    else if (f.data.category === INVOICE_CATEGORY || f.mode === 'new') cat = state.settings.lastCategory || '';
    else cat = f.data.category;
    if (![...$('#fCategory').options].some(o => o.value === cat)) fillCategorySelect(cat);
    $('#fCategory').value = cat;
    f.auto.category = false;
  }
  renderKindUi();
  if (kind === 'receipt') suggestCategory();
  readForm();
}

function renderKindUi() {
  const f = state.form;
  if (!f) return;
  const inv = f.data.kind === 'invoice';
  document.querySelectorAll('#kindSeg button').forEach(b => b.classList.toggle('on', b.dataset.kind === f.data.kind));
  $('#fDateLabel').textContent = inv ? '請求日' : '日付';
  $('#fPayeeLabel').textContent = inv ? '取引先' : '支払先';
  $('#fPayee').placeholder = inv ? '例：〇〇修理' : '例：〇〇文具店';
  $('#dueField').hidden = !inv;
  $('#paidField').hidden = !(inv && f.mode === 'edit');
  $('#fPaidDate').hidden = !$('#fPaid').checked;
  $('#formImg').alt = inv ? '請求書の画像' : '領収書の画像';
  const isEdit = f.mode === 'edit';
  $('#btnShareOne').textContent = `📤 この${kindWord(f.data.kind)}を保存（写真・ファイル・ドライブ）`;
  $('#btnDelete').textContent = `🗑 この${kindWord(f.data.kind)}を削除`;
  if (state.screen === 'form' || !isEdit) {
    const t = isEdit ? `${kindWord(f.data.kind)}の詳細` : '内容の入力';
    $('#title').textContent = f.record && !isMine(f.record) ? `${t}（${ownerOf(f.record)}さん）` : t;
  }
  updateDue();
  renderCategoryNote();
}

function openForm() {
  const f = state.form;
  const d = f.data;
  if (!d.kind) d.kind = 'receipt';
  $('#fDate').value = d.date;
  $('#fDue').value = d.dueDate || '';
  $('#fPaid').checked = !!d.paidAt;
  $('#fPaidDate').value = d.paidAt || todayStr();
  $('#fAmount').value = fmtAmountInput(d.amount);
  $('#fPayee').value = d.payee;
  fillCategorySelect(d.category);
  $('#fMemo').value = d.memo;
  if (state.formUrl) URL.revokeObjectURL(state.formUrl);
  state.formUrl = URL.createObjectURL(f.imgBlob);
  $('#formImg').src = state.formUrl;
  const isEdit = f.mode === 'edit';
  $('#editActions').hidden = !isEdit;
  $('#newImageNote').hidden = !(isEdit && f.newEdit);
  $('#btnSave').textContent = isEdit ? '変更を保存する' : '保存する';
  if (f.ocrStatus) setOcrStatus(f.ocrStatus.text, f.ocrStatus.cls);
  else setOcrStatus(isEdit ? '「読み取る」を押すと、画像から金額と日付を読み取ります' : '');
  $('#btnOcr').disabled = false;
  show('form', isEdit ? `${kindWord(d.kind)}の詳細` : '内容の入力');
  renderOcrUi();
  renderKindUi();
  fillPayeeList();
}

function readForm() {
  const f = state.form;
  if (!f) return;
  const kind = (f.data && f.data.kind) || 'receipt';
  f.data = {
    kind,
    date: $('#fDate').value,
    amount: $('#fAmount').value,
    payee: $('#fPayee').value.trim(),
    category: $('#fCategory').value,
    memo: $('#fMemo').value.trim(),
    dueDate: kind === 'invoice' ? $('#fDue').value : '',
    paidAt: kind === 'invoice' && $('#fPaid').checked ? ($('#fPaidDate').value || todayStr()) : '',
  };
}

// 支払済みかどうか以外の中身が変わったか（支払済みにしただけなら「修正」にしない）
function contentChanged(r, d) {
  return d.date !== r.date || parseAmount(d.amount) !== r.amount || d.payee !== (r.payee || '')
    || d.category !== (r.category || '') || d.memo !== (r.memo || '')
    || d.kind !== kindOf(r) || (d.dueDate || '') !== (r.dueDate || '');
}

function isFormDirty() {
  const f = state.form;
  if (!f || f.mode !== 'edit') return false;
  if (f.newEdit) return true;
  const r = f.record, d = f.data;
  return contentChanged(r, d) || (d.paidAt || '') !== (r.paidAt || '');
}

// 同じ日付・金額・勘定科目のもの（自分自身は除く）
function findDupes(all, { id, date, amount, category }) {
  if (!date || !amount) return [];
  return all.filter(r => r.id !== id && r.date === date && (r.amount || 0) === amount && (r.category || '') === (category || ''));
}

// 重なりがあれば注意を1回だけ出す → 保存してよければ true
async function confirmDupes(dupes, d, amount) {
  if (!dupes.length) return true;
  const lines = dupes.slice(0, 5).map(r =>
    `・${kindWord(kindOf(r))}　${r.payee || '（名前なし）'}　👤${ownerOf(r)}${r.memo ? '　' + r.memo.slice(0, 20) : ''}`);
  if (dupes.length > 5) lines.push(`ほか ${dupes.length - 5}件`);
  const ok = await sheet({
    title: `⚠️ 同じ日付・金額・勘定科目のものが、すでに${dupes.length}件あります`,
    text: `${jpDate(d.date)}　${yen(amount)}　${d.category || '科目なし'}\n\n${lines.join('\n')}\n\n同じ領収書を2回保存していないか確認してください。\n（携帯の保証金を何台分かまとめて払ったときなど、別のものならそのまま保存してください）`,
    buttons: [
      { label: '別のものなので保存する', value: true, primary: true },
      { label: 'やめて確認する', value: false },
    ],
  });
  return !!ok;
}

function closeForm() {
  state.form = null;
  if (state.formUrl) { URL.revokeObjectURL(state.formUrl); state.formUrl = null; }
  $('#formImg').removeAttribute('src');
}

async function saveForm() {
  readForm();
  const f = state.form, d = f.data;
  const inv = d.kind === 'invoice';
  if (!d.date) { alert(inv ? '請求日を入れてください' : '日付を入れてください'); return; }
  if (inv && !d.dueDate) { alert('支払予定日を入れてください'); return; }
  const amount = parseAmount(d.amount);
  if (amount === null && !confirm('金額が入っていません。このまま保存しますか？')) return;
  const kindFields = { kind: d.kind, dueDate: inv ? d.dueDate : '', paidAt: inv ? (d.paidAt || '') : '' };
  // 二重登録の注意（新しく保存するとき／日付・金額・科目を変えたときだけ）
  const keyChanged = f.mode === 'new' || d.date !== f.record.date || amount !== f.record.amount || d.category !== (f.record.category || '');
  if (keyChanged) {
    let dupes = [];
    try { dupes = findDupes(await DB.allReceipts(), { id: f.record && f.record.id, date: d.date, amount, category: d.category }); }
    catch (e) { console.error(e); }
    if (!(await confirmDupes(dupes, d, amount))) return;
  }
  if (f.mode === 'new' && !state.settings.userName) await ensureName();
  const now = new Date().toISOString();
  busy('保存しています…');
  await paint();
  try {
    if (f.mode === 'new') {
      const rec = {
        id: newId(), date: d.date, amount: amount || 0, payee: d.payee, category: d.category, memo: d.memo,
        createdAt: now, updatedAt: now, edit: f.edit, blur: f.blur,
        owner: state.settings.userName || '', deviceId: state.settings.deviceId, ...kindFields,
      };
      await DB.saveReceipt(rec, { orig: f.origBlob, img: f.imgBlob, thumb: f.thumbBlob });
      if (d.category && !inv) setSetting('lastCategory', d.category);
      setSetting('lastKind', d.kind);
      discardCap();
      closeForm();
      requestPersist();
      busy(false);
      await openTab('home');
      toast(inv ? `請求書として保存しました（${jpDate(rec.dueDate)}払い ${yen(rec.amount)}）`
        : `保存しました（${jpDate(rec.date)} ${yen(rec.amount)}）`);
    } else {
      // 支払済みにしただけなら更新日時は変えない（スタッフの修正と食い違わないように）
      const changed = !!f.newEdit || contentChanged(f.record, d);
      const rec = Object.assign({}, f.record, {
        date: d.date, amount: amount || 0, payee: d.payee, category: d.category, memo: d.memo, ...kindFields,
        updatedAt: changed ? now : f.record.updatedAt,
      });
      const blobs = {};
      if (f.newEdit) {
        rec.edit = f.newEdit;
        rec.blur = f.newBlur;
        blobs.img = f.imgBlob;
        blobs.thumb = f.thumbBlob;
      }
      await DB.saveReceipt(rec, blobs);
      closeForm();
      state.listMonth = ymOf(rec.date);
      state.listKind = kindOf(rec);
      busy(false);
      await openTab('list');
      toast('変更を保存しました');
    }
  } catch (e) {
    showError(e, '保存');
  } finally {
    busy(false);
  }
}

async function openRecord(id) {
  busy('読み込んでいます…');
  try {
    const rec = await DB.getReceipt(id);
    const img = await DB.getBlob(id, 'img');
    if (!rec || !img) throw new Error('データが見つかりません');
    state.form = {
      mode: 'edit', record: rec, imgBlob: img,
      data: {
        kind: kindOf(rec), date: rec.date, amount: String(rec.amount ?? ''), payee: rec.payee || '', category: rec.category || '', memo: rec.memo || '',
        dueDate: rec.dueDate || '', paidAt: rec.paidAt || '',
      },
      // 支払予定日が「翌月15日」のままなら、請求日を直したときに一緒に直す
      auto: { due: isInvoice(rec) && rec.dueDate === nextMonth15(rec.date) },
    };
    openForm();
    // スタッフから取り込んだ領収書には元の写真がないので「加工をやり直す」は出さない
    $('#btnRedo').hidden = rec.hasOrig === false;
    $('#btnViewOrig').hidden = rec.hasOrig === false;
  } catch (e) {
    showError(e, '読み込み');
  } finally {
    busy(false);
  }
}

async function redoProcessing() {
  const f = state.form;
  if (!f || f.mode !== 'edit') return;
  readForm();
  busy('元の写真を読み込んでいます…');
  await paint();
  try {
    const orig = await DB.getBlob(f.record.id, 'orig');
    if (!orig) throw new Error('元の写真が見つかりません');
    await startCapture({ origBlob: orig, purpose: 'redo', recordId: f.record.id, edit: f.newEdit || f.record.edit });
  } catch (e) {
    showError(e, '読み込み');
  } finally {
    busy(false);
  }
}

async function deleteRecord() {
  const f = state.form;
  if (!f || f.mode !== 'edit') return;
  const r = f.record;
  if (!confirm(`この${kindWord(kindOf(r))}を削除しますか？\n\n${jpDate(r.date)}　${yen(r.amount)}　${r.payee || ''}\n\n削除すると元に戻せません。`)) return;
  try {
    await DB.deleteReceipt(r.id);
    closeForm();
    await openTab('list');
    toast('削除しました');
  } catch (e) { showError(e, '削除'); }
}

// ---------- 画像を大きく見る ----------
async function openViewer(blob) {
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = URL.createObjectURL(blob);
  $('#viewer').hidden = false;
  await paint();
  await viewerZoom.setSrc(viewerUrl);
}
function closeViewer() {
  $('#viewer').hidden = true;
  viewerZoom.clear();
  if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; }
}

// ---------- ホーム ----------
async function renderHome() {
  const all = await DB.allReceipts();
  const ym = ymOf(todayStr());
  // ホームの合計は現金の領収書だけ
  const items = all.filter(r => !isInvoice(r) && r.date && r.date.startsWith(ym));
  const total = items.reduce((s, r) => s + (r.amount || 0), 0);
  const [y, m] = ym.split('-');
  $('#homeSummary').innerHTML = '';
  const left = document.createElement('div');
  left.innerHTML = `<div class="sub">${y}年${Number(m)}月の領収書（${items.length}件）</div><b>${yen(total)}</b>`;
  const btn = document.createElement('button');
  btn.className = 'btn';
  btn.type = 'button';
  btn.textContent = '一覧を見る ›';
  btn.onclick = () => { state.listMonth = ym; state.listKind = 'receipt'; openTab('list'); };
  $('#homeSummary').append(left, btn);
  // 未払いの請求書
  const unpaid = all.filter(r => isInvoice(r) && !r.paidAt);
  const box = $('#homeInvoice');
  box.innerHTML = '';
  box.hidden = !unpaid.length;
  if (unpaid.length) {
    const next = unpaid.map(r => r.dueDate || '').filter(Boolean).sort()[0];
    const nextItems = unpaid.filter(r => r.dueDate === next);
    const l = document.createElement('div');
    l.innerHTML = `<div class="sub">📄 未払いの請求書 ${unpaid.length}件</div>` +
      `<b>${next ? `${jpDate(next)}払い ` : ''}${yen(nextItems.reduce((s, r) => s + (r.amount || 0), 0))}</b>`;
    const b = document.createElement('button');
    b.className = 'btn';
    b.type = 'button';
    b.textContent = '見る ›';
    b.onclick = () => { state.listKind = 'invoice'; state.listMonth = oldestUnpaidMonth(all) || ym; openTab('list'); };
    box.append(l, b);
  }
}

// 未払いの請求書のうち、いちばん古い請求月
function oldestUnpaidMonth(all) {
  const ds = all.filter(r => isInvoice(r) && !r.paidAt && r.date).map(r => r.date).sort();
  return ds.length ? ymOf(ds[0]) : null;
}

// ---------- 一覧 ----------
function buildRow(r) {
  const li = document.createElement('li');
  const img = document.createElement('img');
  img.alt = '';
  const main = document.createElement('div');
  main.className = 'rec-main';
  const p = document.createElement('div');
  p.className = 'rec-payee';
  p.textContent = r.payee || (isInvoice(r) ? '（取引先なし）' : '（支払先なし）');
  const sub = document.createElement('div');
  sub.className = 'rec-sub';
  sub.textContent = isInvoice(r)
    ? `請求 ${shortDate(r.date)} → ${shortDate(r.dueDate)}払い　${r.category || '科目なし'}　👤${ownerOf(r)}`
    : `${jpDate(r.date)}　${r.category || '科目なし'}　👤${ownerOf(r)}`;
  const addBadge = (cls, text) => {
    const b = document.createElement('span');
    b.className = 'badge ' + cls;
    b.textContent = text;
    sub.appendChild(b);
  };
  if (isInvoice(r)) {
    if (r.paidAt) addBadge('paid', `✓支払済み ${shortDate(r.paidAt)}`);
    else addBadge('unpaid', '未払い');
  }
  if (!isMine(r)) addBadge('imported', '取り込み');
  else if (r.sharedAt && (r.updatedAt || '') > r.sharedAt) addBadge('edited', '共有後に修正');
  else if (r.sharedAt) addBadge('shared', '✓共有済み');
  main.append(p, sub);
  const amt = document.createElement('div');
  amt.className = 'rec-amt';
  amt.textContent = yen(r.amount);
  const share = document.createElement('button');
  share.type = 'button';
  share.className = 'rec-share';
  share.textContent = '📤';
  share.setAttribute('aria-label', `この${kindWord(kindOf(r))}を保存`);
  share.onclick = e => { e.stopPropagation(); shareRecord(r.id); };
  li.append(img, main, amt, share);
  li.onclick = () => openRecord(r.id);
  DB.getBlob(r.id, 'thumb').then(b => {
    if (!b) return;
    const u = URL.createObjectURL(b);
    state.listUrls.push(u);
    img.src = u;
  }).catch(() => {});
  return li;
}

async function renderList() {
  if (!state.listMonth) state.listMonth = ymOf(todayStr());
  const kind = state.listKind === 'invoice' ? 'invoice' : 'receipt';
  const ym = state.listMonth;
  const [y, m] = ym.split('-');
  $('#monthLabel').textContent = `${y}年${Number(m)}月`;
  const all = await DB.allReceipts();
  renderOwnerFilter(all);
  document.querySelectorAll('#listKindSeg button').forEach(b => b.classList.toggle('on', b.dataset.kind === kind));
  const unpaidAll = all.filter(r => isInvoice(r) && !r.paidAt).length;
  $('#invoiceTabNote').textContent = unpaidAll ? `未払い ${unpaidAll}件` : 'あとで振込';
  const items = all.filter(r => kindOf(r) === kind && r.date && r.date.startsWith(ym) && ownerMatch(r))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || '').localeCompare(a.createdAt || ''));
  const total = items.reduce((s, r) => s + (r.amount || 0), 0);
  $('#monthTotal').textContent = yen(total);
  $('#monthTotalLabel').textContent = kind === 'invoice' ? 'この月の請求書の合計（請求日で集計）' : 'この月の合計';
  const unpaid = items.filter(r => isInvoice(r) && !r.paidAt);
  $('#monthCount').textContent = kind === 'invoice' && unpaid.length
    ? `${items.length}件（未払い ${unpaid.length}件 ${yen(unpaid.reduce((s, r) => s + (r.amount || 0), 0))}）` : `${items.length}件`;
  state.listUrls.forEach(u => URL.revokeObjectURL(u));
  state.listUrls = [];
  const ul = $('#recList');
  ul.innerHTML = '';
  const groups = $('#invoiceGroups');
  groups.innerHTML = '';
  $('#listEmpty').hidden = items.length > 0;
  $('#listEmpty').textContent = `この月の${kindWord(kind)}はありません`;
  if (kind === 'receipt') {
    for (const r of items) ul.appendChild(buildRow(r));
    return;
  }
  // 請求書：支払予定日ごとにまとめる
  const byDue = new Map();
  for (const r of items) {
    const k = r.dueDate || '';
    if (!byDue.has(k)) byDue.set(k, []);
    byDue.get(k).push(r);
  }
  for (const due of [...byDue.keys()].sort()) {
    const list = byDue.get(due);
    const sum = list.reduce((s, r) => s + (r.amount || 0), 0);
    const notPaid = list.filter(r => !r.paidAt);
    const card = document.createElement('div');
    card.className = 'card pay-group' + (notPaid.length ? '' : ' done');
    const h = document.createElement('div');
    h.className = 'pay-head';
    h.innerHTML = `<div><b>${due ? jpDate(due) + '払い' : '支払予定日なし'}</b><div class="sub">${list.length}件　${
      notPaid.length ? `未払い ${notPaid.length}件` : '✓すべて支払済み'}</div></div><b class="pay-sum">${yen(sum)}</b>`;
    card.appendChild(h);
    // 取引先ごとの合計（振込のときに見る）
    const byPayee = new Map();
    for (const r of list) byPayee.set(r.payee || '（取引先なし）', (byPayee.get(r.payee || '（取引先なし）') || 0) + (r.amount || 0));
    const pl = document.createElement('div');
    pl.className = 'pay-payees';
    for (const [name, amt] of byPayee) {
      const row = document.createElement('div');
      const n = list.filter(r => (r.payee || '（取引先なし）') === name).length;
      row.innerHTML = '<span></span><span></span>';
      row.children[0].textContent = `${name}（${n}件）`;
      row.children[1].textContent = yen(amt);
      pl.appendChild(row);
    }
    card.appendChild(pl);
    const btn = document.createElement('button');
    btn.type = 'button';
    if (notPaid.length) {
      btn.className = 'btn primary';
      btn.textContent = `✓ 振り込んだので支払済みにする（${notPaid.length}件）`;
      btn.onclick = () => markPaid(notPaid, due).catch(e => showError(e, '変更'));
    } else {
      btn.className = 'btn small';
      btn.textContent = '未払いに戻す';
      btn.onclick = () => markUnpaid(list, due).catch(e => showError(e, '変更'));
    }
    card.appendChild(btn);
    const sub = document.createElement('ul');
    sub.className = 'rec-list';
    for (const r of list) sub.appendChild(buildRow(r));
    card.appendChild(sub);
    groups.appendChild(card);
  }
}

// まとめて支払済みにする（更新日時は変えない＝スタッフとの「修正」のやり取りに影響させない）
async function markPaid(list, due) {
  const sum = list.reduce((s, r) => s + (r.amount || 0), 0);
  const today = todayStr();
  const ok = await sheet({
    title: `${due ? jpDate(due) + '払いの' : ''}請求書 ${list.length}件（合計 ${yen(sum)}）を支払済みにしますか？`,
    text: '振込が終わってから押してください。',
    buttons: [
      { label: `✓ 今日（${jpDate(today)}）支払った`, value: today, primary: true },
      ...(due && due < today ? [{ label: `✓ 支払予定日（${jpDate(due)}）に支払った`, value: due }] : []),
      { label: 'やめる', value: null },
    ],
  });
  if (!ok) return;
  for (const r of list) await DB.saveReceipt(Object.assign({}, r, { paidAt: ok }), {});
  await renderList();
  toast(`${list.length}件を支払済みにしました`);
}

async function markUnpaid(list, due) {
  if (!confirm(`${due ? jpDate(due) + '払いの' : ''}請求書 ${list.length}件を「未払い」に戻しますか？`)) return;
  for (const r of list) await DB.saveReceipt(Object.assign({}, r, { paidAt: '' }), {});
  await renderList();
  toast('未払いに戻しました');
}

// 登録者の絞り込み（all＝全員 / me＝自分 / それ以外＝その名前）
function ownerMatch(r) {
  const f = state.listOwner || 'all';
  if (f === 'all') return true;
  if (f === 'me') return isMine(r);
  return !isMine(r) && (r.owner || '不明') === f;
}

function renderOwnerFilter(all) {
  const sel = $('#ownerFilter');
  const others = [...new Set(all.filter(r => !isMine(r)).map(r => r.owner || '不明'))].sort();
  const opts = [['all', '全員'], ['me', `自分（${state.settings.userName || '名前未設定'}）`], ...others.map(n => [n, n])];
  if (!opts.some(o => o[0] === state.listOwner)) state.listOwner = 'all';
  sel.innerHTML = '';
  for (const [v, t] of opts) {
    const o = document.createElement('option');
    o.value = v; o.textContent = t;
    sel.appendChild(o);
  }
  sel.value = state.listOwner || 'all';
}

function shiftMonth(delta) {
  const [y, m] = state.listMonth.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  state.listMonth = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
  renderList().catch(e => showError(e, '表示'));
}

// ---------- 設定 ----------
function renderSettings() {
  const ul = $('#catList');
  ul.innerHTML = '';
  const cats = state.settings.categories;
  cats.forEach((c, i) => {
    const li = document.createElement('li');
    li.dataset.i = i;
    const name = document.createElement('span');
    name.className = 'cat-name';
    name.textContent = c;
    const mk = (label, act, extra) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mini' + (extra || '');
      b.textContent = label;
      b.dataset.act = act;
      return b;
    };
    const up = mk('↑', 'up');
    up.disabled = i === 0;
    li.append(name, up, mk('名前変更', 'ren'), mk('削除', 'del', ' danger'));
    ul.appendChild(li);
  });
  $('#userNameInput').value = state.settings.userName || '';
  $('#blurThreshold').value = state.settings.blurThreshold;
  $('#appVersion').textContent = APP_VERSION;
  renderStorageInfo();
}

async function renderStorageInfo() {
  const el = $('#storageInfo');
  try {
    const all = await DB.allReceipts();
    let text = `保存している領収書：${all.length}件`;
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      text += `\n使っている容量：約${Math.round((est.usage || 0) / 1024 / 1024)}MB`;
    }
    if (navigator.storage && navigator.storage.persisted) {
      const p = await navigator.storage.persisted();
      text += p ? '\n保護：有効（iPhoneが勝手に消さない設定）' : '\n保護：未設定（ホーム画面から開いて使ってください）';
    }
    el.textContent = text;
    el.style.whiteSpace = 'pre-line';
  } catch (e) { el.textContent = '確認できませんでした'; }
}

async function onCategoryAction(e) {
  const b = e.target.closest('button');
  if (!b) return;
  const i = Number(b.closest('li').dataset.i);
  const cats = [...state.settings.categories];
  const act = b.dataset.act;
  if (act === 'up' && i > 0) {
    [cats[i - 1], cats[i]] = [cats[i], cats[i - 1]];
    await setSetting('categories', cats);
  } else if (act === 'ren') {
    const nv = (prompt('新しい名前を入れてください', cats[i]) || '').trim();
    if (!nv || nv === cats[i]) return;
    if (cats.includes(nv)) { alert('同じ名前の科目がすでにあります'); return; }
    const old = cats[i];
    cats[i] = nv;
    await setSetting('categories', cats);
    const all = await DB.allReceipts();
    const hits = all.filter(r => r.category === old);
    for (const r of hits) await DB.saveReceipt(Object.assign({}, r, { category: nv }), {});
    toast(hits.length ? `名前を変えました（保存済みの${hits.length}件も変更）` : '名前を変えました');
  } else if (act === 'del') {
    if (cats.length <= 1) { alert('科目は最低1つ必要です'); return; }
    if (!confirm(`「${cats[i]}」を選択肢から削除しますか？\n（すでに保存した領収書の科目はそのまま残ります）`)) return;
    cats.splice(i, 1);
    await setSetting('categories', cats);
  }
  renderSettings();
}

async function addCategory() {
  const inp = $('#newCat');
  const v = inp.value.trim();
  if (!v) return;
  const cats = [...state.settings.categories];
  if (cats.includes(v)) { alert('同じ名前の科目がすでにあります'); return; }
  cats.push(v);
  await setSetting('categories', cats);
  inp.value = '';
  renderSettings();
  toast(`「${v}」を追加しました`);
}

async function requestPersist() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
      await navigator.storage.persist();
    }
  } catch (_) { /* 無視 */ }
}

// ---------- はじめに ----------
function bindEvents() {
  $('#backBtn').onclick = () => goBack();
  document.querySelectorAll('#tabbar button').forEach(b => { b.onclick = () => openTab(b.dataset.tab); });

  $('#camInput').addEventListener('change', e => onFilePicked(e.target));
  $('#libInput').addEventListener('change', e => onFilePicked(e.target));

  $('#btnAutoDetect').onclick = () => {
    const c = Imaging.detectQuad(state.cap.preview);
    if (c) { cornerEditor.setCorners(c); toast('四隅を検出しました'); }
    else alert('四隅を見つけられませんでした。\n●を指で動かして合わせてください。\n\n（暗い色の机の上で撮ると見つけやすくなります）');
  };
  $('#btnFullFrame').onclick = () => cornerEditor.setCorners(Imaging.fullQuad());
  $('#btnCornersOk').onclick = () => confirmCorners();

  $('#modeSeg').addEventListener('click', e => {
    const b = e.target.closest('button[data-mode]');
    const cap = state.cap;
    if (!b || !cap || cap.mode === b.dataset.mode) return;
    cap.mode = b.dataset.mode;
    setSetting('lastMode', cap.mode);
    rerender();
  });
  $('#strength').addEventListener('input', e => { $('#strengthVal').textContent = e.target.value; });
  $('#strength').addEventListener('change', e => {
    const cap = state.cap;
    if (!cap) return;
    cap.strength = Number(e.target.value);
    setSetting('lastStrength', cap.strength);
    rerender();
  });
  $('#btnRotate').onclick = () => {
    const cap = state.cap;
    if (!cap) return;
    cap.rotation = (cap.rotation + 1) % 4;
    rerender('回転しています…');
  };
  $('#btnFixCorners').onclick = async () => {
    show('corners');
    await paint();
    cornerEditor.resize();
  };
  $('#btnRetake').onclick = () => {
    discardCap();
    state.form = null;
    show('home');
    $('#camInput').click();
  };
  $('#btnImageOnly').onclick = () => saveImageOnly();
  $('#btnResultNext').onclick = () => resultNext();

  $('#fAmount').addEventListener('input', () => { markUser('amount'); renderOcrUi(); });
  $('#fDate').addEventListener('input', () => { markUser('date'); renderOcrUi(); });
  $('#fDate').addEventListener('change', () => { markUser('date'); renderOcrUi(); });
  $('#fCategory').addEventListener('change', () => { markUser('category'); renderCategoryNote(); });
  $('#kindSeg').addEventListener('click', e => {
    const b = e.target.closest('button[data-kind]');
    if (b) setKind(b.dataset.kind);
  });
  $('#fDue').addEventListener('input', () => { markUser('due'); updateDue(); });
  $('#fDue').addEventListener('change', () => { markUser('due'); updateDue(); });
  $('#fPaid').addEventListener('change', () => {
    if ($('#fPaid').checked && !$('#fPaidDate').value) $('#fPaidDate').value = todayStr();
    $('#fPaidDate').hidden = !$('#fPaid').checked;
  });
  $('#listKindSeg').addEventListener('click', e => {
    const b = e.target.closest('button[data-kind]');
    if (!b || state.listKind === b.dataset.kind) return;
    state.listKind = b.dataset.kind;
    // 請求書を開いたら、まだ払っていない一番古い月を見せる
    if (state.listKind === 'invoice') {
      DB.allReceipts().then(all => {
        const m = oldestUnpaidMonth(all);
        if (m) state.listMonth = m;
        return renderList();
      }).catch(err => showError(err, '表示'));
    } else renderList().catch(err => showError(err, '表示'));
  });
  $('#fPayee').addEventListener('input', () => suggestCategory());
  $('#fPayee').addEventListener('change', () => suggestCategory());
  $('#fMemo').addEventListener('input', () => suggestCategory());
  $('#btnGuideForm').onclick = () => openGuide();
  $('#btnGuideHome').onclick = () => openGuide();
  $('#btnGuideSettings').onclick = () => openGuide();
  $('#guideSearch').addEventListener('input', () => renderGuide());
  $('#btnOcr').onclick = () => runOcr(true);
  $('#btnShareOne').onclick = () => shareCurrent();
  $('#btnMonthExport').onclick = () => exportMonth();
  $('#btnExcel').onclick = () => exportExcel();
  $('#btnShareExport').onclick = () => exportForShare();
  $('#importInput').addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try { await importShare(file); } finally { e.target.value = ''; }
  });
  $('#ownerFilter').addEventListener('change', e => {
    state.listOwner = e.target.value;
    renderList().catch(err => showError(err, '表示'));
  });
  $('#btnHelpHome').onclick = () => openHelp();
  $('#btnHelpSettings').onclick = () => openHelp();
  $('#btnSaveName').onclick = async () => {
    const v = $('#userNameInput').value.trim();
    if (!v) { alert('名前を入れてください'); return; }
    try { await saveUserName(v); } catch (e) { showError(e, '保存'); }
  };
  $('#fAmount').addEventListener('blur', e => { e.target.value = fmtAmountInput(e.target.value); });
  $('#fAmount').addEventListener('focus', e => {
    const n = parseAmount(e.target.value);
    e.target.value = n === null ? '' : String(n);
  });
  $('#formImgBox').onclick = () => { if (state.form) openViewer(state.form.imgBlob); };
  $('#btnSave').onclick = () => saveForm();
  $('#btnRedo').onclick = () => redoProcessing();
  $('#btnViewOrig').onclick = async () => {
    const f = state.form;
    if (!f || f.mode !== 'edit') return;
    const b = await DB.getBlob(f.record.id, 'orig');
    if (b) openViewer(b); else alert('元の写真が見つかりません');
  };
  $('#btnDelete').onclick = () => deleteRecord();

  $('#prevMonth').onclick = () => shiftMonth(-1);
  $('#nextMonth').onclick = () => shiftMonth(1);

  $('#catList').addEventListener('click', e => onCategoryAction(e).catch(err => showError(err, '変更')));
  $('#btnAddCat').onclick = () => addCategory().catch(err => showError(err, '追加'));
  $('#newCat').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addCategory(); } });
  $('#blurThreshold').addEventListener('change', e => {
    const v = Math.max(0, Math.round(Number(e.target.value) || 0));
    e.target.value = v;
    setSetting('blurThreshold', v);
    toast('基準値を変更しました');
  });

  $('#viewerClose').onclick = () => closeViewer();
}

async function init() {
  cornerEditor = new CornerEditor($('#cornerStage'), $('#cornerCanvas'), $('#loupe'));
  resultZoom = new PanZoom($('#resultViewer'));
  viewerZoom = new PanZoom($('#viewerStage'));
  bindEvents();
  try {
    await loadSettings();
  } catch (e) {
    alert('データの保存場所を開けませんでした。\nSafari の「プライベートブラウズ」では使えません。\n\n' + (e && e.message ? e.message : e));
    state.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }
  state.listMonth = ymOf(todayStr());
  $('#appVersion').textContent = APP_VERSION;
  try { await migrateCategories(); } catch (e) { console.error(e); }
  await openTab('home');
  loadGuide();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // 新しい版が届いたら、作業中でなければ自動で読み込み直す（古い画面のまま使わないように）
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      const idle = () => !state.cap && !state.form && $('#busy').hidden && $('#sheet').hidden;
      const tryReload = () => {
        if (reloaded) return;
        if (idle()) { reloaded = true; location.reload(); }
        else setTimeout(tryReload, 3000);
      };
      tryReload();
    });
    navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(e => console.warn('SW', e));
  }
  // はじめて開いたときは名前を聞く
  if (!state.settings.userName) {
    const v = await askName(true);
    if (v) await saveUserName(v);
  }
}

document.addEventListener('DOMContentLoaded', () => { init().catch(e => showError(e, '起動')); });
