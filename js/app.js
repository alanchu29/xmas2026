import { createStore } from './store.js?v=20261212a';
import { EVENT, SCHEDULE, RULES, REMINDERS, GAMES, PRIVILEGE, PRIVILEGE_RULES } from './config.js?v=20261212a';
import * as L from './logic.js?v=20261212a';
import { DECKS, SEED_CARDS, CARDS_VERSION, CONFLICTS } from './cards.js?v=20261212a';

// ── 基本工具 ─────────────────────────────────────
const $ = (sel) => document.querySelector(sel);
const $view = $('#view');
const $nav = $('#nav');
const $mode = $('#mode');
const $me = $('#me');

let store;
let S = {};
let tab = 'home';
let pending = false;
let inChange = false; // 正在處理 change 事件（見下方 change 監聽）
let pressing = false; // 手指／滑鼠按著：這時重畫會讓按鈕被換掉、這次點擊失效
let lastStage = '';
const prevStatus = {};
const openDetails = new Set(); // 記住哪些 <details> 是展開的，重新繪製時保持狀態
const regrouping = new Set(); // 哪些關卡正在「調整分組」（顯示組別選單）

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtNum = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));
const uid = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2400);
}

// ── 手機提醒：震動、音效、分頁標題閃爍 ──────────────────
// 只在網頁開著時有效（背景推播需要伺服器，這次不做）。
// iPhone 不支援震動；音效要使用者先點過畫面一次才能播放（瀏覽器規定）。
let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* 不支援就算了 */ }
}
function chime(hot = true) {
  if (!audioCtx || audioCtx.state !== 'running') return;
  const notes = hot ? [880, 1175, 1568] : [660, 880];
  const t0 = audioCtx.currentTime;
  notes.forEach((f, i) => {
    const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    const t = t0 + i * 0.16;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    o.connect(g).connect(audioCtx.destination);
    o.start(t); o.stop(t + 0.3);
  });
}
const baseTitle = document.title;
let flashTimer = null;
function flashTitle(msg) {
  stopFlash();
  let on = false;
  flashTimer = setInterval(() => { on = !on; document.title = on ? msg : baseTitle; }, 900);
  document.title = msg;
}
function stopFlash() { clearInterval(flashTimer); flashTimer = null; document.title = baseTitle; }
window.addEventListener('focus', stopFlash);
function alertMe(msg, hot = true) {
  toast(msg);
  chime(hot);
  try { navigator.vibrate?.(hot ? [200, 100, 200, 100, 400] : [150]); } catch { /* iPhone 沒有 */ }
  if (document.hidden || !document.hasFocus()) flashTitle(msg);
}

// ── 抽卡期間螢幕保持亮著（Screen Wake Lock）────────────
// 關主一開放抽卡，所有開著網頁的手機都會自動要求；抽卡結束就放掉。
// 有些手機要使用者點一下才准 → 抽卡頁會顯示「點我讓螢幕保持亮著」。
let wakeLock = null;
let wantWake = false;
let wakeState = 'off'; // off | on | fail | unsupported
async function requestWake() {
  if (!('wakeLock' in navigator)) { setWake('unsupported'); return; }
  if (wakeLock || document.hidden) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!wantWake) { lock.release(); return; }
    wakeLock = lock;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; if (wantWake) setWake('fail'); });
    setWake('on');
  } catch { setWake('fail'); }
}
function releaseWake() {
  const l = wakeLock; wakeLock = null;
  try { l?.release(); } catch { /* 已經放掉 */ }
  setWake('off');
}
function setWake(st) {
  if (st === wakeState) return;
  wakeState = st;
  if (tab === 'cards') render();
}
function syncWake() {
  const want = (S.draw?.status || 'closed') === 'open' || S.ktv?.status === 'pick';
  if (want === wantWake) return;
  wantWake = want;
  if (want) requestWake(); else releaseWake();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  stopFlash();
  // 切回網頁時，系統會自動放掉 wake lock → 重新要一次
  if (wantWake && !wakeLock) requestWake();
});
// 第一次點畫面：解鎖音效；如果 wake lock 之前被拒絕，再試一次
document.addEventListener('pointerdown', () => { unlockAudio(); if (wantWake && !wakeLock) requestWake(); }, { capture: true });

function wakeBadge() {
  if (!wantWake) return '';
  if (wakeState === 'on') return '<p class="wake on">🔆 這段期間這支手機螢幕會保持亮著</p>';
  if (wakeState === 'unsupported') return '<p class="wake">🔅 這支手機的瀏覽器不支援自動保持亮屏，請暫時把「自動鎖定」調長一點，抽完再調回來</p>';
  return '<button class="btn wake-btn" data-act="wake">🔆 點我讓螢幕保持亮著</button>';
}

// 頁面內建的確認視窗（不用瀏覽器的 confirm()，手機上比較好看，預覽環境也能用）
// input = true：多一個輸入框，按確定回傳輸入的文字（取消回傳 false）
function ask(msg, okLabel = '確定', danger = false, input = false) {
  return new Promise((resolve) => {
    const box = $('#ask');
    const ok = box.querySelector('[data-ask="ok"]');
    const inp = box.querySelector('.ask-input');
    box.querySelector('.ask-msg').textContent = msg;
    ok.textContent = okLabel;
    ok.classList.toggle('danger-fill', danger);
    if (inp) {
      const o = typeof input === 'object' ? input : {}; // { text: true, value, max }：一般文字；預設是 4 位數字
      inp.hidden = !input;
      inp.value = o.value || '';
      inp.maxLength = o.max || 4;
      inp.inputMode = o.text ? 'text' : 'numeric';
      if (o.text) inp.removeAttribute('pattern'); else inp.setAttribute('pattern', '[0-9]*');
      inp.classList.toggle('text', !!o.text);
    }
    box.hidden = false;
    (input && inp ? inp : ok).focus();
    const done = (v) => {
      box.hidden = true;
      box.onclick = null;
      if (inp) inp.hidden = true;
      document.removeEventListener('keydown', onKey);
      resolve(v && input ? inp.value.trim() : v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') done(false);
      else if (e.key === 'Enter' && input && e.target === inp) { e.preventDefault(); done(true); }
    };
    document.addEventListener('keydown', onKey);
    box.onclick = (e) => {
      const b = e.target.closest('[data-ask]');
      if (b) done(b.dataset.ask === 'ok');
      else if (e.target === box) done(false);
    };
  });
}

/** 存檔：成功回傳 true；失敗顯示原因並回傳 false（呼叫的地方就不會再跳「已儲存」蓋掉失敗訊息） */
function save(updates) {
  return store.update(updates).then(() => true, (e) => { console.error(e); toast('儲存失敗：' + e.message); return false; });
}

// 草稿模式：每個分頁各自登入（sessionStorage）；正式版：記在這台裝置（localStorage），關掉再開不用重登
const adminStore = () => (store?.kind === 'remote' ? localStorage : sessionStorage);
function isAdmin() {
  try { return adminStore().getItem('xmas2026:admin') === '1'; } catch { return false; }
}
function setAdmin(on) {
  try { on ? adminStore().setItem('xmas2026:admin', '1') : adminStore().removeItem('xmas2026:admin'); } catch {}
  if (!on) store?.logout?.();
}

// ── 我是誰（這台裝置加入的參賽者）─────────────────
// 草稿模式存在 sessionStorage：每個分頁可以當不同的人，方便模擬多人
// 正式版（Apps Script）改存 localStorage，關掉分頁再打開也記得
const idStore = () => (store?.kind === 'local' ? sessionStorage : localStorage);
function getMe() {
  try {
    const id = idStore().getItem('xmas2026:me');
    return id && S.players?.[id] ? id : null;
  } catch { return null; }
}
function setMe(id) {
  let was = null;
  try { was = idStore().getItem('xmas2026:me'); id ? idStore().setItem('xmas2026:me', id) : idStore().removeItem('xmas2026:me'); } catch {}
  if (was !== (id || null)) store?.refresh?.(); // 正式版：換了身分要重新抓，才拿得到自己的任務卡
}
// 接回碼：每個人一組 4 位數，換手機或重開網頁時，輸入名字＋接回碼才能接回身分
function myCode() {
  try { return idStore().getItem('xmas2026:code') || ''; } catch { return ''; }
}
function setMyCode(c) {
  try { c ? idStore().setItem('xmas2026:code', c) : idStore().removeItem('xmas2026:code'); } catch {}
}
const genCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0');
let codeWriting = false;
/** 這台裝置的身分要帶對接回碼：還沒有碼就幫他產生；碼不對（被關主換新、或別人先設了）就登出 */
function checkIdentity() {
  if (isAdmin() || !store) return;
  let id = null;
  try { id = idStore().getItem('xmas2026:me'); } catch {}
  const p = id && S.players?.[id];
  if (!p || !store.fresh()) return;
  if (!p.code) {
    if (codeWriting) return;
    codeWriting = true;
    const c = genCode();
    setMyCode(c);
    save({ [`players/${id}/code`]: c }).finally(() => { codeWriting = false; });
    return;
  }
  if (p.code === true || String(p.code) !== myCode()) {
    setMyCode(null);
    setMe(null);
    toast(`「${p.name}」需要接回碼才能繼續使用，請重新輸入名字和接回碼`);
  }
}
// 禮物編號重複（兩支手機幾乎同時登記，挑到同一個號碼）：
// 關主的手機自動把比較晚登記的那份改成新號碼，並提醒去改禮物上寫的號碼（只在開始挑禮物前）
let giftFixing = false;
function fixGiftNos() {
  if (!isAdmin() || giftFixing || !store?.fresh() || L.ktvInfo(S).status !== 'closed') return;
  const seen = new Map();
  let dup = null;
  Object.entries(S.gifts || {}).filter(([id, g]) => S.players?.[id] && g?.no)
    .sort((a, b) => (a[1].at || 0) - (b[1].at || 0))
    .forEach(([id, g]) => { if (seen.has(g.no)) dup = dup || { id, old: g.no, keep: seen.get(g.no) }; else seen.set(g.no, id); });
  if (!dup) return;
  const no = L.nextGiftNo(S);
  giftFixing = true;
  const who = S.players[dup.id].name;
  save({ [`gifts/${dup.id}/no`]: no })
    .then((ok) => { if (ok) alertMe(`⚠️ #${dup.old} 重複了！${who} 的禮物改成 #${no}，請把禮物上寫的號碼改掉`); })
    .finally(() => { giftFixing = false; });
}
let prevMyGiftNo = null;
const cleanName = (v) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 12);
const joinOpen = () => L.meta(S).joinOpen !== false;
const hhmm = (t) => (t ? new Date(t).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
const you = (pid) => (pid && pid === getMe() ? ' <span class="you">你</span>' : '');

// ── 時間（關主頁「模擬時間」或網址加 ?now=2026-12-12T14:10 可以模擬當天時間）─────
let offset = 0;
let simTime = '';
// 測試期間（真實時間 12/11 以前）才有測試工具和模擬時間；活動當天自動關掉
const testMode = () => Date.now() < Date.parse(EVENT.testToolsUntil + EVENT.tz);
let testWas = testMode();
function applySimTime(v) {
  const ok = testMode() && v && !Number.isNaN(Date.parse(v + EVENT.tz));
  simTime = ok ? v : '';
  offset = ok ? Date.parse(v + EVENT.tz) - Date.now() : 0;
}
try {
  applySimTime(sessionStorage.getItem('xmas2026:now') || new URLSearchParams(location.search).get('now'));
} catch {
  applySimTime(new URLSearchParams(location.search).get('now'));
}
const now = () => Date.now() + offset;
const at = (hhmm) => Date.parse(`${EVENT.date}T${hhmm}${EVENT.tz}`);

function stageNow() {
  const t = now();
  if (t < at(SCHEDULE[0].time)) return { state: 'before' };
  if (t > at('23:59')) return { state: 'after' };
  let cur = SCHEDULE[0];
  for (const it of SCHEDULE) if (at(it.time) <= t) cur = it;
  return { state: 'live', id: cur.id };
}
const stageKey = () => { const s = stageNow(); return s.state + (s.id || ''); };

function fmtDur(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const hh = String(Math.floor((s % 86400) / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return (d ? `${d} 天 ` : '') + `${hh}:${mm}:${ss}`;
}

let autoEnding = false;
let revealWas = false;
function tick() {
  // 開著網頁跨過測試期限：模擬時間失效、測試工具消失
  if (!testMode() && (offset || simTime || testWas)) { testWas = false; applySimTime(''); render(); return; }
  document.querySelectorAll('[data-countdown]').forEach((el) => {
    const ms = Number(el.dataset.countdown) - now();
    el.textContent = ms > 0 ? fmtDur(ms) : '現在！';
  });
  // 第 1 名特權倒數（用真實時間，不受模擬時間影響）
  document.querySelectorAll('[data-deadline]').forEach((el) => { el.textContent = L.mmss(Number(el.dataset.deadline) - Date.now()); });
  checkDrawAuto();
  // 身分檢查：資料一同步完成就檢查（onState 只在資料有變時才跑）
  fixGiftNos();
  const was = getMe();
  checkIdentity();
  if (was && !getMe()) render(true);
  document.querySelectorAll('[data-secs]').forEach((el) => { el.textContent = Math.max(1, Math.ceil((Number(el.dataset.secs) - Date.now()) / 1000)); });
  const rv = L.revealing(L.ktvInfo(S));
  if (revealWas && !rv) {
    revealWas = false;
    const { host, vice } = L.ktvResults(S);
    alertMe(host ? `💀 2027 總召是 ${S.players[host].name}！${vice ? `副召是 ${S.players[vice].name}！` : ''}` : '🎉 評分結果出爐！');
    render();
    return;
  }
  revealWas = rv;
  const k = stageKey();
  if (k !== lastStage) { lastStage = k; if (tab === 'home') render(); }
}

// 抽卡自動化：輪到的人 2 分鐘沒抽 → 自動代抽；大家抽完且第 1 名特權用完，或大家抽完後 5 分鐘 → 自動結束
// ⚠️ 草稿模式由任何一台開著的裝置寫入；正式版要由 Apps Script 依時間判斷
function checkDrawAuto() {
  if (!store || autoEnding || !store.fresh()) return;
  const di = L.drawInfo(S);
  if (di.status !== 'open') return;
  if (di.next) {
    // 輪到的人自己的手機先代抽；關主的手機晚 8 秒當備援（避免兩台同時寫、卡片被蓋掉）
    const mine = getMe() === di.next;
    if (di.turnDeadline && Date.now() >= di.turnDeadline + (mine ? 0 : 8000) && (isAdmin() || mine)) {
      autoEnding = true;
      if (getMe() === di.next) lastDrawSeen = di.next;
      save(drawUpdates(di.next, true)).finally(() => { autoEnding = false; });
    }
    return;
  }
  if (!di.allDone) return;
  if (!di.allDoneAt) { autoEnding = true; save({ 'draw/allDoneAt': Date.now() }).finally(() => { autoEnding = false; }); return; }
  const why = L.autoEndReason(S);
  if (why && (isAdmin() || getMe() === di.crownId || why === 'crown')) { autoEnding = true; save({ 'draw/status': 'done', 'draw/endReason': why }).finally(() => { autoEnding = false; }); }
}

// ── 共用片段 ─────────────────────────────────────
const STATUS = { locked: '未開放', open: '進行中', done: '已結束' };
const medal = (r) => ({ 1: '🥇', 2: '🥈', 3: '🥉' }[r] || r);
const badge = (st) => `<span class="badge ${st}">${STATUS[st]}</span>`;
const det = (key, summary, body, defaultOpen = false) => {
  const open = openDetails.has(key) || (defaultOpen && !openDetails.has('!' + key));
  return `<details data-key="${key}" ${open ? 'open' : ''}><summary>${summary}</summary><div class="det-body">${body}</div></details>`;
};

// ── 首頁：行程總覽 ───────────────────────────────
function viewHome() {
  const st = stageNow();
  let status;
  if (st.state === 'before') {
    status = `距離開趴還有 <strong class="mono" data-countdown="${at(SCHEDULE[0].time)}"></strong>`;
  } else if (st.state === 'live') {
    const it = SCHEDULE.find((x) => x.id === st.id);
    status = `現在進行：<strong>${it.icon} ${esc(it.title)}</strong>`;
  } else {
    status = '活動結束，明年見！🎅';
  }

  const curIdx = st.state === 'live' ? SCHEDULE.findIndex((x) => x.id === st.id) : -1;
  const items = SCHEDULE.map((it, i) => {
    const cls = st.state === 'after' || (curIdx >= 0 && i < curIdx) ? 'done' : i === curIdx ? 'now' : '';
    return `<li class="tl-item ${cls}">
      <div class="tl-time">${esc(it.time)}${it.end ? `<small>${esc(it.end)}</small>` : ''}</div>
      <div class="tl-dot" aria-hidden="true">${it.icon}</div>
      <div class="tl-body">
        <h3>${esc(it.title)} ${cls === 'now' ? '<span class="badge open">進行中</span>' : ''}</h3>
        ${it.place ? `<p class="tl-place">📍 ${esc(it.place)}${it.map ? ` · <a href="${esc(it.map)}" target="_blank" rel="noopener">開地圖</a>` : ''}</p>` : ''}
        <p>${esc(it.desc)}</p>
        ${it.note ? `<p class="tl-note">${esc(it.note)}</p>` : ''}
        ${it.games ? gameChips() : ''}
        ${it.cards ? timelineDraw() : ''}
        ${it.ktv ? timelineKtv() : ''}
      </div>
    </li>`;
  }).join('');

  return `
  <section class="hero">
    <div class="hero-date">${esc(EVENT.dateLabel)}</div>
    <h1>${(EVENT.titleLines || [EVENT.title]).map((t) => `<b>${esc(t)}</b>`).join('')}<span>${esc(EVENT.subtitle)}</span></h1>
    <div class="hero-status">${status}</div>
  </section>
  ${getMe() || isAdmin() ? '' : `<section class="card join-banner">
    <span><b>你還沒加入遊戲</b><span class="muted small">加入後才會出現在計分表上</span></span>
    <button class="btn primary" data-act="tab" data-id="me">加入</button>
  </section>`}
  <section class="card">
    <h2 class="sec-title">當日行程</h2>
    <ol class="timeline">${items}</ol>
  </section>
  <section class="card">
    <h2 class="sec-title">遊戲規則</h2>
    <ul class="rules">${RULES.map(([ic, t]) => `<li><span aria-hidden="true">${ic}</span><span>${esc(t)}</span></li>`).join('')}</ul>
    <div class="pills">${REMINDERS.map((r) => `<span class="pill">${esc(r)}</span>`).join('')}</div>
  </section>
  <p class="foot">※ 主辦單位保留活動內容調整之權利${isAdmin() ? '' : ' · <a class="foot-link" href="#admin">🔑 關主</a>'}</p>`;
}

// 行程「抽任務卡」那一格：抽完顯示自己的組合
function timelineDraw() {
  const me = getMe();
  const di = L.drawInfo(S);
  const d = me && di.draws[me];
  if (d) {
    return `<div class="tl-mission">
      <span>🏪 <b>${esc(d.channel?.text || '—')}</b></span>
      <span>🎯 <b class="hl">${esc((d.adj?.text || '') + (d.cat?.text || ''))}</b></span>
      ${(d.limits || []).length ? d.limits.map((c) => `<span>⛓️ ${esc(c.text)}</span>`).join('') : '<span>⛓️ 免抽限制卡 🛡️</span>'}
      <button class="btn small" data-act="tab" data-id="cards">查看我的任務</button>
    </div>`;
  }
  if (di.status === 'open' && di.order.includes(me)) {
    return `<button class="btn small tl-btn ${L.canDraw(S, me) ? 'primary' : ''}" data-act="tab" data-id="cards">🎴 ${L.canDraw(S, me) ? '輪到你抽卡！' : '抽卡進行中'}</button>`;
  }
  return '<button class="btn small tl-btn" data-act="tab" data-id="cards">🃏 先看看卡池</button>';
}

function gameChips() {
  return `<div class="game-chips">${GAMES.map((g) => {
    const st = L.gameStatus(S, g.id);
    const info = L.gameInfo(S, g.id);
    const locked = st === 'locked';
    return `<button class="game-chip ${st}" data-act="tab" data-id="${g.id}">
      <span class="gc-ic" aria-hidden="true">${locked ? '🔒' : esc(info.icon || '🎮')}</span>
      <span class="gc-tx"><b>${g.label}</b><span>${locked ? '神秘遊戲' : esc(info.name)}</span></span>
      ${badge(st)}
    </button>`;
  }).join('')}</div>`;
}

// ── 小遊戲分頁 ───────────────────────────────────
function viewGame(gid) {
  const g = GAMES.find((x) => x.id === gid);
  const st = L.gameStatus(S, gid);
  const info = L.gameInfo(S, gid);
  const admin = isAdmin();

  if (st === 'locked' && !admin) {
    return `<section class="lock-view">
      <div class="lock-ic" aria-hidden="true">🔒</div>
      <h1>${g.label}還沒開放</h1>
      <p>遊戲內容是機密！關主開放後，這一頁會自動出現遊戲說明和計分表。</p>
      <button class="btn" data-act="tab" data-id="home">回行程</button>
    </section>`;
  }

  const unitTxt = info.unit ? `${esc(info.unit)}，${info.better === 'low' ? '越少越好' : '越多越好'}` : '';
  return `
  ${admin ? adminGamePanel(g, st, info) : ''}
  <section class="game-hero ${st}">
    <div class="game-kicker">${g.label} ${badge(st)}</div>
    <div class="game-icon" aria-hidden="true">${esc(info.icon || '🎮')}</div>
    <h1>${esc(info.name || '（未命名遊戲）')}</h1>
    ${info.tagline ? `<p>${esc(info.tagline)}</p>` : ''}
    ${admin && st === 'locked' ? '<p class="preview-note">👀 關主預覽：玩家目前看不到這些內容</p>' : ''}
  </section>
  <section class="card">
    <h2 class="sec-title">遊戲說明</h2>
    ${info.rules ? `<div class="prose">${esc(info.rules)}</div>` : '<p class="muted">關主還沒填寫規則。</p>'}
    <dl class="facts">
      ${info.props ? `<div><dt>🧰 道具</dt><dd>${esc(info.props)}</dd></div>` : ''}
      ${info.scoring ? `<div><dt>🧮 計分</dt><dd>${esc(info.scoring)}${unitTxt ? `（${unitTxt}）` : ''}</dd></div>` : ''}
    </dl>
  </section>
  ${scoreTable(gid)}`;
}

function scoreTable(gid) {
  const t = L.gameTable(S, gid);
  if (t.mode === 'group') return groupScoreTable(t);
  const rows = t.rows.map((r) => `
    <tr class="${r.rank === 1 ? 'lead' : ''} ${r.rank === null ? 'pending' : ''} ${r.id === getMe() ? 'me' : ''}">
      <td class="rk">${r.rank ? medal(r.rank) : '—'}${r.tied ? '<small>同</small>' : ''}</td>
      <td class="nm">${esc(r.name)}${you(r.id)}</td>
      <td class="num">${r.result === null ? '<span class="muted">未登記</span>' : esc(fmtNum(r.result))}</td>
      <td class="num pts">${r.rank ? r.points : 0}</td>
    </tr>`).join('');
  return `<section class="card">
    <div class="sec-head">
      <h2 class="sec-title">計分表</h2>
      <span class="muted small">已登記 ${t.done} / ${t.total} 人</span>
    </div>
    <div class="table-wrap"><table class="tbl">
      <thead><tr><th>名次</th><th>名字</th><th class="num">成績${t.unit ? `（${esc(t.unit)}）` : ''}</th><th class="num">積分</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="muted">還沒有參加者</td></tr>'}</tbody>
    </table></div>
    <p class="muted small">積分 = 參加人數 − 名次 + 1，同成績同名次；沒有成績 0 分。</p>
  </section>`;
}

function allScoreTable(t) {
  const players = t.rows.filter((r) => !r.gm);
  const body = players.map((r) => `
    <tr class="${r.rank === 1 ? 'lead' : ''} ${r.result === null ? 'pending' : ''} ${r.id === getMe() ? 'me' : ''}">
      <td class="rk">${r.rank ? medal(r.rank) : '—'}${r.tied ? '<small>同</small>' : ''}</td>
      <td class="nm">${esc(r.name)}${you(r.id)}</td>
      <td class="num grp-no">${r.group ? r.group : '<span class="muted">—</span>'}</td>
      <td class="num">${r.result === null ? '<span class="muted">未登記</span>' : esc(fmtNum(r.result))}</td>
      <td class="num pts">${r.points}${r.bonus ? `<small class="bonus">含組內 +${r.bonus}</small>` : ''}</td>
    </tr>`).join('');
  const bonusTxt = t.bonus.length ? `另外各組${t.bonus.map((b, i) => `${['冠軍', '第二名', '第三名', '第四名', '第五名'][i] || `第 ${i + 1} 名`} +${b}`).join('、')}。` : '';
  const lineup = t.groups.map((g) => `<li><b>${g.no}</b><span>${g.rows.map((r) => (r.gm ? '<i>關主</i>' : `${esc(r.name)}${r.id === getMe() ? '<span class="you">你</span>' : ''}`)).join('、')}</span></li>`).join('');
  return `<section class="card">
    <div class="sec-head">
      <h2 class="sec-title">計分表</h2>
      <span class="muted small">${t.groups.length} 組 · 已登記 ${t.done} / ${t.total} 人</span>
    </div>
    <p class="muted small">分組比賽、全場排名：所有人的成績放在一起排，第 1 名 ${t.total} 分，依序少 1 分；${bonusTxt}同成績同名次，沒成績 0 分。</p>
    <div class="table-wrap"><table class="tbl">
      <thead><tr><th>名次</th><th>名字</th><th class="num">組</th><th class="num">成績${t.unit ? `（${esc(t.unit)}）` : ''}</th><th class="num">積分</th></tr></thead>
      <tbody>${body || '<tr><td colspan="5" class="muted">還沒有參加者</td></tr>'}</tbody>
    </table></div>
    ${t.groups.length ? det('lineup', `👥 分組名單（${t.groups.length} 組）`, `<ol class="lineup">${lineup}</ol>${t.gmCount ? `<p class="muted small">人數不足的組由關主下場補位，關主不計分${t.bonus.length ? '，但成績會算進組內名次' : ''}。</p>` : ''}`, true) : '<p class="muted small">關主還沒分組。</p>'}
  </section>`;
}

function groupScoreTable(t) {
  if (t.scope === 'all') return allScoreTable(t);
  const ptsTxt = t.points.map((p, i) => `第 ${i + 1} 名 ${p} 分`).join('、');
  const grpTable = (g) => `
    <div class="grp">
      <h3>第 ${g.no} 組</h3>
      <div class="table-wrap"><table class="tbl">
        <thead><tr><th>組內</th><th>名字</th><th class="num">成績${t.unit ? `（${esc(t.unit)}）` : ''}</th><th class="num">積分</th></tr></thead>
        <tbody>${g.rows.map((r) => `
          <tr class="${r.rank === 1 ? 'lead' : ''} ${r.result === null ? 'pending' : ''} ${r.id === getMe() ? 'me' : ''}">
            <td class="rk">${r.rank ? medal(r.rank) : '—'}${r.tied ? '<small>同</small>' : ''}</td>
            <td class="nm">${esc(r.name)}${r.gm ? ' <span class="tag">補位</span>' : you(r.id)}</td>
            <td class="num">${r.result === null ? '<span class="muted">未登記</span>' : esc(fmtNum(r.result))}</td>
            <td class="num pts">${r.gm ? '<span class="muted">—</span>' : r.points}</td>
          </tr>`).join('')}</tbody>
      </table></div>
    </div>`;
  return `<section class="card">
    <div class="sec-head">
      <h2 class="sec-title">計分表</h2>
      <span class="muted small">${t.groups.length} 組 · 已登記 ${t.done} / ${t.total} 人</span>
    </div>
    <p class="muted small">分組賽：每組依成績排名，${ptsTxt}，沒有成績 0 分。${t.gmCount ? '人數不足的組由關主補位，關主的成績算進組內名次，但關主不拿分。' : ''}</p>
    ${t.groups.length ? `<div class="groups">${t.groups.map(grpTable).join('')}</div>` : '<p class="muted">關主還沒分組。</p>'}
    ${t.ungrouped.length ? `<p class="muted small">尚未分組：${t.ungrouped.map((r) => esc(r.name)).join('、')}</p>` : ''}
  </section>`;
}

/** 登記成績用：照加入順序排（關主補位放最後），輸入時列不會跳動 */
function stable(rows) {
  const at = (r) => (r.gm ? Infinity : S.players?.[r.id]?.createdAt ?? 0);
  return [...rows].sort((a, b) => at(a) - at(b));
}

function adminGamePanel(g, st, info) {
  const res = S.results?.[g.id] || {};
  const hint = {
    locked: '玩家看不到這一關的任何內容。準備好了再按「開放遊戲」。',
    open: '玩家現在可以看到遊戲說明和即時計分表。',
    done: '遊戲已結束，計分表維持公開，仍可修改成績。',
  }[st];
  const sc = L.scoringOf(info);
  const resultInput = (p) => `<input type="number" inputmode="decimal" step="any" enterkeyhint="next" value="${esc(res[p.id] ?? '')}"
        placeholder="${esc(info.unit || '成績')}" data-change="result" data-gid="${g.id}" data-pid="${esc(p.id)}" aria-label="${esc(p.name)} 的成績">`;
  let entries;
  if (sc.mode === 'group') {
    const t = L.gameTable(S, g.id);
    const maxNo = Math.max(0, ...t.groups.map((x) => x.no));
    const opts = (cur) => `<option value="">—</option>${Array.from({ length: maxNo + 1 }, (_, i) => i + 1)
      .map((n) => `<option value="${n}" ${n === cur ? 'selected' : ''}>${n} 組</option>`).join('')}`;
    const editing = regrouping.has(g.id) || !t.groups.length;
    const row = (r) => `
      <div class="entry g ${r.gm ? 'gm' : ''} ${editing ? 'edit' : ''}">
        <span>${r.gm ? '關主 <span class="tag">補位</span>' : esc(r.name)}</span>
        ${editing ? `<select data-change="group" data-gid="${g.id}" data-pid="${esc(r.id)}" aria-label="${esc(r.name)} 的組別">${opts(r.group)}</select>` : ''}
        ${r.gm && sc.scope === 'all' && !sc.bonus.length ? '<span class="muted small gm-note">不計分</span>' : resultInput(r)}
      </div>`;
    entries = `
      <div class="btn-row">
        <button class="btn small" data-act="random-groups" data-gid="${g.id}">🎲 隨機分組（每組 ${sc.size} 人）</button>
        ${t.groups.length ? `<button class="btn small ${editing ? 'on' : ''}" data-act="toggle-regroup" data-gid="${g.id}">${editing ? '✓ 完成調整' : '🔀 調整分組'}</button>
        <button class="btn small ghost" data-act="clear-groups" data-gid="${g.id}">🗑️ 清除分組</button>` : ''}
      </div>
      ${t.gmCount ? `<p class="muted small">不足的組已補上關主（${t.gmCount} 位）${sc.scope === 'all' && !sc.bonus.length ? '，關主下場陪玩，不用登記成績' : '，補位成績也要登記（只用來排組內名次，關主不拿分）'}。</p>` : ''}
      ${sc.scope === 'all' ? `<p class="muted small">全場排名：每組照順序比，所有人的成績最後一起排名${sc.bonus.length ? `，再加組內加分（${sc.bonus.join('/')}）` : ''}。</p>` : ''}
      <div class="entry-groups ${editing ? 'edit' : ''}">
        ${t.groups.map((x) => { const need = x.rows.filter((r) => !(r.gm && sc.scope === 'all' && !sc.bonus.length)); return `<div class="entry-group"><h4><span>第 ${x.no} 組</span><span class="mono">${need.filter((r) => r.result !== null).length}/${need.length}</span></h4>${stable(x.rows).map(row).join('')}</div>`; }).join('')}
        ${t.ungrouped.length ? `<div class="entry-group none"><h4><span>未分組</span><span>${t.ungrouped.length} 人</span></h4>${t.ungrouped.map(row).join('')}</div>` : ''}
      </div>`;
  } else {
    entries = L.gamers(S).map((p) => `
    <label class="entry">
      <span>${esc(p.name)}</span>
      ${resultInput(p)}
    </label>`).join('');
  }
  const form = `
    <form class="stack" data-form="game-info" data-gid="${g.id}">
      <div class="row2">
        <label>名稱<input name="name" value="${esc(info.name)}" required></label>
        <label class="narrow">圖示<input name="icon" value="${esc(info.icon)}" maxlength="4"></label>
      </div>
      <label>一句話介紹<input name="tagline" value="${esc(info.tagline)}"></label>
      <label>遊戲規則<textarea name="rules" rows="5">${esc(info.rules)}</textarea></label>
      <label>道具<input name="props" value="${esc(info.props)}"></label>
      <label>計分說明<textarea name="scoring" rows="2">${esc(info.scoring)}</textarea></label>
      <div class="row2">
        <label>成績單位<input name="unit" value="${esc(info.unit)}" placeholder="秒、顆、分"></label>
        <label>排名方式<select name="better">
          <option value="high" ${info.better !== 'low' ? 'selected' : ''}>數字越大越好</option>
          <option value="low" ${info.better === 'low' ? 'selected' : ''}>數字越小越好</option>
        </select></label>
      </div>
      <div class="row3">
        <label>計分方式<select name="mode">
          <option value="rank" ${info.mode !== 'group' ? 'selected' : ''}>全體排名</option>
          <option value="group" ${info.mode === 'group' ? 'selected' : ''}>分組賽</option>
        </select></label>
        <label>每組人數<input name="groupSize" type="number" min="2" max="10" value="${esc(info.groupSize || 3)}"></label>
        <label>組內名次積分<input name="groupPoints" value="${esc(info.groupPoints || '5,3,1')}" placeholder="5,3,1"></label>
      </div>
      <div class="row2">
        <label>分組賽的排名<select name="scope">
          <option value="all" ${info.scope !== 'group' ? 'selected' : ''}>全場排名給分</option>
          <option value="group" ${info.scope === 'group' ? 'selected' : ''}>組內名次給分</option>
        </select></label>
        <label>組內加分<input name="groupBonus" value="${esc(info.groupBonus ?? '')}" placeholder="3,2,1（空白＝不加）"></label>
      </div>
      <div class="row2">
        <label>喊法清單<select name="caller">
          <option value="" ${info.caller !== '1' ? 'selected' : ''}>不需要</option>
          <option value="1" ${info.caller === '1' ? 'selected' : ''}>需要（淘汰制）</option>
        </select></label>
      </div>
      <p class="muted small">全場排名給分：積分 = 參加人數 − 名次 + 1，再加「組內加分」。組內名次積分只在「組內名次給分」使用。</p>
      <button class="btn primary">儲存遊戲內容</button>
    </form>`;

  return `<section class="card admin-card">
    <h2 class="sec-title">🔑 關主區 · ${g.label}</h2>
    <div class="seg" role="group" aria-label="遊戲狀態">
      <button class="seg-btn ${st === 'locked' ? 'on' : ''}" data-act="status" data-gid="${g.id}" data-st="locked">🔒 未開放</button>
      <button class="seg-btn ${st === 'open' ? 'on' : ''}" data-act="status" data-gid="${g.id}" data-st="open">▶️ 開放遊戲</button>
      <button class="seg-btn ${st === 'done' ? 'on' : ''}" data-act="status" data-gid="${g.id}" data-st="done">🏁 結束</button>
    </div>
    <p class="muted small">${hint}</p>
    ${det(`entry-${g.id}`, '✏️ 登記成績', `<div class="${sc.mode === 'group' ? 'entries-g' : 'entries'}">${entries || '<p class="muted">先到「關主」頁新增參加者。</p>'}</div>
      <button class="btn ghost small" data-act="clear-results" data-gid="${g.id}">清除本關所有成績</button>`, st === 'open')}
    ${info.caller === '1' ? callerPanel(g) : ''}
    ${det(`edit-${g.id}`, '📝 編輯遊戲內容', form)}
  </section>`;
}

// 喊法清單（只有關主看得到）：每一組都照同一份唸，才公平
function callerPanel(g) {
  const c = S.calls?.[g.id];
  const list = c?.list || [];
  let body = '';
  if (list.length) {
    const tiers = [];
    list.forEach((it, i) => {
      if (!tiers.length || tiers[tiers.length - 1].tier !== it.tier) tiers.push({ tier: it.tier, items: [] });
      tiers[tiers.length - 1].items.push({ ...it, no: i + 1 });
    });
    body = `<div class="calls">${tiers.map((t) => `
      <div class="call-tier"><h4>${esc(t.tier)}</h4><ol>${t.items.map((it) => {
        const ans = it.ans || (it.trap ? '不動' : it.call); // 舊清單沒有 ans
        const cls = { 糖: 'tang', 酸: 'suan', 皂: 'zao', 兩個: 'both', 換手: 'swap', 不動: 'trap' }[ans] || '';
        const show = ans === it.call && ans !== '酸' ? '' : `<em>${{ 糖: '→ 舔糖', 酸: '→ 舔酸梅', 皂: '→ 舔皂', 兩個: '→ 一起舔', 換手: '→ 換手', 不動: '→ 不能動' }[ans] || ''}</em>`;
        return `<li class="${cls}"><small>${it.no}</small><b class="${it.call.length > 2 ? 'long' : ''}">${esc(it.call)}</b>${show}</li>`;
      }).join('')}</ol></div>`).join('')}
    </div>
    <ul class="legend call-legend">${Object.entries(L.CALL_KINDS).filter(([k]) => list.some((x) => (x.kind || (x.trap ? 'trap' : 'basic')) === k)).map(([k, v]) => `<li><b>${v.label}</b>（${list.filter((x) => (x.kind || (x.trap ? 'trap' : 'basic')) === k).length}）：${v.hint}</li>`).join('')}</ul>
    <p class="muted small">共 ${list.length} 題。每一組都照這份從第 1 題開始唸，標題是節奏；格子下面的小字是正確動作。成績＝出局前做對的題數，全部做對就是 ${list.length}。</p>`;
  } else {
    body = '<p class="muted small">還沒有清單，按下面的按鈕產生一份。</p>';
  }
  return det(`calls-${g.id}`, '📣 喊法清單', `
    ${body}
    <form class="call-form" data-form="gen-calls" data-gid="${g.id}">
      <label class="narrow">題數<input name="count" type="number" min="5" max="60" value="${esc(list.length || 30)}"></label>
      <label>難度<select name="level">${Object.entries(L.CALL_LEVELS).map(([v, t]) => `<option value="${v}" ${String(c?.level || (c?.traps ? 3 : 2)) === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      <button class="btn">${list.length ? '重新產生' : '產生清單'}</button>
    </form>`, true);
}

// ── 總排名 ───────────────────────────────────────
const PRIV_ICON = {
  crown: ['👑', '第 1 名：重抽／換卡＋隨機送一張限制卡'],
  shield: ['🛡️', '前 3 名：免抽限制卡'],
  devil: ['😈', '倒數 3 名：加抽一張限制卡'],
};
function privMark(p) {
  const [ic, title] = PRIV_ICON[p.kind];
  return p.pending
    ? ` <span class="priv pend" title="同分卡在名額邊界，待關主決定：${title}">${ic}<small>?</small></span>`
    : ` <span class="priv" title="${title}">${ic}</span>`;
}
function viewTotal() {
  const { rows, anyOpen } = L.overall(S);
  const heads = GAMES.map((g) => {
    const st = L.gameStatus(S, g.id);
    const info = L.gameInfo(S, g.id);
    return `<th class="num" title="${st === 'locked' ? '未開放' : esc(info.name)}">${st === 'locked' ? '🔒' : esc(info.icon || g.num)}<small>${g.label}</small></th>`;
  }).join('');
  const meId = getMe();
  const mine = rows.find((r) => r.id === meId);
  const priv = L.privileges(S);
  // KTV 評分完成（揭曉）後，表格往右多出禮物分數和最終分數；關主在揭曉前就看得到
  const ki = L.ktvInfo(S);
  const ext = anyOpen && ((ki.status === 'revealed' && !L.revealing(ki)) || (isAdmin() && ki.status !== 'closed'));
  const kres = ext ? L.ktvResults(S) : null;
  const kr = (id) => kres?.rows.find((x) => x.id === id);
  const hasPen = !!kres?.rows.some((x) => x.penalty);
  const dash = '<span class="muted">·</span>';
  const ktvCells = (id) => {
    const k = kr(id);
    if (!k) return `<td class="num k-first">${dash}</td><td class="num">${dash}</td>${hasPen ? `<td class="num">${dash}</td>` : ''}<td class="num">${dash}</td>`;
    const role = ki.status !== 'revealed' ? '' : id === kres.host ? '<small class="k-role host">💀總召</small>' : id === kres.vice ? '<small class="k-role vice">🫡副召</small>' : '';
    return `<td class="num k-first">${k.raw === null ? dash : fmtNum(k.raw)}</td>
      <td class="num">${k.bonus ? `<span class="k-bonus">+${fmtNum(k.bonus)}</span>` : dash}</td>
      ${hasPen ? `<td class="num">${k.penalty ? `<span class="k-pen">−${fmtNum(k.penalty)}</span>` : dash}</td>` : ''}
      <td class="num pts k-final">${k.score === null ? dash : fmtNum(k.score)}${k.rank ? `<small>第${k.rank}</small>` : ''}${role}</td>`;
  };
  const body = rows.map((r) => `
    <tr class="${r.rank === 1 && anyOpen ? 'lead' : ''} ${r.id === meId ? 'me' : ''}">
      <td class="rk stk">${anyOpen ? medal(r.rank) : '—'}${anyOpen && r.tied ? '<small>同</small>' : ''}${anyOpen && r.brokeBy ? `<small title="${{ wins: '總分同分，比單關第 1 名次數', seconds: '總分同分，比單關第 2 名次數', manual: '總分同分，關主決定' }[r.brokeBy]}">${{ wins: '冠', seconds: '亞', manual: '主' }[r.brokeBy]}</small>` : ''}</td>
      <td class="nm stk stk2">${esc(r.name)}${you(r.id)}${anyOpen && priv[r.id] ? privMark(priv[r.id]) : ''}</td>
      ${GAMES.map((g) => `<td class="num">${r.byGame[g.id] === null ? '<span class="muted">·</span>' : r.byGame[g.id]}</td>`).join('')}
      <td class="num pts">${r.total}</td>
      ${ext ? ktvCells(r.id) : ''}
    </tr>`).join('');

  return `<section class="card">
    <div class="sec-head">
      <h2 class="sec-title">總排名</h2>
      <span class="muted small">${GAMES.map((g) => `${g.label}${STATUS[L.gameStatus(S, g.id)]}`).join(' · ')}</span>
    </div>
    ${anyOpen ? '' : '<p class="muted">小遊戲還沒開始，開放後這裡會即時更新。</p>'}
    ${anyOpen && mine ? `<p class="my-rank">你目前第 <b>${mine.rank}</b> 名，<b>${mine.total}</b> 分${mine.tied ? '（同分）' : ''}</p>` : ''}
    ${ext ? `<p class="small k-hint">👉 表格可以往右滑，看 KTV 禮物分數和最終分數${ki.status === 'revealed' ? '' : '（🔑 還沒揭曉，只有關主看得到）'}</p>` : ''}
    <div class="table-wrap"><table class="tbl total ${ext ? 'ext' : ''}">
      <thead><tr><th class="stk">名次</th><th class="stk stk2">名字</th>${heads}<th class="num">白天<small>總分</small></th>${ext ? `<th class="num k-first">🎁<small>禮物</small></th><th class="num">🏅<small>加分</small></th>${hasPen ? '<th class="num">➖<small>扣分</small></th>' : ''}<th class="num">🎯<small>最終</small></th>` : ''}</tr></thead>
      <tbody>${body || `<tr><td colspan="${GAMES.length + 3}" class="muted">還沒有參加者</td></tr>`}</tbody>
    </table></div>
    <ul class="legend">
      ${ext ? `<li>🎯 最終 = 🎁 禮物評分平均（滿分 15）＋ 🏅 白天前三加分（+${L.DAY_BONUS.join(' / +')}）${hasPen ? '− ➖ 扣分' : ''}；一般參加者裡最終最低的當 💀 總召、倒數第二當 🫡 副召</li>` : ''}
      ${PRIVILEGE_RULES.map(([ic, who, what]) => `<li>${ic} ${who}：${what}</li>`).join('')}
      <li>※ 特權只在參加交換禮物的人之間排名</li>
      <li>⚖️ 同分依序比：單關第 1 名次數（冠）→ 單關第 2 名次數（亞）→ 關主決定（主），例如猜拳或加賽</li>
      ${Object.values(priv).some((p) => p.pending) ? '<li class="warn-li">❓ 標「?」的人同分卡在名額邊界，還要由關主決定誰拿到</li>' : ''}
    </ul>
  </section>
  ${isAdmin() && anyOpen ? tiePanel() : ''}`;
}

// ── 15:00 抽卡 ───────────────────────────────────
const nameOf = (pid) => esc(S.players?.[pid]?.name || '（已刪除）');
const PRIV_SHORT = { crown: '👑', shield: '🛡️', devil: '😈' };
let lastDrawSeen = null; // 剛抽完的人，做翻牌動畫

function cardLine(c) {
  return c ? `<b>${esc(c.text)}</b>${c.note ? `<small>${esc(c.note)}</small>` : ''}` : '<b class="muted">（卡池用完了，請找關主）</b>';
}
function missionCard(d, kind, { anim = false } = {}) {
  const limits = d.limits || [];
  return `<div class="mission ${anim ? 'flip' : ''}">
    <div class="m-row"><span class="m-k">🏪 通路</span><span class="m-v">${cardLine(d.channel)}</span></div>
    <div class="m-row m-topic"><span class="m-k">🎯 題目</span><span class="m-v"><b>${esc(d.adj?.text || '？')}${esc(d.cat?.text || '？')}</b><small>形容詞「${esc(d.adj?.text || '')}」＋品類「${esc(d.cat?.text || '')}」</small></span></div>
    <div class="m-row"><span class="m-k">⛓️ 限制</span><span class="m-v">${limits.length ? limits.map((c) => `<span class="m-limit">${cardLine(c)}</span>`).join('') : `<b>${kind === 'crown' || kind === 'shield' ? '免抽 🛡️' : '沒有'}</b>`}</span></div>
    ${(d.notes || []).length ? `<ul class="m-notes">${d.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
  </div>`;
}

function drawPanel() {
  const di = L.drawInfo(S);
  const me = getMe();
  const admin = isAdmin();
  if (di.status === 'closed') {
    return admin ? adminDrawPanel(di) : `<section class="card draw-wait"><h2 class="sec-title">🎴 抽任務卡</h2><p class="muted">15:00 由關主開放，依總排名順序，輪到你時在自己的手機上按「抽卡」。</p></section>`;
  }
  const crownId = di.order.find((id) => di.privs[id] === 'crown');
  const myIdx = di.order.indexOf(me);
  let mine = '';
  if (me && myIdx >= 0) {
    const d = di.draws[me];
    const kind = di.privs[me];
    if (d) {
      const anim = lastDrawSeen === me;
      lastDrawSeen = null;
      mine = `<section class="card my-mission">
        <h2 class="sec-title">🎁 我的任務 ${kind ? PRIV_SHORT[kind] : ''}</h2>
        ${missionCard(d, kind, { anim })}
        <p class="muted small">🤫 只有你和關主看得到。買的時候別被其他人看到！</p>
        ${di.status === 'done' ? `<button class="btn small ${L.hasGift(S, me) ? '' : 'primary'}" data-act="tab" data-id="ktv">${L.hasGift(S, me) ? `🎁 我的禮物 #${esc(S.gifts[me].no)}` : '🎁 買好了？登記禮物'}</button>` : ''}
      </section>`;
    } else if (L.canDraw(S, me)) {
      const tip = { crown: '你是第 1 名：免抽限制卡，大家抽完後還可以使用特權', shield: '你是前 3 名：免抽限制卡', devil: '你是倒數 3 名：要抽兩張限制卡' }[kind] || '你會抽到通路、題目（形容詞＋品類）、一張限制卡';
      mine = `<section class="card my-turn">
        <h2 class="sec-title">🎴 輪到你了！</h2>
        <p>${tip}</p>
        <button class="btn primary big" data-act="draw-me">抽我的任務卡</button>
        ${di.turnDeadline ? `<p class="turn-timer">⏱️ 剩 <b class="mono" data-deadline="${di.turnDeadline}">${L.mmss(di.turnDeadline - Date.now())}</b>，時間到系統會自動幫你抽</p>` : ''}
      </section>`;
    } else {
      const ahead = di.order.slice(0, myIdx).filter((id) => !di.draws[id]).length;
      mine = `<section class="card"><h2 class="sec-title">🎴 等待抽卡</h2><p>你排第 <b>${myIdx + 1}</b> 位，前面還有 <b>${ahead}</b> 人。現在輪到 <b>${nameOf(di.next)}</b>${di.turnDeadline ? `（剩 <b class="mono" data-deadline="${di.turnDeadline}">${L.mmss(di.turnDeadline - Date.now())}</b>）` : ''}。</p><p class="muted small">每人 2 分鐘，沒抽系統會自動代抽，最多等你約 ${ahead * 2} 分鐘。</p></section>`;
    }
  } else if (!admin) {
    mine = `<section class="card"><p class="muted">${me && S.players[me] && !L.inExchange(S.players[me]) ? '你沒有參加交換禮物，不用抽卡，一起看熱鬧吧！' : '你不在這次的抽卡名單上，有問題請找關主。'}</p></section>`;
  }
  const crownBox = crownOpen(di) && crownId && (me === crownId || admin) ? crownPanel(di, crownId) : '';
  const crownWait = crownOpen(di) && crownId && me !== crownId && !admin && !di.crownDone
    ? `<p class="notice">👑 大家都抽完了，等 ${nameOf(crownId)} 使用第 1 名特權…${di.deadline ? `（剩 <b class="mono" data-deadline="${di.deadline}">${L.mmss(di.deadline - Date.now())}</b>）` : ''}</p>` : '';
  const ended = di.status === 'done'
    ? `<p class="notice">🏁 抽卡結束${{ crown: '（第 1 名特權已使用完畢）', timeout: '（第 1 名 5 分鐘內沒有用完特權，自動結束）' }[di.endReason] || ''}。看看自己的任務，15:30 出發買禮物！</p>` : '';
  const orderList = `<section class="card">
    <div class="sec-head"><h2 class="sec-title">抽卡順序</h2><span class="muted small">${di.done} / ${di.order.length} 已抽${di.status === 'done' ? ' · 抽卡結束' : ''}</span></div>
    <ol class="draw-order">${di.order.map((id) => `<li class="${di.draws[id] ? 'done' : id === di.next ? 'now' : ''} ${id === me ? 'me' : ''}">
      <span>${nameOf(id)}${id === me ? ' <span class="you">你</span>' : ''} ${di.privs[id] ? PRIV_SHORT[di.privs[id]] : ''}</span>
      <span class="small">${di.draws[id] && admin ? `<button class="link-btn" data-act="draw-redo" data-pid="${esc(id)}">🔁 重抽</button> ` : ''}${di.draws[id] ? (di.draws[id].auto ? '⏱️ 代抽' : '✓ 已抽') : id === di.next ? (di.status === 'open' ? (di.turnDeadline ? `<span class="mono" data-deadline="${di.turnDeadline}">${L.mmss(di.turnDeadline - Date.now())}</span>` : '抽卡中') : '') : ''}</span>
    </li>`).join('')}</ol>
  </section>`;
  return `${admin ? adminDrawPanel(di) : ''}${ended}${wakeBadge()}${mine}${crownWait}${crownBox}${orderList}`;
}

function crownPanel(di, cid) {
  const c = di.crown;
  const others = di.order.filter((id) => id !== cid);
  const targets = di.order.filter((id) => id !== cid);
  const free = L.freeLimits(S);
  const used = (k) => {
    const u = c[k];
    if (!u) return '';
    if (u.skipped) return '<p class="muted small">✓ 不使用</p>';
    return `<p class="small">✓ ${esc(u.text)}</p>`;
  };
  return `<section class="card crown-card">
    <h2 class="sec-title">👑 第 1 名特權${isAdmin() && getMe() !== cid ? `（${nameOf(cid)}）` : ''}</h2>
    ${di.deadline ? `<p class="crown-timer">⏱️ 剩 <b class="mono" data-deadline="${di.deadline}">${L.mmss(di.deadline - Date.now())}</b>，時間到或兩項都選完就自動結束抽卡</p>` : ''}
    <h3 class="sub">① 重抽一張（二選一）</h3>
    ${c.redraw ? used('redraw') : `<form class="stack" data-form="crown-redraw">
      <div class="row2">
        <label>對象<select name="target"><option value="${esc(cid)}">自己：換掉自己的一張</option>${others.map((id) => `<option value="${esc(id)}">指定 ${nameOf(id)} 重抽</option>`).join('')}</select></label>
        <label>哪一張<select name="slot"><option value="channel">🏪 通路卡</option><option value="adj">🎯 形容詞</option><option value="cat">🎁 品類</option><option value="limit:0">⛓️ 限制卡</option><option value="limit:1">⛓️ 第二張限制卡</option></select></label>
      </div>
      <p class="muted small">看不到別人抽到什麼，憑直覺選！</p>
      <div class="btn-row"><button class="btn primary">重抽</button><button type="button" class="btn ghost" data-act="crown-skip" data-k="redraw">不使用</button></div>
    </form>`}
    <h3 class="sub">② 隨機送一張限制卡給某位玩家</h3>
    ${c.gift ? used('gift') : targets.length ? `<form class="stack" data-form="crown-gift">
      <div class="row2">
        <label>送給<select name="target">${targets.map((id) => `<option value="${esc(id)}">${nameOf(id)}</option>`).join('')}</select></label>
      </div>
      <p class="muted small">選好要送誰，限制卡會從牌堆<b>隨機</b>抽一張送出（自動避開和對方手上衝突的卡）。任何人都可以送，前 3 名也可以。</p>
      <div class="btn-row"><button class="btn primary"${free.length ? '' : ' disabled'}>🎲 隨機送出</button><button type="button" class="btn ghost" data-act="crown-skip" data-k="gift">不使用</button></div>
    </form>` : '<p class="muted small">沒有可以送的對象。</p>'}
  </section>`;
}

function adminDrawPanel(di) {
  const head = `<h2 class="sec-title">🔑 抽卡控制</h2>`;
  if (di.status === 'closed') {
    const pend = Object.values(L.privileges(S)).filter((p) => p.pending).length;
    return `<section class="card admin-card">${head}
      <p class="muted small">按下後會依<b>目前的總排名</b>凍結抽卡順序和特權（之後改成績不影響），然後第 1 位就可以在自己的手機上抽卡。每人 2 分鐘，沒抽自動代抽；大家抽完後第 1 名有 5 分鐘用特權。</p>
      ${pend ? `<p class="warn small">⚠️ 還有 ${pend} 人同分卡在特權名額邊界，要先到「總排名 → 同分處理」決定。</p>` : ''}
      <button class="btn primary" data-act="draw-open">🎴 開始抽卡</button>
    </section>`;
  }
  const rows = di.order.map((id, i) => {
    const d = di.draws[id];
    return `<tr class="${id === di.next ? 'now' : ''}">
      <td class="rk">${i + 1}</td>
      <td class="nm">${nameOf(id)} ${di.privs[id] ? PRIV_SHORT[di.privs[id]] : ''}</td>
      <td>${d ? `<div class="sum-cell"><span>🏪 ${esc(d.channel?.text || '—')}</span><span>🎯 <b>${esc(d.adj?.text || '')}${esc(d.cat?.text || '')}</b></span>${(d.limits || []).map((c) => `<span>⛓️ ${esc(c.text)}</span>`).join('')}${(d.notes || []).map((n) => `<span class="muted">${esc(n)}</span>`).join('')}</div>` : id === di.next && di.status === 'open' ? `<button class="btn small" data-act="draw-for" data-pid="${esc(id)}">幫他代抽</button>` : '<span class="muted">等待中</span>'}</td>
    </tr>`;
  }).join('');
  return `<section class="card admin-card">${head}
    <p class="small">${di.status === 'open' ? `進行中：${di.done} / ${di.order.length} 已抽${di.next ? `，輪到 <b>${nameOf(di.next)}</b>${di.turnDeadline ? `，剩 <b class="mono" data-deadline="${di.turnDeadline}">${L.mmss(di.turnDeadline - Date.now())}</b> 自動代抽` : ''}（也可以手動代抽）` : `，全部抽完，等第 1 名用特權${di.deadline ? `（剩 <b class="mono" data-deadline="${di.deadline}">${L.mmss(di.deadline - Date.now())}</b>）` : ''}`}` : `✓ 抽卡已結束${{ crown: '（第 1 名特權用完）', timeout: '（第 1 名逾時，自動結束）' }[di.endReason] || ''}`}</p>
    <h3 class="sub">🎁 任務總表（只有關主看得到）</h3>
    <div class="table-wrap"><table class="tbl sum">
      <thead><tr><th>#</th><th>名字</th><th>任務</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div class="btn-row">
      ${di.status === 'open' ? '<button class="btn" data-act="draw-close">🏁 結束抽卡</button>' : '<button class="btn" data-act="draw-reopen">重新開放</button>'}
      <button class="btn danger" data-act="draw-reset">重置抽卡</button>
    </div>
  </section>`;
}

// ── 卡池 ─────────────────────────────────────────
let trial = null; // 試抽結果（只存在這個分頁，不算數）

function viewCards() {
  const admin = isAdmin();
  const decks = Object.fromEntries(DECKS.map((d) => [d.id, L.deckCards(S, d.id)]));
  const exchangers = L.players(S).filter(L.inExchange).length;
  const need = { channel: exchangers, cat: exchangers, limit: Math.max(0, exchangers - PRIVILEGE.top) + Math.min(PRIVILEGE.bottom, exchangers) + (exchangers ? PRIVILEGE.gift : 0) };
  const needText = {
    channel: `交換禮物的有 ${exchangers} 人，需要 ${exchangers} 張`,
    cat: `交換禮物的有 ${exchangers} 人，需要 ${need.cat} 張`,
    limit: `前 ${PRIVILEGE.top} 名免抽、倒數 ${PRIVILEGE.bottom} 名加抽、第 1 名送出 ${PRIVILEGE.gift} 張，需要 ${need.limit} 張`,
  };

  const deckHtml = DECKS.map((d) => {
    const cards = decks[d.id];
    const withNote = d.id === 'channel' || d.id === 'limit';
    const del = (c) => (admin ? `<button class="icon-btn" data-act="del-card" data-deck="${d.id}" data-cid="${esc(c.id)}" aria-label="刪除 ${esc(c.text)}">✕</button>` : '');
    const list = withNote
      ? `<ul class="deck-list">${cards.map((c) => `<li><span><b>${esc(c.text)}</b>${c.note ? `<small>${esc(c.note)}</small>` : ''}</span>${del(c)}</li>`).join('')}</ul>`
      : `<div class="deck-chips">${cards.map((c) => `<span class="dchip">${esc(c.text)}${del(c)}</span>`).join('')}</div>`;
    // 手機上卡池很長：每疊預設收合，點開才看
    const lack = d.unique ? need[d.id] - cards.length : 0;
    const key = `deck-${d.id}`;
    const open = openDetails.has(key);
    return `<details class="card deck deck-${d.id}" data-key="${key}" ${open ? 'open' : ''}>
      <summary class="deck-sum">
        <h2 class="sec-title"><span aria-hidden="true">${d.icon}</span> ${d.name}</h2>
        ${lack > 0 ? `<span class="deck-count warn-c">差 ${lack} 張</span>` : ''}
        <span class="deck-count">${cards.length} 張</span>
      </summary>
      <p class="deck-hint">${esc(d.hint)}</p>
      ${d.unique ? `<p class="small ${lack > 0 ? 'warn' : 'muted'}">${needText[d.id]}${lack > 0 ? `，還差 ${lack} 張！` : '，數量夠'}</p>` : ''}
      ${cards.length ? list : '<p class="muted">這疊還沒有卡片</p>'}
      ${admin ? det(`add-${d.id}`, '＋ 新增卡片', `
        <form class="stack" data-form="add-cards" data-deck="${d.id}">
          <label for="add-${d.id}-tx">${withNote ? '一行一張，說明用「｜」隔開，例如：全聯｜任一分店' : '一行一張，或用逗號、頓號分隔'}
            <textarea id="add-${d.id}-tx" name="cards" rows="3"></textarea>
          </label>
          <button class="btn primary">新增到${d.name}</button>
        </form>`) : ''}
    </details>`;
  }).join('');

  const trialHtml = trial
    ? `<div class="trial" aria-live="polite">
        <div><small>🏪 通路</small><b>${esc(trial.channel)}</b></div>
        <div class="trial-topic"><small>🎯 題目</small><b>${esc(trial.adj)}${esc(trial.cat)}</b></div>
        <div><small>⛓️ 限制</small><b>${esc(trial.limit)}</b></div>
      </div>`
    : '';

  return `
  ${drawPanel()}
  <section class="card cards-intro">
    <h2 class="sec-title">🃏 卡池</h2>
    <p>15:00 每個人抽三種卡，組成自己的購物任務：</p>
    <ol class="draw-steps">
      <li><b>🏪 通路卡</b>：只能在這種地方買</li>
      <li><b>🎯 題目卡</b>：形容詞＋品類各抽一張，例如「浪漫的」＋「廚房用品」</li>
      <li><b>⛓️ 限制卡</b>：附加條件，要拍照為證</li>
    </ol>
    <ul class="legend">
      <li>🏪 通路、🎁 品類、⛓️ 限制卡都不會重複；只有形容詞可能跟別人一樣</li>
      ${PRIVILEGE_RULES.map(([ic, who, what]) => `<li>${ic} ${who}：${what}</li>`).join('')}
      <li>👫 不參加交換禮物的朋友不用抽卡</li>
      <li>⚖️ <b>衝突重抽</b>：抽到的卡互相矛盾、怎麼做都不可能完成時（例如加抽的兩張限制卡打架），<b>後抽的那張重抽</b>，有爭議由關主判定</li>
    </ul>
    ${(() => {
      const have = new Set(L.deckCards(S, 'limit').map((c) => c.text));
      const pairs = CONFLICTS.filter(([a, b]) => have.has(a) && have.has(b));
      return pairs.length ? det('conflicts', `已知會衝突的組合（${pairs.length}）`,
        `<ul class="conflicts">${pairs.map(([a, b]) => `<li><span>${esc(a)}</span><i aria-hidden="true">✕</i><span>${esc(b)}</span></li>`).join('')}</ul>`) : '';
    })()}
    <button class="btn" data-act="try-draw">🎲 試抽看看</button>
    ${trialHtml}
    ${trial ? '<p class="muted small trial-note">只是試抽，不算數</p>' : ''}
  </section>
  ${deckHtml}
  ${admin ? `<section class="card admin-card">
    <h2 class="sec-title">🔑 卡池管理</h2>
    <p class="muted small">卡池現在是草稿，可以在每一疊下方新增、按 ✕ 刪除。</p>
    <button class="btn ghost" data-act="reset-cards">還原成草稿卡池</button>
  </section>` : ''}`;
}

function tiePanel() {
  const priv = L.privileges(S);
  const groups = L.tieGroups(S)
    .map((g) => ({ g, hot: g.some((r) => priv[r.id]?.pending) }))
    .sort((a, b) => b.hot - a.hot)
    .map(({ g, hot }) => Object.assign(g, { hot }));
  const any = Object.keys(S.tiebreak || {}).length;
  return `<section class="card admin-card">
    <h2 class="sec-title">⚖️ 同分處理</h2>
    ${groups.length ? `<p class="muted small">下面這些人總分、第 1 名次數、第 2 名次數都一樣。猜拳或加賽後，<b>依名次順序點名字</b>（先點第一個贏的人）。</p>
      ${groups.map((g) => `<div class="tie-group ${g.hot ? 'hot' : ''}"><span class="small ${g.hot ? 'warn' : 'muted'}">${g[0].total} 分${g.hot ? ' · ❓ 影響特權，要決定' : ''}</span><div class="btn-row">${g.map((r) => `<button class="btn small" data-act="tb-up" data-pid="${esc(r.id)}">${esc(r.name)}</button>`).join('')}</div></div>`).join('')}`
      : '<p class="muted small">目前沒有需要關主決定的同分。</p>'}
    ${any ? '<button class="btn ghost small" data-act="tb-clear">清除手動排序</button>' : ''}
  </section>`;
}

// ── 關主控制台 ───────────────────────────────────
function viewAdmin() {
  if (!isAdmin()) {
    return `<section class="card narrow-card">
      <h2 class="sec-title">🔑 關主登入</h2>
      <p class="muted">只有關主可以開放遊戲、看到未開放的遊戲內容、登記成績。</p>
      <form class="stack" data-form="login">
        <label>關主 PIN<input name="pin" type="password" inputmode="numeric" autocomplete="off" required></label>
        <button class="btn primary">登入</button>
      </form>
    </section>`;
  }

  const ps = L.players(S);
  const games = GAMES.map((g) => {
    const st = L.gameStatus(S, g.id);
    const info = L.gameInfo(S, g.id);
    const t = L.gameTable(S, g.id);
    return `<li class="ctl-row">
      <span class="ctl-ic" aria-hidden="true">${esc(info.icon || '🎮')}</span>
      <span class="ctl-tx"><b>${g.label}｜${esc(info.name || '未命名')}</b><span class="muted small">已登記 ${t.done}/${t.total}</span></span>
      ${badge(st)}
      <button class="btn small" data-act="tab" data-id="${g.id}">管理</button>
    </li>`;
  }).join('');

  return `
  ${store.kind === 'local' ? `<div class="notice">🧪 草稿模式：資料只存在這個瀏覽器。多開幾個分頁（一個當關主、其他當玩家）就能模擬即時同步。</div>` : ''}
  <section class="card">
    <h2 class="sec-title">小遊戲</h2>
    <ul class="ctl-list">${games}</ul>
  </section>
  <section class="card">
    <div class="sec-head">
      <h2 class="sec-title">參加者</h2>
      <span class="muted small">${ps.length} 人（自行加入 ${ps.filter((p) => p.self).length}）</span>
    </div>
    <div class="role-stats">
      <span><b>${ps.filter(L.isHostCandidate).length}</b> 總召候選</span>
      <span><b>${ps.filter(L.inExchange).length}</b> 交換禮物＋上場</span>
      <span><b>${ps.filter((p) => L.role(p) !== 'member').length}</b> 攜伴/朋友</span>
    </div>
    <label class="check switch-row" for="join-open">
      <input id="join-open" type="checkbox" data-change="join-open" ${joinOpen() ? 'checked' : ''}>
      <span><b>開放報名</b><span class="muted small">${joinOpen() ? '玩家可以自己輸入名字加入' : '已截止，只有關主能新增；已在名單上的人仍可找回身分'}</span></span>
    </label>
    <ul class="people">${ps.map((p) => `
      <li>
        <span class="pp-name">${esc(p.name)}<small class="muted">${p.self ? '自行加入' : '關主新增'} · <span class="mono">${esc(hhmm(p.createdAt))}</span>${typeof p.code === 'string' ? ` · 🔑<button class="link-btn mono" data-act="reset-code" data-pid="${esc(p.id)}" title="換新接回碼">${esc(p.code)}</button>` : ' · <span>還沒認領</span>'}</small></span>
        <select class="pp-role ${L.role(p)}" data-change="player-role" data-pid="${esc(p.id)}" aria-label="${esc(p.name)} 的身分">
          ${Object.keys(L.ROLES).map((k) => `<option value="${k}" ${k === L.role(p) ? 'selected' : ''}>${ROLE_SHORT[k]}</option>`).join('')}
        </select>
        <button class="icon-btn" data-act="rename-player" data-pid="${esc(p.id)}" aria-label="幫 ${esc(p.name)} 改名字">✏️</button>
        <button class="icon-btn" data-act="del-player" data-pid="${esc(p.id)}" aria-label="刪除 ${esc(p.name)}">✕</button>
      </li>`).join('') || '<li class="muted">還沒有人加入</li>'}</ul>
    ${det('add-players', '＋ 關主幫忙新增', `
      <form class="stack" data-form="add-players">
        <label for="add-names">名字<textarea id="add-names" name="names" rows="2" placeholder="一行一個名字，或用逗號分隔"></textarea></label>
        ${roleRadios('add', 'member', '身分（這次新增的人都套用）')}
        <button class="btn primary">新增</button>
      </form>`)}
  </section>
  ${testMode() ? `  <section class="card">
    <h2 class="sec-title">測試工具</h2>
    <div class="btn-row">
      <button class="btn" data-act="random-results">隨機填入所有成績</button>
      <button class="btn" data-act="clear-all-results">清除所有成績</button>
      <button class="btn" data-act="clear-players">清空參加者</button>
      <button class="btn danger" data-act="reset-all">全部重置</button>
    </div>
    <div class="sim">
      <p class="small"><b>⏩ 快速跳到 KTV</b><br><span class="muted">自動完成三關成績和抽卡，停在你選的階段，並把這個分頁的時間調到 18:30。<b>除了「小美」，其他人的禮物登記和評分都會自動完成（隨機給星，所以你建立的其他使用者也會被自動評好）</b>。<br>👉 這個分頁當關主控制；<b>再開一個分頁</b>打開同一個網址，加入成「小美」來試玩。</span></p>
      <div class="btn-row">
        <button class="btn" data-act="sim-ktv" data-mode="register">⏩ 跳到登記禮物（小美還沒登記）</button>
        <button class="btn" data-act="sim-ktv" data-mode="pick">⏩ 跳到挑禮物（從第 1 位開始）</button>
        <button class="btn" data-act="sim-ktv" data-mode="filled">⏩ 跳到最後（都挑完了，小美還沒評）</button>
      </div>
    </div>
    <form class="stack sim" data-form="sim-time">
      <label for="sim-now">模擬現在時間（只影響這個分頁的行程顯示）
        <input id="sim-now" name="now" type="datetime-local" value="${esc(simTime)}">
      </label>
      <div class="btn-row">
        <button class="btn">套用</button>
        ${simTime ? '<button type="button" class="btn ghost" data-act="sim-clear">恢復真實時間</button>' : ''}
      </div>
      ${S.meta?.simNow ? `<p class="small warn-tx">⏰ 所有分頁目前都用模擬時間 ${esc(S.meta.simNow.replace('T', ' '))}（測試工具設定的）</p>` : ''}
      <div>
      </div>
    </form>
  </section>` : ''}
  <section class="card danger-zone">
    <h2 class="sec-title">🔄 重置活動進度</h2>
    <p class="muted small">三個關卡改回未開放、清空所有參加者、分組、成績、同分排序和抽卡結果，報名重新開放。<br><b>卡池、遊戲內容、喊法清單、關主 PIN 都會保留。</b></p>
    <button class="btn danger" data-act="reset-progress">重置活動進度</button>
  </section>
  <section class="card">
    <h2 class="sec-title">設定</h2>
    <form class="row" data-form="change-pin">
      <input name="pin" type="password" inputmode="numeric" minlength="4" placeholder="新的 PIN（至少 4 碼）" required autocomplete="new-password">
      <button class="btn">更改 PIN</button>
    </form>
    <button class="btn ghost" data-act="logout">登出關主</button>
  </section>`;
}

// ── 加入遊戲／我的資料 ─────────────────────────────
const ROLE_SHORT = { member: '一般參加者', 'partner-ex': '攜伴・交換禮物', partner: '攜伴・不交換' };
function roleRadios(prefix, current, legend = '你的身分') {
  return `<fieldset class="roles">
    <legend>${legend}</legend>
    <p class="muted small roles-hint">有交換禮物的人都要玩小遊戲、照常計分排名；不交換禮物的朋友在旁邊看就好。</p>
    ${Object.entries(L.ROLES).map(([k, r]) => `
      <label class="radio" for="${prefix}-role-${k}">
        <input id="${prefix}-role-${k}" type="radio" name="role" value="${k}" ${k === current ? 'checked' : ''}>
        <span><b>${r.label}</b>${r.note ? `<small>${r.note}</small>` : ''}</span>
      </label>`).join('')}
  </fieldset>`;
}

function joinForm() {
  return `
    ${joinOpen() ? '' : '<p class="notice">報名已截止。已經在名單上的話，輸入你的名字就能找回身分；還沒報名請找關主。</p>'}
    <form class="stack" data-form="join">
      <label for="join-name">你的名字<input id="join-name" name="name" maxlength="12" required autocomplete="nickname" enterkeyhint="go" placeholder="大家認得的名字或綽號"></label>
      ${roleRadios('join', 'member')}
      <button class="btn primary big">${joinOpen() ? '加入遊戲' : '找回身分'}</button>
    </form>`;
}

function viewJoin() {
  return `<section class="card join">
    <div class="join-ic" aria-hidden="true">🎄</div>
    <h1>歡迎來到聖誕趴！</h1>
    <p class="muted">輸入名字加入遊戲，就會出現在每一關的計分表和總排名上。</p>
    ${joinForm()}
  </section>
  <p class="foot"><a class="foot-link" href="#admin">🔑 我是關主</a></p>`;
}

function viewMe() {
  const id = getMe();
  if (isAdmin()) {
    return `<section class="card narrow-card">
      <h2 class="sec-title">🔑 你現在是關主</h2>
      <p>關主負責控制流程，不會同時是玩家，所以不能加入遊戲、評分或挑禮物。</p>
      <p class="muted small">想用玩家身分試玩：用另一個分頁或另一支手機打開這個網址，或先登出關主。</p>
      <button class="btn" data-act="logout">登出關主</button>
    </section>`;
  }
  if (!id) {
    return `<section class="card join">
      <h1>加入遊戲</h1>
      <p class="muted">輸入名字，就會出現在計分表和總排名上。</p>
      ${joinForm()}
    </section>`;
  }
  const p = S.players[id];
  return `<section class="card narrow-card">
    <h2 class="sec-title">👤 我的資料</h2>
    <form class="stack" data-form="rename">
      <label for="me-name">名字<input id="me-name" name="name" maxlength="12" required autocomplete="off" enterkeyhint="done" value="${esc(p.name)}"></label>
      ${roleRadios('me', L.role(p))}
      <button class="btn primary">儲存</button>
    </form>
  </section>
  ${myCode() ? `<section class="card narrow-card code-card">
    <p>🔑 你的接回碼 <b class="mono code-big">${esc(myCode())}</b></p>
    <p class="muted small">換手機、清掉瀏覽器資料、或在別的 App 裡打開網頁時，輸入名字＋這組碼就能接回身分。不要給別人看；忘記了可以找關主。</p>
  </section>` : ''}
  <section class="card narrow-card">
    <p class="muted small">不是 ${esc(p.name)}？換成別人的身分（不會刪掉 ${esc(p.name)} 的資料）。</p>
    <button class="btn ghost" data-act="leave">切換身分</button>
  </section>
  <p class="foot"><a class="foot-link" href="#admin">🔑 關主登入</a></p>`;
}

// ── KTV 評分與總召揭曉 ─────────────────────────
// ⚠️ 草稿模式所有評分都在同一份資料裡；正式版 Apps Script 只回傳「自己的評分」和揭曉後的平均
const ktvEditing = new Set(); // 已評完、正在「修改」的禮物
const SHORT = { t: '扣題', c: '創意', f: '笑果' };
function missionMini(pid) {
  const d = S.draws?.[pid];
  if (!d) return '<p class="muted small">（沒有任務卡紀錄）</p>';
  return `<div class="g-mission">
    <span>🏪 ${esc(d.channel?.text || '—')}</span>
    <span>🎯 <b>${esc((d.adj?.text || '') + (d.cat?.text || ''))}</b></span>
    ${(d.limits || []).map((c) => `<span>⛓️ ${esc(c.text)}</span>`).join('')}
  </div>`;
}
function starRow(gid, item, val) {
  const stars = Array.from({ length: L.RATE_MAX }, (_, i) => i + 1).map((v) => `<button type="button" class="star ${v <= val ? 'on' : ''}" data-act="rate" data-gid="${gid}" data-k="${item.k}" data-v="${v}" aria-label="${item.label} ${v} 顆星" aria-pressed="${v === val}">★</button>`).join('');
  return `<div class="rate-row"><span class="rate-lb">${item.label}<small>${item.hint}</small></span><span class="stars">${stars}</span></div>`;
}
function giftCard(gid, ki, me, admin) {
  const mine = gid === me;
  const r = (me && S.ratings?.[me]?.[gid]) || {};
  const done = L.rateComplete(r);
  const focus = ki.focus === gid;
  const editing = ktvEditing.has(gid);
  let body = '';
  if (!me || !L.isVoter(S, me)) body = '';
  else if (mine) body = '<p class="muted small">這是你的禮物，不能評自己 🙈</p>';
  else if (done && !focus && !editing) body = `<div class="rate-done"><span>${L.RATE_ITEMS.map((i) => `${SHORT[i.k]} <b>${r[i.k]}</b>★`).join(' · ')}</span><button class="btn small ghost" data-act="rate-edit" data-gid="${gid}">修改</button></div>`;
  else body = L.RATE_ITEMS.map((i) => starRow(gid, i, Number(r[i.k]) || 0)).join('') + (editing ? `<button class="btn small" data-act="rate-done" data-gid="${gid}">✓ 改好了</button>` : '');
  return `<section class="card gift ${focus ? 'focus' : ''} ${done && !mine ? 'rated' : ''}">
    <div class="gift-head"><h3>${giftLabel(gid) || `🎁 ${nameOf(gid)} 的禮物`}</h3>${focus ? `<span class="gtag live">${S.ktv?.status === 'pick' ? '📦 剛拆開' : '📣 展示中'}</span>` : ''}${done && !mine ? '<span class="gtag ok">✓ 已評</span>' : ''}</div>
    ${S.gifts?.[gid]?.name ? `<p class="g-who small">🛍️ <b>${nameOf(gid)}</b> 買的${ki.receiver?.[gid] ? ` → 🎉 送給 <b>${nameOf(ki.receiver[gid])}</b>` : ''}</p>${S.gifts[gid].desc ? `<p class="g-desc small">「${esc(S.gifts[gid].desc)}」</p>` : ''}` : ''}
    ${missionMini(gid)}
    ${body}
    ${isAdmin() || S.ktv?.status === 'revealed' ? ratingsDet(gid) : ''}
    ${admin ? `<button class="btn small ${focus ? 'on' : ''} g-focus" data-act="ktv-focus" data-pid="${gid}">${focus ? '📣 展示中' : '📣 展示這份'}</button>` : ''}
  </section>`;
}
// 某份禮物的評分明細：揭曉前只有關主看得到，揭曉後公開（含誰評的）
function ratingsDet(gid) {
  const voters = L.ktvInfo(S).voters.filter((v) => v !== gid);
  const revealed = S.ktv?.status === 'revealed';
  const rs = voters.filter((v) => L.rateComplete(S.ratings?.[v]?.[gid])).map((v) => ({ v, ...S.ratings[v][gid] }))
    .map((r) => ({ ...r, sum: L.RATE_ITEMS.reduce((a, i) => a + Number(r[i.k]), 0) }))
    .sort((a, b) => b.sum - a.sum);
  const miss = L.giftUnrated(S, gid);
  const avg = (k) => rs.reduce((a, r) => a + Number(r[k]), 0) / rs.length;
  const total = rs.length ? rs.reduce((a, r) => a + r.sum, 0) / rs.length : null;
  const avgBox = rs.length ? `<div class="rd-avg">${L.RATE_ITEMS.map((i) => `<div class="rd-item"><span>${i.label}</span><span class="bar"><i style="width:${(avg(i.k) / L.RATE_MAX) * 100}%"></i></span><b class="mono">${fmtNum(avg(i.k))}</b></div>`).join('')}
      <div class="rd-item rd-sum"><span>三項加總</span><span></span><b class="mono">${fmtNum(total)}<small> / ${L.RATE_MAX * L.RATE_ITEMS.length}</small></b></div></div>` : '<p class="muted small">還沒有人評分。</p>';
  // 還沒評的人也列出來（排在最上面，比較容易注意到）
  const missRows = miss.map((v) => {
    const partial = Object.keys(S.ratings?.[v]?.[gid] || {}).length > 0;
    return `<tr class="rd-miss"><td class="nm">${nameOf(v)}</td><td class="num" colspan="${L.RATE_ITEMS.length + 1}"><span class="tag warn">${revealed ? '沒評' : partial ? '⏳ 評到一半' : '⏳ 還沒評'}</span></td></tr>`;
  }).join('');
  const rows = rs.map((r) => `<tr><td class="nm">${nameOf(r.v)}</td>${L.RATE_ITEMS.map((i) => `<td class="num">${r[i.k]}★</td>`).join('')}<td class="num pts">${r.sum}</td></tr>`).join('');
  const body = `${avgBox}
    <table class="tbl rd-tbl"><thead><tr><th>誰評的</th>${L.RATE_ITEMS.map((i) => `<th class="num">${SHORT[i.k]}</th>`).join('')}<th class="num">合計</th></tr></thead>
      <tbody>${revealed ? rows + missRows : missRows + rows}</tbody></table>
    <p class="muted small">${revealed ? '🎉 已揭曉，大家都看得到每個人的評分。' : '🔑 揭曉前只有關主看得到；揭曉後大家都看得到。'}</p>`;
  return det(`rd-${gid}`, `📊 大家的評分（${rs.length} / ${voters.length} 人${total === null ? '' : ` · 平均 ${fmtNum(total)}`}${miss.length && !revealed ? ` · <span class="warn-tx">${miss.length} 人還沒評</span>` : ''}）`, body);
}
function ktvRules() {
  return `<ul class="legend ktv-rules">
    <li>🎁 買好禮物先登記「品名＋一句介紹」，在禮物外面寫上編號</li>
    <li>🏆 依白天總排名輪流挑，第 1 名先挑；清單看不到是誰買的，也不能挑自己的</li>
    <li>📦 挑完當場拆開，公開是誰買的和他的任務卡，大家評完這份再換下一位挑</li>
    <li>⭐ 每份禮物評三項，各 1～5 顆星：${L.RATE_ITEMS.map((i) => `<b>${i.label}</b>（${i.hint}）`).join('、')}，滿分 15</li>
    <li>🤫 揭曉前保密：只有關主看得到誰給了幾顆星；揭曉後公開每份禮物的評分（含誰評的）</li>
    <li>🚫 不能評自己的禮物；只有交換禮物的人能評分，沒交換禮物的朋友在旁邊看就好</li>
    <li>🏅 白天總排名前三有加分：第 1 名 <b>+${L.DAY_BONUS[0]}</b>、第 2 名 <b>+${L.DAY_BONUS[1]}</b>、第 3 名 <b>+${L.DAY_BONUS[2]}</b>，加在禮物的平均分數上</li>
    <li>➖ 低於預算、超支、遲到等扣分由關主登記，直接從該禮物的分數扣掉</li>
    <li>💀 平均最低的「一般參加者」成為 <b>2027 聖誕趴總召</b>，倒數第二成為 <b>副召</b>（攜伴的朋友不列入）</li>
    <li>⚖️ 同分時，白天遊戲總排名比較後面的人排在後面；再同分由關主決定</li>
  </ul>`;
}
// 禮物標題：#7 會發光的鍋鏟
const giftLabel = (owner) => {
  const g = S.gifts?.[owner];
  return g?.name ? `<span class="gno">#${esc(g.no ?? '?')}</span> ${esc(g.name)}` : '';
};
let giftEditing = false;
// 抽卡結束（拿到任務、出發買禮物）之後才能登記禮物
const giftRegOpen = () => L.drawInfo(S).status === 'done';
function myGiftCard(me, locked) {
  if (!me || !S.players?.[me] || !L.inExchange(S.players[me])) return '';
  const g = S.gifts?.[me];
  const has = L.hasGift(S, me);
  if (!has && !giftRegOpen()) {
    return `<section class="card my-gift locked">
      <h2 class="sec-title">🎁 登記我的禮物 🔒</h2>
      <p class="small muted">還沒開放。小遊戲玩完、抽完任務卡、買好禮物之後，再回來這裡登記「品名＋一句介紹」。</p>
    </section>`;
  }
  if (has && (!giftEditing || locked)) {
    return `<section class="card my-gift">
      <div class="sec-head"><h2 class="sec-title">🎁 我的禮物</h2><span class="gno big">#${esc(g.no)}</span></div>
      <p class="mg-name">${esc(g.name)}</p>
      ${g.desc ? `<p class="mg-desc">${esc(g.desc)}</p>` : ''}
      <p class="notice small">✏️ 請在禮物外面寫上 <b>#${esc(g.no)}</b>，挑禮物時大家看編號找禮物。</p>
      ${locked ? '<p class="muted small">已經開始挑禮物，不能再修改。</p>' : '<button class="btn small" data-act="gift-edit">修改</button>'}
    </section>`;
  }
  return `<section class="card my-gift">
    <h2 class="sec-title">🎁 登記我的禮物</h2>
    <p class="small muted">買好了就登記！挑禮物時，大家會依白天排名看「品名＋介紹」挑一份——<b>看不到是誰買的</b>，所以介紹要寫得吸引人 😎</p>
    <form class="stack" data-form="gift-reg">
      <label for="gift-name">品名<input id="gift-name" name="name" maxlength="${L.GIFT_NAME_MAX}" required autocomplete="off" enterkeyhint="next" placeholder="例如：會發光的鍋鏟" value="${esc(g?.name || '')}"></label>
      <label for="gift-desc">一句話介紹<textarea id="gift-desc" name="desc" rows="2" maxlength="${L.GIFT_DESC_MAX}" placeholder="例如：煮宵夜不怕停電，還能當派對燈">${esc(g?.desc || '')}</textarea></label>
      <div class="btn-row"><button class="btn primary">${has ? '儲存' : '登記禮物'}</button>${has ? '<button type="button" class="btn ghost" data-act="gift-edit-cancel">取消</button>' : ''}</div>
    </form>
  </section>`;
}
/** 禮物清單（挑禮物用）：只顯示編號、品名、介紹，不顯示誰買的 */
function giftList(me, pi, picking, onlyLeft = false) {
  const owners = (onlyLeft || picking ? pi.order.filter((o) => !onlyLeft || !pi.receiver[o]) : Object.keys(S.gifts || {}).filter((id) => S.players?.[id] && L.hasGift(S, id)))
    // 手機上少滑：還沒被挑走的排前面，被挑走的排最後；同一區照編號
    .sort((a, b) => (pi.receiver[a] ? 1 : 0) - (pi.receiver[b] ? 1 : 0) || (S.gifts[a].no || 0) - (S.gifts[b].no || 0));
  if (!owners.length) return '<p class="muted">還沒有人登記禮物</p>';
  const myTurn = picking && me && pi.next === me;
  const forOther = picking && isAdmin() && pi.next; // 關主：幫輪到的人選（他說要哪份）
  return `<ul class="pgifts">${owners.map((o) => {
    const g = S.gifts[o];
    const taker = pi.receiver[o];
    const mine = o === me;
    const chk = (myTurn || forOther) && !taker && !mine ? L.canPick(S, myTurn ? me : pi.next, o) : null;
    let foot = '';
    if (taker) foot = `<span class="pg-taken">✓ ${nameOf(taker)} 挑走了</span>`;
    else if (mine) foot = '<span class="muted small">你的禮物</span>';
    else if (chk?.ok) foot = myTurn ? `<button class="btn primary small" data-act="pick" data-g="${esc(o)}">選這份</button>` : `<button class="btn small" data-act="pick-for" data-g="${esc(o)}">幫 ${nameOf(pi.next)} 選這份</button>`;
    else if (chk?.reserve) foot = `<span class="muted small">🔒 ${chk.why}</span>`;
    return `<li class="${taker ? 'taken' : ''} ${mine ? 'mine' : ''} ${chk?.ok ? 'can' : ''}">
      <div class="pg-head"><span class="gno">#${esc(g.no)}</span><b>${esc(g.name)}</b></div>
      ${g.desc ? `<p>${esc(g.desc)}</p>` : ''}
      ${foot}
    </li>`;
  }).join('')}</ul>`;
}
// 輪流：輪到的人挑 → 當場拆開、公開是誰買的 → 大家評這份 → 關主叫下一位
const pickPhase = (ki) => (S.ktv?.phase === 'rate' && ki.focus ? 'rate' : 'choose');
function pickPanel(me, admin) {
  const pi = L.pickInfo(S);
  const ki = L.ktvInfo(S);
  const phase = pickPhase(ki);
  const cur = phase === 'rate' ? ki.focus : null;
  const idx = me ? pi.order.indexOf(me) : -1;
  let head = '';
  if (phase === 'rate') {
    const picker = ki.receiver[cur];
    const cnt = L.giftRateCount(S, cur);
    head = `<section class="card round-head"><p class="rh-k">第 ${pi.done} 份 · ${nameOf(picker)} 挑了</p>
      <p class="small muted">拆開來看看！大家評分後，關主會叫下一位挑。（已評 ${cnt.done}/${cnt.total} 人）</p></section>
      ${giftCard(cur, ki, me, false)}`;
  } else if (me && pi.next === me) {
    head = `<section class="card my-turn"><h2 class="sec-title">🎁 輪到你挑禮物了！</h2><p>看品名和介紹，挑一份你最想要的。選了就不能換喔！</p></section>`;
  } else if (idx >= 0 && !pi.picks[me]) {
    const ahead = pi.order.slice(0, idx).filter((id) => !pi.picks[id]).length;
    head = `<section class="card"><h2 class="sec-title">🎁 輪到 ${nameOf(pi.next)} 挑</h2><p>你排第 <b>${idx + 1}</b> 位，前面還有 <b>${ahead}</b> 人。先看看清單，想好要哪幾份 👀</p></section>`;
  } else {
    head = `<section class="card"><h2 class="sec-title">🎁 輪到 ${nameOf(pi.next)} 挑</h2><p class="muted small">第 ${pi.done + 1} / ${pi.order.length} 份</p></section>`;
  }
  // 已經拆開的禮物（最新的在上面），揭曉前都可以補評、修改
  const opened = pi.order.map((p) => pi.picks[p]?.g).filter((g) => g && g !== cur).reverse();
  const openedHtml = opened.length ? `<h2 class="sec-title list-title">📦 已經拆開的禮物（${opened.length}）</h2>${opened.map((g) => giftCard(g, ki, me, false)).join('')}` : '';
  const left = pi.order.filter((o) => !pi.receiver[o]);
  const leftHtml = left.length ? `<section class="card"><h2 class="sec-title">🎁 還沒被挑的禮物（${left.length}）</h2>${giftList(me, pi, phase === 'choose', true)}</section>` : '';
  const order = `<section class="card"><div class="sec-head"><h2 class="sec-title">挑禮物順序</h2><span class="muted small">依白天總排名 · ${pi.done}/${pi.order.length}</span></div>
    <ol class="draw-order pick-order">${pi.order.map((id) => `<li class="${pi.picks[id] ? 'done' : id === pi.next ? 'now' : ''} ${id === me ? 'me' : ''}">
      <span>${nameOf(id)}${id === me ? ' <span class="you">你</span>' : ''}</span>
      <span class="small">${pi.picks[id] ? `#${esc(S.gifts?.[pi.picks[id].g]?.no ?? '?')}${pi.picks[id].auto ? ' 代挑' : ''}` : id === pi.next && phase === 'choose' ? '挑選中' : ''}</span>
    </li>`).join('')}</ol></section>`;
  return `${wakeBadge()}${head}${leftHtml}${openedHtml}${order}`;
}

function viewKtv() {
  const ki = L.ktvInfo(S);
  const me = getMe();
  const admin = isAdmin();
  const adminBox = admin ? adminKtvPanel(ki) : '';
  if (ki.status === 'closed') {
    const n = Object.keys(S.gifts || {}).filter((id) => S.players?.[id] && L.hasGift(S, id)).length;
    return `${adminBox}${myGiftCard(me, false)}
      <section class="card"><div class="sec-head"><h2 class="sec-title">🎁 禮物清單</h2><span class="deck-count">${n} 份</span></div>
        <p class="small muted">挑禮物時依白天總排名，第 1 名先挑。只看得到編號、品名、介紹，看不到是誰買的。</p>
        ${giftList(me, L.pickInfo(S), false)}</section>
      <section class="card"><h2 class="sec-title">🎤 KTV 交換禮物＋評分</h2>${ktvRules()}</section>`;
  }
  if (ki.status === 'pick') return adminBox + pickPanel(me, admin) + myGiftCard(me, true);
  if (ki.status === 'revealed') return adminBox + revealPanel(ki);
  const prog = me && L.isVoter(S, me) ? L.rateProgress(S, me) : null;
  const top = me && !prog ? '<p class="notice">👀 你沒有參加交換禮物，評分由交換禮物的人來評，一起看熱鬧吧！</p>' : prog ? `<section class="card rate-top">
      <div class="sec-head"><h2 class="sec-title">⭐ 幫禮物評分</h2><span class="deck-count">${prog.done} / ${prog.total}</span></div>
      <div class="bar" role="progressbar" aria-valuenow="${prog.done}" aria-valuemax="${prog.total}"><i style="width:${prog.total ? Math.round((prog.done / prog.total) * 100) : 0}%"></i></div>
      <p class="small muted">${prog.left ? `還有 <b>${prog.left}</b> 份沒評，點星星就會自動存，揭曉前都可以改` : '全部評完了 🎉 揭曉前都可以修改，等關主揭曉總召 🥁'}</p>
    </section>` : (admin ? '' : '<p class="notice">先加入遊戲才能評分</p>');
  // 排序：展示中 → 還沒評 → 已評 → 自己的
  const rank = (id) => (id === ki.focus ? 0 : id === me ? 3 : L.rateComplete(S.ratings?.[me]?.[id]) ? 2 : 1);
  const gifts = [...ki.gifts].sort((a, b) => rank(a) - rank(b) || ki.gifts.indexOf(a) - ki.gifts.indexOf(b));
  return `${adminBox}${top}${gifts.map((id) => giftCard(id, ki, me, admin)).join('')}
    <section class="card">${det('ktv-rules', '📜 評分規則', ktvRules())}</section>`;
}
function revealPanel(ki) {
  if (L.revealing(ki)) {
    return `<section class="card drumroll"><div class="dr-ic" aria-hidden="true">🥁</div><h2>2027 聖誕趴總召、副召是…</h2>
      <div class="dr-num mono" data-secs="${ki.revealAt}">${Math.max(1, Math.ceil((ki.revealAt - Date.now()) / 1000))}</div></section>`;
  }
  const res = L.ktvResults(S);
  const row = (id) => res.rows.find((r) => r.id === id);
  const names = (ids) => ids.map(nameOf).join('、');
  let hostCard;
  if (res.host) {
    hostCard = `<section class="card host-card">
      <div class="hc-ic" aria-hidden="true">💀👑</div>
      <p class="hc-k">2027 聖誕趴總召</p>
      <h1 class="hc-name">${nameOf(res.host)}</h1>
      <p class="small">${fmtNum(row(res.host).score)} 分${{ day: '（同分，白天總排名較後面）', manual: '（同分，關主決定）' }[res.hostBy] || ''}</p>
      <p>恭喜！明年的聖誕趴就交給你了 🎉</p>
    </section>`;
  } else if (res.hostTie.length) {
    hostCard = `<section class="card host-card tie"><h2>⚖️ 同分！</h2>
      <p>${names(res.hostTie)} 分數一樣、白天排名也一樣，由關主決定總召。</p>
      ${isAdmin() ? `<div class="btn-row">${res.hostTie.map((id) => `<button class="btn" data-act="ktv-host" data-pid="${id}">${nameOf(id)} 當總召</button>`).join('')}</div>` : '<p class="muted small">等關主決定…</p>'}
    </section>`;
  } else {
    hostCard = '<p class="notice">沒有可以當總召的人（一般參加者都沒有被評分）。</p>';
  }
  // 副召：倒數第二名
  let viceCard = '';
  if (res.vice) {
    viceCard = `<section class="card host-card vice-card">
      <div class="hc-ic" aria-hidden="true">🫡</div>
      <p class="hc-k">2027 聖誕趴副召</p>
      <h2 class="hc-name">${nameOf(res.vice)}</h2>
      <p class="small">${fmtNum(row(res.vice).score)} 分${{ day: '（同分，白天總排名較後面）', manual: '（同分，關主決定）' }[res.viceBy] || ''}</p>
      <p>負責協助總召，一起把明年辦起來 💪</p>
    </section>`;
  } else if (res.viceTie.length) {
    viceCard = `<section class="card host-card vice-card tie"><h2>⚖️ 副召同分！</h2>
      <p>${names(res.viceTie)} 分數一樣、白天排名也一樣，由關主決定副召。</p>
      ${isAdmin() ? `<div class="btn-row">${res.viceTie.map((id) => `<button class="btn" data-act="ktv-vice" data-pid="${id}">${nameOf(id)} 當副召</button>`).join('')}</div>` : '<p class="muted small">等關主決定…</p>'}
    </section>`;
  } else if (res.host) {
    viceCard = '<p class="notice">沒有可以當副召的人（只有一位一般參加者被評分）。</p>';
  }
  const best = res.best.length ? `<section class="card best-card"><p class="hc-k">🏆 最佳禮物</p><h2>${names(res.best)}</h2><p class="small">${fmtNum(row(res.best[0]).score)} 分</p></section>` : '';
  const me = getMe();
  const table = `<section class="card"><h2 class="sec-title">📊 禮物評分排行</h2>
    <table class="tbl ktv"><thead><tr><th>名次</th><th>禮物</th><th class="num">分數</th></tr></thead><tbody>
    ${res.rows.map((r) => `<tr class="${r.id === me ? 'me' : ''} ${r.id === res.host ? 'host' : r.id === res.vice ? 'vice' : ''}">
      <td class="rk">${r.rank ? medal(r.rank) : '—'}</td>
      <td><span class="nm">${esc(r.name)}</span>${S.gifts?.[r.id]?.name ? ` <small class="gname">${giftLabel(r.id)}</small>` : ''}${r.id === res.host ? ' 💀總召' : r.id === res.vice ? ' 🫡副召' : ''}${res.best.includes(r.id) ? ' 🏆' : ''}${r.candidate ? '' : ' <span class="tag">不列入總召</span>'}
        <small class="brk">${r.n ? `${L.RATE_ITEMS.map((i) => `${SHORT[i.k]} ${fmtNum(r.items[i.k])}`).join(' · ')} · ${r.n} 人評${r.bonus ? ` · <b class="bonus">白天第 ${r.dayRank} 名 +${fmtNum(r.bonus)}</b>` : ''}` : '沒有人評分'}${r.penalty ? ` · <b class="pen">−${fmtNum(r.penalty)} ${esc(r.penNote)}</b>` : ''}</small></td>
      <td class="num pts">${r.score === null ? '—' : fmtNum(r.score)}</td>
    </tr>`).join('')}
    </tbody></table>
    <p class="muted small">分數 = 三項星星加總的平均（滿分 15）＋白天前三加分（+${L.DAY_BONUS.join(' / +')}）− 扣分。</p>
  </section>`;
  const detail = `<section class="card"><h2 class="sec-title">🔍 每份禮物的評分明細</h2>
    ${res.rows.map((r) => `<div class="rd-gift"><p class="rd-name">${giftLabel(r.id) || esc(r.name)} <span class="muted small">${esc(r.name)} 買的</span></p>${ratingsDet(r.id)}</div>`).join('')}
  </section>`;
  return hostCard + viceCard + best + table + detail;
}
function penaltyBox(ki) {
  return det('ktv-penalty', '➖ 扣分登記（預算、遲到）', `<p class="muted small">從該禮物的平均分數（滿分 15）直接扣掉。</p>
    <div class="pen-list">${ki.gifts.map((id) => {
      const p = S.penalty?.[id] || {};
      return `<div class="pen-row"><span class="nm">${nameOf(id)}</span>
        <input type="number" inputmode="decimal" step="any" min="0" value="${esc(p.pts ?? '')}" placeholder="0" data-change="penalty" data-pid="${esc(id)}" data-f="pts" aria-label="${nameOf(id)} 扣幾分">
        <input value="${esc(p.note || '')}" placeholder="原因（例：超支、低於預算）" maxlength="20" data-change="penalty" data-pid="${esc(id)}" data-f="note" aria-label="${nameOf(id)} 扣分原因">
      </div>`;
    }).join('')}</div>`);
}
// 關主幫別人登記：選到誰就帶出他目前登記的內容
/** 挑禮物開始後：禮物名稱、介紹打錯字還是可以改（編號不變） */
function giftFixBox(ki) {
  return giftForForm(ki);
}
let giftForPid = '';
function giftForForm(ki) {
  if (!ki.gifts.includes(giftForPid)) giftForPid = ki.gifts.find((id) => !L.hasGift(S, id)) || ki.gifts[0] || '';
  const g = S.gifts?.[giftForPid] || {};
  return det('gift-for', '✏️ 幫別人登記／修改禮物', `<form class="stack" data-form="gift-for">
    <label>誰的禮物<select name="pid" data-change="gift-for-sel">${ki.gifts.map((id) => `<option value="${esc(id)}"${id === giftForPid ? ' selected' : ''}>${nameOf(id)}${L.hasGift(S, id) ? `（已登記 #${esc(S.gifts[id].no)}）` : '（還沒登記）'}</option>`).join('')}</select></label>
    <label>品名<input name="name" maxlength="${L.GIFT_NAME_MAX}" required autocomplete="off" value="${esc(g.name || '')}"></label>
    <label>一句話介紹<input name="desc" maxlength="${L.GIFT_DESC_MAX}" autocomplete="off" value="${esc(g.desc || '')}"></label>
    <button class="btn">${g.name ? `更新 #${esc(g.no)}` : '登記'}</button></form>`);
}
// 關主：還沒評分的名單＋一鍵提醒（只看得到誰沒評，看不到給幾顆星）
function unratedBox(gid) {
  const cur = gid ? L.giftUnrated(S, gid) : [];
  const all = L.unratedVoters(S);
  const earlier = all.map((x) => ({ v: x.v, left: x.left - (cur.includes(x.v) ? 1 : 0) })).filter((x) => x.left > 0);
  if (!all.length) return '<p class="rate-ok small">✓ 大家都評完了，可以往下走！</p>';
  const nudged = S.ktv?.nudge?.at ? `（${hhmm(S.ktv.nudge.at)} 提醒過）` : '';
  return `<div class="unrated">
    ${gid ? `<p class="small"><b>這份還沒評（${cur.length}）：</b>${cur.length ? cur.map(nameOf).join('、') : '<span class="muted">都評好了</span>'}</p>` : ''}
    ${earlier.length ? `<p class="small"><b>${gid ? '前面還有漏評的' : '還沒評完'}（${earlier.length}）：</b>${earlier.map((x) => `${nameOf(x.v)}<span class="muted">（${gid ? '' : '差 '}${x.left} 份）</span>`).join('、')}</p>` : ''}
    <button class="btn small" data-act="ktv-nudge">📣 提醒他們的手機${nudged}</button>
  </div>`;
}
function adminKtvPanel(ki) {
  let body;
  if (ki.status === 'closed') {
    const reg = ki.gifts.filter((id) => L.hasGift(S, id));
    const miss = ki.gifts.filter((id) => !L.hasGift(S, id));
    body = `<p>禮物登記：<b>${reg.length} / ${ki.gifts.length}</b></p>
      ${giftRegOpen() ? '' : '<p class="small warn-tx">🔒 抽卡結束後玩家才能登記禮物（關主可以先幫忙登記）</p>'}
      ${miss.length ? `<p class="small warn-tx">還沒登記：${miss.map(nameOf).join('、')}（沒登記的人不會參加挑禮物）</p>` : '<p class="small muted">大家都登記好了！</p>'}
      <button class="btn primary big" data-act="pick-open">🎁 開始挑禮物</button>
      ${det('gift-list', `📋 大家登記的禮物（${reg.length}）`, reg.length ? `<ul class="reg-list">${[...reg].sort((a, b) => S.gifts[a].no - S.gifts[b].no).map((id) => {
        const g = S.gifts[id];
        return `<li><div><b><span class="gno">#${esc(g.no)}</span> ${esc(g.name)}</b>
          <span class="small muted">${nameOf(id)}・${hhmm(g.at)}${g.by ? '・關主代登' : ''}</span>
          ${g.desc ? `<span class="small">${esc(g.desc)}</span>` : '<span class="small muted">（沒寫介紹）</span>'}</div>
          <button class="btn small" data-act="gift-for-pick" data-pid="${esc(id)}">修改</button></li>`;
      }).join('')}</ul>` : '<p class="small muted">還沒有人登記。</p>', true)}
      ${giftForForm(ki)}
      ${penaltyBox(ki)}
      <p class="small muted" style="margin-top:12px">不挑禮物也可以 <button class="btn small ghost" data-act="ktv-open">直接開放評分</button></p>`;
  } else if (ki.status === 'pick') {
    const pi = L.pickInfo(S);
    if (pickPhase(ki) === 'rate') {
      const cnt = L.giftRateCount(S, ki.focus);
      body = `<p>第 ${pi.done}/${pi.order.length} 份：${giftLabel(ki.focus)}<br><span class="small">${nameOf(ki.receiver[ki.focus])} 挑的 · 已評 <b>${cnt.done} / ${cnt.total}</b> 人</span></p>
        ${unratedBox(ki.focus)}
        <div class="btn-row">
          ${pi.next ? `<button class="btn primary" data-act="pick-next">➡️ 換 ${nameOf(pi.next)} 挑</button>` : '<button class="btn primary" data-act="ktv-reveal">🥁 全部拆完了，揭曉總召</button>'}
          <button class="btn ghost" data-act="pick-undo">↩️ 取消這一個</button>
        </div>
        <p class="small muted">大家評得差不多就按下一位；之後還是可以補評。</p>`;
    } else {
      body = `<p>第 ${pi.done + 1}/${pi.order.length} 份：輪到 <b>${nameOf(pi.next)}</b> 挑</p>
        <div class="btn-row">
          <button class="btn" data-act="pick-for">🎲 幫 ${nameOf(pi.next)} 隨機挑</button>
          ${pi.done ? '<button class="btn ghost" data-act="pick-undo">↩️ 取消上一個</button>' : ''}
        </div>`;
    }
    body += `${penaltyBox(ki)}${giftFixBox(ki)}<p><button class="btn small ghost" data-act="pick-cancel">回到登記禮物</button></p>`;
  } else if (ki.status === 'open') {
    const prog = ki.voters.map((v) => ({ v, ...L.rateProgress(S, v) }));
    const doneN = prog.filter((p) => !p.left).length;
    body = `<p>評分進度：<b>${doneN} / ${prog.length}</b> 人評完</p>
      ${unratedBox(null)}
      <div class="btn-row">
        <button class="btn" data-act="ktv-next">📣 ${ki.focus ? '展示下一份' : '從第一份開始展示'}</button>
        <button class="btn primary" data-act="ktv-reveal">🥁 揭曉總召</button>
      </div>
      ${det('ktv-progress', `👀 評分進度（${prog.length - doneN} 人還沒評完）`, `<ul class="rate-prog">${prog.map((p) => `<li class="${p.left ? '' : 'ok'}"><span>${nameOf(p.v)}</span><span class="small">${p.left ? `${p.done} / ${p.total}` : '✓ 評完'}</span></li>`).join('')}</ul>
        <p class="muted small">只看得到進度，看不到誰給了幾顆星。</p>`)}
      ${penaltyBox(ki)}${giftFixBox(ki)}`;
  } else {
    body = `<p class="small muted">已揭曉。發現扣分登記錯了，可以重新開放評分修正後再揭曉一次。</p>
      <div class="btn-row"><button class="btn" data-act="ktv-reopen">↩️ 重新開放評分</button></div>${penaltyBox(ki)}`;
  }
  return `<section class="card admin-card"><h2 class="sec-title">🔑 關主區 · KTV 評分</h2>${body}
    ${ki.status !== 'closed' ? '<p><button class="btn ghost small" data-act="ktv-reset">🗑️ 清除挑禮物和評分</button></p>' : ''}
  </section>`;
}
function timelineKtv() {
  const ki = L.ktvInfo(S);
  if (ki.status === 'revealed' && !L.revealing(ki)) {
    const res = L.ktvResults(S);
    return `<button class="btn small tl-btn primary" data-act="tab" data-id="ktv">💀 總召：${res.host ? nameOf(res.host) : '待定'} · 🫡 副召：${res.vice ? nameOf(res.vice) : '待定'}</button>`;
  }
  if (ki.status === 'open') {
    const me = getMe();
    if (me && !L.isVoter(S, me)) return '<button class="btn small tl-btn" data-act="tab" data-id="ktv">👀 看大家的禮物</button>';
    const p = me ? L.rateProgress(S, me) : null;
    return `<button class="btn small tl-btn ${p?.left ? 'primary' : ''}" data-act="tab" data-id="ktv">⭐ 去評分${p ? `（${p.done}/${p.total}）` : ''}</button>`;
  }
  if (ki.status === 'pick') {
    const pi = L.pickInfo(S);
    const me = getMe();
    const myTurn = me && pi.next === me && pickPhase(ki) === 'choose';
    return `<button class="btn small tl-btn ${myTurn ? 'primary' : ''}" data-act="tab" data-id="ktv">🎁 ${myTurn ? '輪到你挑禮物！' : `交換禮物中（${pi.done}/${pi.order.length}）`}</button>`;
  }
  const me = getMe();
  if (me && giftRegOpen() && L.drawInfo(S).draws[me] && !L.hasGift(S, me)) return '<button class="btn small tl-btn primary" data-act="tab" data-id="ktv">🎁 買好了？登記禮物</button>';
  return '<button class="btn small tl-btn" data-act="tab" data-id="ktv">🎁 禮物清單＋評分規則</button>';
}

// ── 現在該做什麼（每一頁最上面的指引條）────────────────
// 依「實際進度」判斷：哪一關開放中、抽卡進度、購物時間…，再配合時間
function guideInfo() {
  const me = getMe();
  const admin = isAdmin();
  const di = L.drawInfo(S);
  const st = Object.fromEntries(GAMES.map((g) => [g.id, L.gameStatus(S, g.id)]));
  const openG = GAMES.find((g) => st[g.id] === 'open');
  const nextG = GAMES.find((g) => st[g.id] === 'locked');
  const allGamesDone = GAMES.every((g) => st[g.id] === 'done');
  const t = now();
  const ktv = SCHEDULE.find((x) => x.id === 'ktv');
  const shopEnd = at(ktv.time);
  const timer = (ms) => `<b class="mono" data-countdown="${ms}"></b>`;
  const priv = L.privileges(S);
  const rankLine = () => {
    const r = L.overall(S).rows.find((x) => x.id === me);
    if (!r) return '';
    const p = priv[me];
    return `你目前第 <b>${r.rank}</b> 名（${r.total} 分）${p ? ` ${PRIV_ICON[p.kind][0]}${p.pending ? '?' : ''}` : ''}`;
  };

  const ki = L.ktvInfo(S);
  if (admin) {
    if (ki.status === 'open') {
      const doneN = ki.voters.filter((v) => !L.rateProgress(S, v).left).length;
      return { ic: '⭐', title: `評分中 ${doneN}/${ki.voters.length} 人評完`, text: '交換時按「📣 展示」帶大家一份一份看，評完就揭曉總召', tab: 'ktv', btn: '評分控制' };
    }
    if (ki.status === 'revealed') return { ic: '🎉', title: L.revealing(ki) ? '總召、副召揭曉中…' : '總召、副召揭曉了！', text: '唱到天荒地老吧 🎤', tab: 'ktv', btn: '看結果' };
    if (ki.status === 'pick') {
      const pi = L.pickInfo(S);
      if (pickPhase(ki) === 'rate') { const c = L.giftRateCount(S, ki.focus); return { ic: '⭐', title: `第 ${pi.done} 份評分中 ${c.done}/${c.total}`, text: pi.next ? `評得差不多就換 ${nameOf(pi.next)} 挑` : '最後一份了，評完就揭曉總召', tab: 'ktv', btn: '控制' }; }
      return { ic: '🎁', title: `輪到 ${nameOf(pi.next)} 挑禮物`, text: `第 ${pi.done + 1}/${pi.order.length} 份，太久可以幫他隨機挑`, tab: 'ktv', btn: '控制' };
    }
    if (di.status === 'done' && t >= shopEnd) { const reg = ki.gifts.filter((id) => L.hasGift(S, id)).length; return { ic: '🎁', title: '下一步：開始挑禮物', text: `已登記 ${reg}/${ki.gifts.length} 份禮物，大家到齊就開始`, tab: 'ktv', btn: '前往' }; }
    if (di.status === 'open') {
      if (di.next) return { ic: '🎴', title: `抽卡中 ${di.done}/${di.order.length}`, text: `輪到 ${nameOf(di.next)}${di.turnDeadline ? `，剩 <b class="mono" data-deadline="${di.turnDeadline}">${L.mmss(di.turnDeadline - Date.now())}</b> 自動代抽` : ''}`, tab: 'cards', btn: '抽卡控制' };
      if (di.crownId && !di.crownDone) return { ic: '👑', title: '等第 1 名用特權', text: `${nameOf(di.crownId)} 選完或時間到就自動結束${di.deadline ? `（剩 <b class="mono" data-deadline="${di.deadline}">${L.mmss(di.deadline - Date.now())}</b>）` : ''}`, tab: 'cards', btn: '查看' };
    }
    if (di.status === 'done') {
      if (t < shopEnd) return { ic: '🛍️', title: '大家去買禮物了', text: `${esc(ktv.time)} ${esc(ktv.place)} 集合，還有 ${timer(shopEnd)}`, tab: 'cards', btn: '任務總表' };
    }
    if (openG) {
      const tb = L.gameTable(S, openG.id);
      return { ic: '🎮', title: `${openG.label}進行中`, text: `已登記 ${tb.done}/${tb.total} 人，全部登記完按「🏁 結束」`, tab: openG.id, btn: '登記成績' };
    }
    if (nextG) {
      const n = L.players(S).length, m = L.gamers(S).length;
      return { ic: '▶️', title: `下一步：開放${nextG.label}`, text: nextG === GAMES[0] ? `目前 ${n} 人加入（${m} 人上場），人到齊就可以開始` : '準備好道具就開放下一關', tab: nextG.id, btn: '前往' };
    }
    if (allGamesDone && di.status === 'closed') {
      const pend = Object.values(priv).filter((p) => p.pending).length;
      if (pend) return { ic: '⚖️', title: '先處理同分', text: `${pend} 人同分卡在特權名額邊界，決定後才能抽卡`, tab: 'total', btn: '同分處理' };
      return { ic: '🎴', title: '下一步：開始抽卡', text: '三關都結束了，依總排名開始抽任務卡', tab: 'cards', btn: '開始抽卡' };
    }
    return null;
  }

  if (!me) return null; // 還沒加入會直接看到加入畫面
  if (ki.status === 'open') {
    if (!L.isVoter(S, me)) return { ic: '👀', title: '大家在幫禮物評分', text: '你沒有參加交換禮物，不用評分，一起看熱鬧吧！', tab: 'ktv', btn: '看禮物' };
    const p = L.rateProgress(S, me);
    return { ic: '⭐', title: `幫禮物評分（${p.done}/${p.total}）`, text: p.left ? `還有 ${p.left} 份沒評，揭曉前只有關主看得到` : '都評完了！等關主揭曉總召 🥁', tab: 'ktv', btn: '去評分', hot: p.left > 0 };
  }
  if (ki.status === 'revealed') return { ic: '🎉', title: L.revealing(ki) ? '2027 總召、副召揭曉中…' : '2027 總召、副召揭曉了！', text: '看看誰是明年的總召和副召', tab: 'ktv', btn: '看結果', hot: true };
  if (ki.status === 'pick') {
    const pi = L.pickInfo(S);
    if (pickPhase(ki) === 'rate') {
      const g = ki.focus;
      const lbl = `#${esc(S.gifts?.[g]?.no ?? '?')} ${esc(S.gifts?.[g]?.name || '')}`;
      if (g === me) return { ic: '📦', title: `${nameOf(ki.receiver[g])} 挑了你的禮物！`, text: '跟大家介紹一下你的任務吧', tab: 'ktv', btn: '看看' };
      if (!L.isVoter(S, me)) return { ic: '📦', title: `${lbl} 剛拆開`, text: `${nameOf(ki.receiver[g])} 挑的，${nameOf(g)} 買的`, tab: 'ktv', btn: '看看' };
      if (!L.rateComplete(S.ratings?.[me]?.[g])) return { ic: '⭐', title: `幫 ${lbl} 評分`, text: `${nameOf(ki.receiver[g])} 剛拆開，${nameOf(g)} 買的`, tab: 'ktv', btn: '去評分', hot: true };
      return { ic: '✅', title: '這份評好了', text: pi.next ? `等關主叫下一位（${nameOf(pi.next)}）` : '全部拆完了，等關主揭曉總召 🥁', tab: 'ktv', btn: '看看' };
    }
    if (pi.next === me) return { ic: '🎁', title: '輪到你挑禮物了！', text: '看品名和介紹，挑一份你最想要的', tab: 'ktv', btn: '去挑', hot: true };
    if (pi.order.includes(me) && !pi.picks[me]) { const ahead = pi.order.slice(0, pi.order.indexOf(me)).filter((id) => !pi.picks[id]).length; return { ic: '⏳', title: `輪到 ${nameOf(pi.next)} 挑禮物`, text: `你前面還有 ${ahead} 人，先想好要哪幾份`, tab: 'ktv', btn: '看清單' }; }
    return { ic: '🎁', title: `輪到 ${nameOf(pi.next)} 挑禮物`, text: `第 ${pi.done + 1}/${pi.order.length} 份`, tab: 'ktv', btn: '看清單' };
  }
  const inDraw = di.order.includes(me);
  if (di.status === 'open') {
    if (!inDraw) return { ic: '🎴', title: '抽卡進行中', text: '你這次不用抽卡，一起看熱鬧吧！', tab: 'cards', btn: '看抽卡' };
    if (L.canDraw(S, me)) return { ic: '🎴', title: '輪到你抽卡了！', text: `剩 ${di.turnDeadline ? `<b class="mono" data-deadline="${di.turnDeadline}">${L.mmss(di.turnDeadline - Date.now())}</b>` : '2 分鐘'}，沒抽會自動代抽`, tab: 'cards', btn: '去抽卡', hot: true };
    if (!di.draws[me]) {
      const ahead = di.order.slice(0, di.order.indexOf(me)).filter((id) => !di.draws[id]).length;
      return { ic: '⏳', title: '抽卡進行中', text: `前面還有 ${ahead} 人，現在輪到 ${nameOf(di.next)}`, tab: 'cards', btn: '看順序' };
    }
    if (di.crownId === me && !di.crownDone) return { ic: '👑', title: '使用你的第 1 名特權', text: `重抽一張＋隨機送一張限制卡${di.deadline ? `，剩 <b class="mono" data-deadline="${di.deadline}">${L.mmss(di.deadline - Date.now())}</b>` : ''}`, tab: 'cards', btn: '使用特權', hot: true };
    return { ic: '✅', title: '你已經抽好了', text: di.allDone ? '等第 1 名用完特權，抽卡就結束' : `等其他人抽完（${di.done}/${di.order.length}）`, tab: 'cards', btn: '我的任務' };
  }
  if (di.status === 'done' && t < shopEnd) {
    const d = di.draws[me];
    if (d) return { ic: '🛍️', title: `去「${esc(d.channel?.text || '')}」買「${esc((d.adj?.text || '') + (d.cat?.text || ''))}」`, text: `${esc(ktv.time)} 前包好禮物到${esc(ktv.place)}，還有 ${timer(shopEnd)}`, tab: 'cards', btn: '我的任務', hot: true };
    return { ic: '🛍️', title: '大家去買禮物了', text: `${esc(ktv.time)} ${esc(ktv.place)} 集合，還有 ${timer(shopEnd)}`, tab: 'home', btn: '看地圖' };
  }
  if (di.status === 'done') {
    if (di.draws[me] && !L.hasGift(S, me)) return { ic: '🎁', title: '登記你的禮物', text: '填品名＋一句介紹，大家挑禮物時會看到（看不到是誰買的）', tab: 'ktv', btn: '去登記', hot: true };
    if (L.hasGift(S, me)) return { ic: '🎤', title: `你的禮物是 #${esc(S.gifts[me].no)}`, text: '在禮物外面寫上編號，等關主開始挑禮物', tab: 'ktv', btn: '禮物清單' };
    return { ic: '🎤', title: 'KTV 交換禮物', text: `到${esc(ktv.place)}集合，等關主開始挑禮物`, tab: 'ktv', btn: '禮物清單' };
  }
  if (openG) {
    const r = L.gameTable(S, openG.id).rows.find((x) => x.id === me);
    const info = L.gameInfo(S, openG.id);
    if (!L.inExchange(S.players[me])) return { ic: esc(info.icon || '🎮'), title: `${openG.label}進行中：${esc(info.name || '')}`, text: '你這次不用上場，幫大家加油吧！📣', tab: openG.id, btn: '看規則' };
    const where = r?.group ? `你在第 <b>${r.group}</b> 組` : '等關主分組';
    const res = r?.result !== null && r?.result !== undefined ? `，成績 ${esc(fmtNum(r.result))} ${esc(info.unit || '')}` : '';
    return { ic: esc(info.icon || '🎮'), title: `${openG.label}進行中：${esc(info.name || '')}`, text: `${where}${res}`, tab: openG.id, btn: '看規則', hot: !res };
  }
  if (allGamesDone) return { ic: '🏆', title: '三關結束！等關主開始抽卡', text: rankLine() || '看看總排名', tab: 'total', btn: '總排名' };
  if (GAMES.some((g) => st[g.id] === 'done')) return { ic: '⏳', title: `等關主開放${nextG?.label || '下一關'}`, text: rankLine(), tab: 'total', btn: '總排名' };
  if (t < at(SCHEDULE[0].time)) return { ic: '🎄', title: '你已經加入遊戲了！', text: `${esc(EVENT.dateLabel)} ${esc(SCHEDULE[0].time)} ${esc(SCHEDULE[0].place)} 集合，還有 ${timer(at(SCHEDULE[0].time))}`, tab: 'home', btn: '行程' };
  return { ic: '🍲', title: '邊吃邊等第一關開始', text: '關主開放後，這裡會告訴你在第幾組', tab: 'home', btn: '行程' };
}

function guideBar() {
  const g = guideInfo();
  if (!g) return '';
  return `<section class="guide ${g.hot ? 'hot' : ''}" aria-live="polite">
    <span class="guide-ic" aria-hidden="true">${g.ic}</span>
    <span class="guide-tx"><small>現在</small><b>${g.title}</b>${g.text ? `<span>${g.text}</span>` : ''}</span>
    ${g.tab && g.tab !== tab ? `<button class="btn small ${g.hot ? 'primary' : ''}" data-act="tab" data-id="${g.tab}">${g.btn}</button>` : ''}
  </section>`;
}

// ── 繪製 ─────────────────────────────────────────
const VIEWS = {
  home: viewHome,
  total: viewTotal,
  admin: viewAdmin,
  me: viewMe,
  cards: viewCards,
  ktv: viewKtv,
  ...Object.fromEntries(GAMES.map((g) => [g.id, () => viewGame(g.id)])),
};

function navTabs() {
  return [
    { id: 'home', icon: '🗓️', label: '行程' },
    ...GAMES.map((g) => {
      const st = L.gameStatus(S, g.id);
      return { id: g.id, icon: st === 'locked' ? '🔒' : esc(L.gameInfo(S, g.id).icon || g.num), label: g.label, live: st === 'open' };
    }),
    // KTV 評分開始後，「卡池」這格換成「評分／總召」（卡池仍可從首頁行程進入）
    L.ktvInfo(S).status !== 'closed'
      ? { id: 'ktv', icon: '🎤', label: { pick: '挑禮物', open: '評分' }[L.ktvInfo(S).status] || '總召', live: L.ktvInfo(S).status !== 'revealed' }
      : { id: 'cards', icon: '🃏', label: L.drawInfo(S).status === 'open' ? '抽卡' : '卡池', live: L.drawInfo(S).status === 'open' },
    { id: 'total', icon: '🏆', label: '總排名' },
    // 手機底部 7 格太擠：只有關主才顯示「關主」分頁；玩家從「我的資料」或頁尾進入
    ...(isAdmin() ? [{ id: 'admin', icon: '🔑', label: '關主' }] : []),
  ];
}

function render(force = false) {
  const a = document.activeElement;
  if (!force && (inChange || pressing || (a && $view.contains(a) && a.matches('input, textarea, select')))) { pending = true; return; }
  pending = false;
  $mode.hidden = !isAdmin();
  const me = getMe();
  $me.textContent = me ? `👤 ${S.players[me].name}` : '＋ 加入遊戲';
  $me.hidden = !me && isAdmin(); // 關主不需要加入遊戲
  $me.classList.toggle('on', tab === 'me');
  $nav.innerHTML = navTabs().map((t) => `
    <button class="nav-btn ${t.id === tab ? 'on' : ''}" data-act="tab" data-id="${t.id}" ${t.id === tab ? 'aria-current="page"' : ''}>
      <span class="nav-ic">${t.icon}${t.live ? '<i class="live-dot" aria-label="進行中"></i>' : ''}</span>
      <span class="nav-lb">${t.label}</span>
    </button>`).join('');
  // 還沒加入 → 一律先顯示歡迎加入畫面（關主不強制，想玩可從右上角加入）
  const showJoin = !me && !isAdmin() && tab !== 'admin' && tab !== 'me';
  $view.innerHTML = showJoin ? viewJoin() : guideBar() + (VIEWS[tab] || VIEWS.home)();
  lastStage = stageKey();
  tick();
}

function go(id) {
  tab = VIEWS[id] ? id : 'home';
  if (location.hash.slice(1) !== tab) history.replaceState(null, '', '#' + tab);
  render(true);
  window.scrollTo({ top: 0 });
}

// ── 互動 ─────────────────────────────────────────
/** 抽一個人的卡；下一個人的 2 分鐘從現在開始算；如果是最後一個，記下「全部抽完」的時間（第 1 名特權 5 分鐘從這裡開始算） */
function drawUpdates(pid, auto = false) {
  const di = L.drawInfo(S);
  const d = L.drawFor(S, pid);
  if (auto) { d.auto = true; d.notes = ['⏱️ 2 分鐘內沒有抽，系統自動幫你抽了']; }
  const u = { [`draws/${pid}`]: d, 'draw/turnAt': Date.now() };
  const left = di.order.filter((id) => !di.draws[id] && id !== pid).length;
  if (!left) {
    u['draw/allDoneAt'] = Date.now();
    if (!di.crownId) { u['draw/status'] = 'done'; u['draw/endReason'] = 'crown'; }
  }
  return u;
}
/** 第 1 名用掉一項特權；兩項都用完就自動結束抽卡 */
function crownUpdates(key, value) {
  const di = L.drawInfo(S);
  const u = { [`draw/crown/${key}`]: value };
  const other = key === 'redraw' ? 'gift' : 'redraw';
  if (di.crown[other]) { u['draw/status'] = 'done'; u['draw/endReason'] = 'crown'; }
  return u;
}
function giftUpdate(pid, fd, by = false) {
  const name = String(fd.get('name') || '').trim().slice(0, L.GIFT_NAME_MAX);
  const desc = String(fd.get('desc') || '').trim().slice(0, L.GIFT_DESC_MAX);
  if (!name || !S.players?.[pid]) { toast('請填品名'); return; }
  const had = !!S.gifts?.[pid];
  const no = S.gifts?.[pid]?.no || L.nextGiftNo(S);
  save({ [`gifts/${pid}`]: { name, desc, no, at: Date.now(), ...(by ? { by: true } : {}) } });
  toast(by ? `🎁 ${S.players[pid].name} 的禮物${had ? '已更新' : '已登記'} #${no}` : `🎁 已登記 #${no}，記得把編號寫在禮物上`);
}
// 挑禮物：挑完 → 進入這份的評分
function pickUpdates(picker, g, auto) {
  // 挑完立刻拆開：全場一起看這份、評這份
  return { [`picks/${picker}`]: { g, at: Date.now(), ...(auto ? { auto: true } : {}) }, 'ktv/phase': 'rate', 'ktv/focus': g };
}
const crownOpen = (di) => di.allDone && di.status === 'open' && (!di.deadline || Date.now() < di.deadline);

const ACTIONS = {
  tab: (el) => go(el.dataset.id),
  async leave() {
    const p = S.players?.[getMe()];
    const c = myCode();
    if (!(await ask(`切換身分？「${p?.name || ''}」的資料和成績會保留，你可以重新輸入名字。${c ? `\n\n要換回來時需要接回碼：${c}，請先記下來。` : ''}`, '切換'))) return;
    setMyCode(null);
    setMe(null);
    go('home');
  },
  async 'clear-players'() {
    if (!(await ask('清空所有參加者和成績？（遊戲內容保留）', '清空', true))) return;
    save({ players: null, results: null, groups: null }).then((ok) => ok && toast('已清空參加者'));
  },
  async status(el) {
    const { gid, st } = el.dataset;
    const g = GAMES.find((x) => x.id === gid);
    if (L.gameStatus(S, gid) === st) return;
    if (st === 'open' && L.gameStatus(S, gid) === 'locked'
      && !(await ask(`確定開放${g.label}？所有人都會立刻看到遊戲內容。`, '開放'))) return;
    if (st === 'locked' && !(await ask(`把${g.label}改回未開放？玩家會看不到內容和計分表。`, '改回未開放'))) return;
    save({ [`games/${gid}/status`]: st, [`games/${gid}/updatedAt`]: Date.now() });
  },
  'toggle-regroup'(el) {
    const gid = el.dataset.gid;
    if (regrouping.has(gid)) regrouping.delete(gid); else regrouping.add(gid);
    render(true);
  },
  async 'random-groups'(el) {
    const gid = el.dataset.gid;
    const g = GAMES.find((x) => x.id === gid);
    if (Object.keys(S.groups?.[gid] || {}).length
      && !(await ask(`重新隨機分組？${g.label}目前的分組會被打散（已登記的成績會保留）。`, '重新分組'))) return;
    save(L.randomGroupUpdates(S, gid)).then((ok) => ok && toast('分組完成'));
  },
  async 'rename-player'(el) {
    const pid = el.dataset.pid;
    const p = S.players?.[pid];
    if (!p) return;
    const raw = await ask(`幫「${p.name}」改名字`, '改名', false, { text: true, value: p.name, max: 12 });
    if (raw === false) return;
    const name = cleanName(raw);
    if (!name || name === p.name) return;
    if (L.players(S).some((x) => x.name === name && x.id !== pid)) { toast('這個名字已經有人用了'); return; }
    save({ [`players/${pid}/name`]: name }).then((ok) => ok && toast(`已改成「${name}」`));
  },
  async 'draw-redo'(el) {
    const pid = el.dataset.pid;
    const d = S.draws?.[pid];
    if (!d) return;
    const touched = (d.notes || []).some((n) => n.includes('👑'));
    if (!(await ask(`幫「${nameOf(pid)}」整組重抽？\n他現在的卡會放回牌堆，換一組新的。${touched ? '\n\n⚠️ 第 1 名特權動過他的卡（重抽或送限制卡），重抽後這些效果會消失。' : ''}`, '整組重抽', true))) return;
    const rest = { ...S.draws };
    delete rest[pid];
    const nd = L.drawFor({ ...S, draws: rest }, pid);
    nd.notes = ['🔁 關主幫你重抽了一組新的卡'];
    save({ [`draws/${pid}`]: nd }).then((ok) => ok && toast(`已幫 ${nameOf(pid)} 重抽`));
  },
  async 'clear-groups'(el) {
    const g = GAMES.find((x) => x.id === el.dataset.gid);
    const n = Object.keys(S.results?.[g.id] || {}).filter((id) => !L.isGM(id)).length;
    if (!(await ask(`清除${g.label}的分組，回到還沒分組的狀態？${n ? `\n\n這一關已經登記的 ${n} 筆成績也會一起清掉。` : ''}`, '清除分組', true))) return;
    regrouping.delete(g.id);
    save({ [`groups/${g.id}`]: null, [`results/${g.id}`]: null }).then((ok) => ok && toast('已清除分組'));
  },
  async 'clear-results'(el) {
    const g = GAMES.find((x) => x.id === el.dataset.gid);
    if (await ask(`清除${g.label}的所有成績？`, '清除', true)) save({ [`results/${g.id}`]: null });
  },
  async 'reset-code'(el) {
    const pid = el.dataset.pid;
    const p = S.players?.[pid];
    if (!p) return;
    if (!(await ask(`${p.name} 的接回碼是 ${p.code}。\n\n要換一組新的嗎？正在用這個身分的手機都會被登出，要用新的碼重新接回（例如被別人冒用時）。`, '換新的'))) return;
    const c = genCode();
    save({ [`players/${pid}/code`]: c }).then((ok) => ok && toast(`${p.name} 的新接回碼：${c}`));
  },
  async 'del-player'(el) {
    const p = S.players?.[el.dataset.pid];
    if (!p || !(await ask(`刪除「${p.name}」和這位參加者的所有成績？`, '刪除', true))) return;
    const u = { [`players/${el.dataset.pid}`]: null };
    GAMES.forEach((g) => { u[`results/${g.id}/${el.dataset.pid}`] = null; u[`groups/${g.id}/${el.dataset.pid}`] = null; });
    save(u);
  },
  'random-results'() {
    const u = {};
    for (const g of GAMES) {
      for (const p of L.gamers(S)) u[`results/${g.id}/${p.id}`] = Math.floor(Math.random() * 11);
    }
    save(u).then((ok) => ok && toast('已隨機填入成績（只影響已開放的遊戲排名）'));
  },
  async 'clear-all-results'() {
    if (await ask('清除三個遊戲的所有成績？', '清除', true)) save({ results: null });
  },
  async 'reset-progress'() {
    const n = L.players(S).length;
    if (!(await ask(`重置活動進度？\n關卡全部改回未開放，${n} 位參加者、分組、成績、抽卡、禮物登記和 KTV 評分都會被清空。\n（卡池和遊戲內容不受影響）`, '重置', true))) return;
    if (!(await ask('真的要重置嗎？這個動作無法復原。', '確定重置', true))) return;
    regrouping.clear();
    await save({ games: null, players: null, groups: null, results: null, tiebreak: null, draw: null, draws: null, ktv: null, ratings: null, penalty: null, gifts: null, picks: null, 'meta/joinOpen': null, 'meta/simNow': null });
    toast('活動進度已重置');
  },
  async 'reset-all'() {
    if (!(await ask('全部重置？參加者、遊戲內容、成績、開放狀態、卡池都會回到草稿範例（含 10 位範例玩家）。', '全部重置', true))) return;
    await store.reset();
    await seedIfEmpty();
    toast('已重置');
  },
  // 測試用：一鍵完成三關、抽卡，直接進入 KTV 評分
  async 'sim-ktv'(el) {
    const mode = el.dataset.mode || 'pick';
    const stage = { register: '登記禮物', pick: '挑禮物', filled: '最後評分' }[mode];
    if (!(await ask(`直接跳到 KTV「${stage}」？\n會覆蓋目前的關卡成績、抽卡結果、禮物登記和 KTV 評分，小美以外的人會自動登記禮物、自動評分。\n（參加者、卡池、遊戲內容會保留）`, '跳到 KTV'))) return;
    const base = structuredClone(S);
    base.players ||= {};
    if (L.players(base).length < 4) {
      const { SEED_PLAYERS } = await import('./seed.js?v=20261212a');
      const t = Date.now();
      SEED_PLAYERS.forEach((name, i) => { if (!L.players(base).some((p) => p.name === name)) base.players[uid()] = { name, createdAt: t + i }; });
    }
    const ids = L.players(base).map((p) => p.id);
    // 試玩的玩家：小美（沒有小美就用第一位一般參加者）——她的部分留給你在另一個分頁操作
    const me = (L.players(base).find((p) => p.name === '小美') || L.players(base).find(L.isHostCandidate) || L.players(base)[0])?.id;
    const r1 = (a, b) => Math.round((a + Math.random() * (b - a)) * 10) / 10;
    base.games = { g1: { status: 'done' }, g2: { status: 'done' }, g3: { status: 'done' } };
    base.results = { g1: {}, g2: {}, g3: {} };
    base.groups = {};
    ids.forEach((id) => { base.results.g1[id] = r1(3, 25); base.results.g2[id] = Math.floor(Math.random() * 30); base.results.g3[id] = r1(5, 60); });
    base.tiebreak = Object.fromEntries(L.shuffle(ids).map((id, i) => [id, i + 1])); // 不留同分，才能直接抽卡
    base.draw = null; base.draws = null;
    const od = L.openDrawUpdates(base);
    if (od.error) { toast(od.error); return; }
    base.draw = od.updates.draw;
    base.draws = {};
    for (const id of base.draw.order) base.draws[id] = L.drawFor(base, id);
    Object.assign(base.draw, { status: 'done', endReason: 'crown', allDoneAt: Date.now(), crown: { redraw: { skipped: true }, gift: { skipped: true } } });
    const ratings = {};
    {
      const gifts = L.ktvInfo(base).gifts;
      const quality = Object.fromEntries(gifts.map((g) => [g, 1 + Math.floor(Math.random() * 5)])); // 每份禮物有個「真實水準」，大家給分圍繞著它
      const star = (q) => Math.min(5, Math.max(1, q + Math.floor(Math.random() * 3) - 1));
      ids.filter((v) => v !== me).forEach((v) => {
        ratings[v] = {};
        gifts.forEach((g) => { if (g !== v) ratings[v][g] = { t: star(quality[g]), c: star(quality[g]), f: star(quality[g]) }; });
      });
    }
    // 禮物登記：其他人都登記好；「跳到登記禮物」時你自己留空
    const SAMPLE_GIFTS = [
      ['會唱歌的保溫杯', '早上打開會唱起床歌，保溫 12 小時'], ['LED 發光鍋鏟', '煮宵夜不怕停電，還能當派對燈'], ['貓咪造型暖暖襪', '腳冷的人必備，貓派狂喜'],
      ['迷你按摩槌', '加班完敲一敲，人生又充滿希望'], ['聖誕老人存錢筒', '明年聖誕趴的預算就靠它了'], ['發光拖鞋', '半夜上廁所不用開燈'],
      ['巨大的柴犬抱枕', '比你想像的還要大很多'], ['香氛蠟燭禮盒', '點起來整間房間變成高級飯店'], ['整人糖果組', '看起來很好吃，吃了就知道'],
      ['暖暖包大禮包', '一整個冬天都不怕冷'], ['復古拍立得底片', '拍下今天最醜的照片'], ['懶人手機架', '躺著追劇的終極神器'],
      ['隨身小風扇', '冬天用不到，夏天會感謝我'], ['DIY 薑餅屋', '蓋好之前不准吃'], ['超大支棒棒糖', '吃到明年都吃不完'],
      ['會叫的雞', '壓一下就知道為什麼要買'], ['療癒捏捏樂', '壓力大的時候捏爆它'], ['精美筷子組', '每天都用得到的儀式感'],
      ['神秘盲盒', '我也不知道裡面是什麼'], ['迷你盆栽', '養得活的話明年會開花'],
    ];
    const order = base.draw.order;
    const nos = L.shuffle(order.map((_, i) => i + 1));
    const gifts = {};
    L.shuffle(SAMPLE_GIFTS).slice(0, order.length).forEach(([name, desc], i) => {
      const owner = order[i];
      if (mode === 'register' && owner === me) return;
      gifts[owner] = { name, desc, no: nos[i], at: Date.now() };
    });
    let picks = null; let ktv;
    if (mode === 'register') ktv = null;
    else if (mode === 'pick') ktv = { status: 'pick', phase: 'choose', pickOrder: L.pickOrderOf({ ...base, gifts }), pickAt: Date.now() };
    else {
      // 最後：模擬大家都挑完（停在最後一份的評分）
      const pickOrder = L.pickOrderOf({ ...base, gifts });
      const tmp = { ...base, gifts, picks: {}, ktv: { status: 'pick', phase: 'choose', pickOrder } };
      let last = null;
      pickOrder.forEach((p, i) => { last = L.randomPick(tmp, p); tmp.picks[p] = { g: last, at: Date.now() + i, auto: true }; });
      picks = tmp.picks;
      ktv = { status: 'pick', phase: 'rate', focus: last, pickOrder, pickAt: Date.now() };
    }
    ktvEditing.clear();
    regrouping.clear();
    giftEditing = false;
    await save({
      players: base.players, games: base.games, results: base.results, groups: base.groups, tiebreak: base.tiebreak,
      draw: base.draw, draws: base.draws, gifts, picks, ktv, ratings, penalty: null,
    });
    // 所有分頁一起跳到 18:30（存在共用資料裡；「恢復真實時間」會清掉）
    try { sessionStorage.removeItem('xmas2026:now'); } catch { /* 無痕模式 */ }
    await save({ 'meta/simNow': `${EVENT.date}T18:30` });
    go('ktv');
    toast(`⏩ 已跳到「${stage}」，再開一個分頁加入成「${base.players[me]?.name || ''}」試玩`);
    render(true);
  },
  'sim-clear'() {
    try { sessionStorage.removeItem('xmas2026:now'); } catch {}
    applySimTime('');
    sharedSim = '';
    if (S.meta?.simNow) save({ 'meta/simNow': null });
    toast('已恢復真實時間');
    render(true);
  },
  'try-draw'() {
    const pick = (id) => { const c = L.deckCards(S, id); return c.length ? c[Math.floor(Math.random() * c.length)].text : '（沒有卡）'; };
    trial = { channel: pick('channel'), adj: pick('adj'), cat: pick('cat'), limit: pick('limit') };
    render(true);
  },
  async 'del-card'(el) {
    const { deck, cid } = el.dataset;
    const c = S.cards?.[deck]?.[cid];
    if (c && (await ask(`從卡池刪除「${c.text}」？`, '刪除', true))) save({ [`cards/${deck}/${cid}`]: null });
  },
  async 'reset-cards'() {
    if (!(await ask('把卡池還原成草稿？你新增或刪除的卡片都會被取代。', '還原', true))) return;
    save(L.cardSeedUpdates(SEED_CARDS)).then((ok) => ok && toast('卡池已還原'));
  },
  wake() { unlockAudio(); requestWake(); },
  rate(el) {
    const me = getMe();
    if (!me) { toast('先加入遊戲才能評分'); return; }
    const { gid, k, v } = el.dataset;
    if (gid === me) { toast('不能評自己的禮物'); return; }
    if (!L.isVoter(S, me)) { toast('沒有參加交換禮物的人不能評分，一起看就好'); return; }
    if (!L.canRate(S, me, gid)) { toast('評分沒有開放'); return; }
    const was = L.rateComplete(S.ratings?.[me]?.[gid]);
    save({ [`ratings/${me}/${gid}/${k}`]: Number(v) });
    if (!was && L.rateComplete({ ...(S.ratings?.[me]?.[gid] || {}), [k]: Number(v) })) toast(`✓ 已評 ${S.players[gid]?.name || ''} 的禮物`);
  },
  'rate-edit'(el) { ktvEditing.add(el.dataset.gid); render(); },
  'rate-done'(el) { ktvEditing.delete(el.dataset.gid); render(); },
  'gift-edit'() { giftEditing = true; render(); },
  'gift-for-pick'(el) {
    giftForPid = el.dataset.pid;
    openDetails.add('gift-for'); openDetails.delete('!gift-for');
    render(true);
    const inp = $view.querySelector('form[data-form=gift-for] input[name=name]');
    inp?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    inp?.focus({ preventScroll: true });
  },
  'gift-edit-cancel'() { giftEditing = false; render(); },
  async pick(el) {
    const me = getMe();
    const g = el.dataset.g;
    const chk = L.canPick(S, me, g);
    if (!chk.ok) { toast(chk.why); return; }
    const gift = S.gifts[g];
    if (!(await ask(`選 #${gift.no}「${gift.name}」？\n選了就不能換喔！`, '就選這份'))) return;
    if (!L.canPick(S, me, g).ok) { toast('這份剛剛被挑走了'); return; }
    await save(pickUpdates(me, g, false));
  },
  async 'pick-open'() {
    const order = L.pickOrderOf(S);
    if (order.length < 2) { toast('至少要 2 份登記好的禮物'); return; }
    const miss = L.ktvInfo(S).gifts.filter((id) => !L.hasGift(S, id));
    if (!(await ask(`開始挑禮物？\n依白天總排名輪流：挑一份 → 當場拆開、大家評分 → 下一位。${S.players[order[0]].name} 第一個挑。${miss.length ? `\n${miss.map((id) => S.players[id].name).join('、')} 還沒登記，不會參加挑禮物。` : ''}\n開始後就不能修改禮物登記。`, '開始挑禮物'))) return;
    giftEditing = false;
    save({ 'ktv/status': 'pick', 'ktv/phase': 'choose', 'ktv/pickOrder': order, 'ktv/pickAt': Date.now(), picks: null, 'ktv/focus': null });
  },
  async 'pick-for'(el) {
    const pi = L.pickInfo(S);
    if (!pi.next) return;
    const chosen = el?.dataset?.g;
    const g = chosen || L.randomPick(S, pi.next);
    if (!g || !L.canPick(S, pi.next, g).ok) { toast(chosen ? L.canPick(S, pi.next, g).why : '沒有可以挑的禮物'); return; }
    const gift = S.gifts[g];
    if (!(await ask(chosen ? `幫 ${S.players[pi.next].name} 選 #${gift.no}「${gift.name}」？` : `幫 ${S.players[pi.next].name} 隨機挑一份？`, chosen ? '就選這份' : '隨機挑'))) return;
    await save(pickUpdates(pi.next, g, true));
  },
  'pick-next'() { save({ 'ktv/phase': 'choose', 'ktv/focus': null }); },
  async 'pick-undo'() {
    const pi = L.pickInfo(S);
    const last = Object.entries(pi.picks).sort((a, b) => (b[1].at || 0) - (a[1].at || 0))[0];
    if (!last) return;
    if (!(await ask(`取消 ${S.players[last[0]].name} 挑的 #${S.gifts[last[1].g]?.no}？他要重新挑。`, '取消這一個'))) return;
    save({ [`picks/${last[0]}`]: null, 'ktv/phase': 'choose', 'ktv/focus': null });
  },
  async 'pick-cancel'() {
    if (!(await ask('回到登記禮物？已經挑的結果會清掉。', '回到登記', true))) return;
    save({ 'ktv/status': 'closed', 'ktv/phase': null, 'ktv/focus': null, 'ktv/pickOrder': null, picks: null });
  },
  async 'ktv-open'() {
    if (!(await ask('開放 KTV 評分？\n大家的手機會跳提醒，開始幫每份禮物打星星。', '開放評分'))) return;
    save({ 'ktv/status': 'open', 'ktv/openedAt': Date.now(), 'ktv/revealAt': null, 'ktv/hostPick': null, 'ktv/vicePick': null });
  },
  'ktv-focus'(el) { save({ 'ktv/focus': el.dataset.pid }); },
  'ktv-next'() {
    const ki = L.ktvInfo(S);
    const i = ki.focus ? ki.gifts.indexOf(ki.focus) + 1 : 0;
    if (i >= ki.gifts.length) { toast('已經是最後一份了'); return; }
    save({ 'ktv/focus': ki.gifts[i] });
  },
  'ktv-nudge'() {
    const ids = L.unratedVoters(S).map((x) => x.v);
    if (!ids.length) { toast('大家都評完了'); return; }
    save({ 'ktv/nudge': { at: Date.now(), ids } }).then((ok) => ok && toast(`📣 已提醒 ${ids.length} 人：${ids.map((id) => S.players[id].name).join('、')}`));
  },
  async 'ktv-reveal'() {
    const ki = L.ktvInfo(S);
    const left = L.unratedVoters(S);
    const res = L.ktvResults(S);
    const warn = [left.length ? `還有 ${left.length} 人沒評完：${left.map((x) => `${S.players[x.v].name}（差 ${x.left} 份）`).join('、')}` : '', res.unscored.length ? `${res.unscored.map((id) => S.players[id].name).join('、')} 的禮物沒有人評分，不會列入排名。` : ''].filter(Boolean).join('\n');
    if (!(await ask(`揭曉 2027 總召、副召？\n${warn ? warn + '\n' : ''}揭曉後大家就不能再評分（可以重新開放）。`, '🥁 揭曉'))) return;
    save({ 'ktv/status': 'revealed', 'ktv/revealAt': Date.now() + L.REVEAL_MS, 'ktv/focus': null, 'ktv/phase': null });
  },
  async 'ktv-reopen'() {
    if (!(await ask('重新開放評分？大家可以再修改評分，之後要再揭曉一次。', '重新開放'))) return;
    save({ 'ktv/status': 'open', 'ktv/revealAt': null });
  },
  'ktv-host'(el) { save({ 'ktv/hostPick': el.dataset.pid, 'ktv/vicePick': null }); },
  'ktv-vice'(el) { save({ 'ktv/vicePick': el.dataset.pid }); },
  async 'ktv-reset'() {
    if (!(await ask('清除挑禮物結果和所有人的評分？會回到「登記禮物」階段（禮物登記和扣分會保留）。', '清除', true))) return;
    ktvEditing.clear();
    save({ ktv: null, ratings: null, picks: null });
    toast('已清除');
  },
  'draw-me'() {
    const me = getMe();
    if (!L.canDraw(S, me)) { toast('還沒輪到你'); return; }
    lastDrawSeen = me;
    save(drawUpdates(me)).then((ok) => ok && toast('抽好了！'));
  },
  async 'draw-for'(el) {
    const pid = el.dataset.pid;
    if (!L.canDraw(S, pid)) { toast('現在不是輪到他'); return; }
    if (!(await ask(`幫「${S.players[pid]?.name}」代抽？`, '代抽'))) return;
    save(drawUpdates(pid));
  },
  async 'draw-open'() {
    const r = L.openDrawUpdates(S);
    if (r.error) { toast(r.error); return; }
    if (!(await ask(`開始抽卡？將依目前總排名凍結 ${r.updates.draw.order.length} 人的抽卡順序和特權。`, '開始'))) return;
    save(r.updates).then((ok) => ok && toast('抽卡開始！'));
  },
  async 'draw-close'() {
    const di = L.drawInfo(S);
    if (!(await ask(di.allDone ? '結束抽卡？第 1 名還沒用的特權就不能用了。' : `還有 ${di.order.length - di.done} 人沒抽，確定結束？`, '結束'))) return;
    save({ 'draw/status': 'done' });
  },
  'draw-reopen'() {
    // 重新開放：輪到的人重新給 2 分鐘、第 1 名特權重新給 5 分鐘
    save({ 'draw/status': 'open', 'draw/endReason': null, 'draw/allDoneAt': L.drawInfo(S).allDone ? Date.now() : null, 'draw/turnAt': Date.now() });
  },
  async 'draw-reset'() {
    if (await ask('重置抽卡？所有人抽到的卡和特權使用紀錄都會清空，卡片放回牌堆。', '重置', true)) save({ draw: null, draws: null });
  },
  'crown-skip'(el) {
    const di = L.drawInfo(S);
    const cid = di.order.find((id) => di.privs[id] === 'crown');
    if (!(isAdmin() || getMe() === cid) || !crownOpen(di) || di.crown[el.dataset.k]) { toast('現在不能使用'); return; }
    save(crownUpdates(el.dataset.k, { skipped: true, at: Date.now() }));
  },
  'tb-up'(el) {
    // 點到的人排到同分群組的最前面（比目前所有手動分數都高）
    const max = Math.max(0, ...Object.values(S.tiebreak || {}).map(Number));
    save({ [`tiebreak/${el.dataset.pid}`]: max + 1 });
  },
  async 'tb-clear'() {
    if (await ask('清除所有手動決定的同分順序？', '清除')) save({ tiebreak: null });
  },
  logout() { setAdmin(false); toast('已登出關主'); render(true); },
};

const FORMS = {
  'gift-reg'(fd) {
    const me = getMe();
    if (!me) { toast('先加入遊戲'); return; }
    if (!giftRegOpen()) { toast('抽完任務卡、買好禮物之後才能登記'); return; }
    if (L.ktvInfo(S).status !== 'closed') { toast('已經開始挑禮物，不能修改'); return; }
    giftUpdate(me, fd);
    giftEditing = false;
  },
  'gift-for'(fd) { giftUpdate(String(fd.get('pid')), fd, true); },
  async join(fd) {
    if (isAdmin()) { toast('關主不能加入遊戲；請先登出關主，或用另一個分頁'); return; }
    const name = cleanName(fd.get('name'));
    if (!name) { toast('請輸入名字'); return; }
    const after = tab === 'me' ? 'home' : tab;
    const exist = L.players(S).find((p) => p.name === name);
    if (exist) {
      if (!exist.code) {
        // 關主先新增的名字（還沒有接回碼）：第一次認領時產生
        if (!(await ask(`名單上已經有「${name}」，這是你嗎？`, '是我'))) return;
        const c = genCode();
        setMyCode(c);
        setMe(exist.id);
        save({ [`players/${exist.id}/code`]: c });
        toast(`歡迎，${name}！你的接回碼是 ${c}（在「我的」頁看得到）`);
        go(after);
        return;
      }
      const raw = await ask(`名單上已經有「${name}」。\n如果是你，請輸入你的 4 位數接回碼。\n（在你原本手機的「我的」頁；忘記了請找關主）`, '接回', false, true);
      if (raw === false) return;
      const c = String(raw).replace(/\D/g, '');
      if (c.length !== 4) { toast('接回碼是 4 位數字'); return; }
      // 看得到碼（草稿模式）就直接比對；正式版由後端檢查
      const ok = typeof exist.code === 'string' ? exist.code === c
        : await store.claim(exist.id, c).catch((e) => { toast(e.message); return null; });
      if (ok === null) return;
      if (!ok) { toast('接回碼不對，請再確認，或找關主'); return; }
      setMyCode(c);
      setMe(exist.id);
      toast(`歡迎回來，${name}！`);
      go(after);
      return;
    }
    if (!joinOpen()) { toast('報名已截止，請找關主幫你加入'); return; }
    const id = uid();
    const code = genCode();
    setMyCode(code);
    setMe(id); // 先記住身分，資料寫入後畫面就會直接顯示已加入
    await save({ [`players/${id}`]: { name, ...L.roleFields(String(fd.get('role') || 'member')), self: true, createdAt: Date.now(), code } });
    toast(`${name}，歡迎加入！你的接回碼是 ${code}（在「我的」頁看得到）`);
    go(after);
  },
  rename(fd) {
    const id = getMe();
    if (!id) return;
    const name = cleanName(fd.get('name'));
    if (!name) { toast('請輸入名字'); return; }
    if (L.players(S).some((p) => p.name === name && p.id !== id)) { toast('這個名字已經有人用了'); return; }
    document.activeElement?.blur();
    const f = L.roleFields(String(fd.get('role') || 'member'));
    save({ [`players/${id}/name`]: name, [`players/${id}/partner`]: f.partner, [`players/${id}/exchange`]: f.exchange })
      .then((ok) => ok && toast('已更新'));
  },
  'sim-time'(fd) {
    const v = String(fd.get('now') || '');
    if (!v) { toast('請選擇日期時間'); return; }
    try { sessionStorage.setItem('xmas2026:now', v); } catch {}
    applySimTime(v);
    toast('已套用模擬時間');
    render(true);
  },
  async login(fd) {
    const pin = String(fd.get('pin'));
    let ok;
    try { ok = store.kind === 'remote' ? await store.login(pin) : pin === String(L.meta(S).pin); } catch (e) { toast('連線失敗：' + e.message); return; }
    if (ok) {
      const was = getMe();
      setAdmin(true);
      if (was) setMe(null); // 關主不會同時是玩家
      toast(was ? `關主模式已開啟（這個分頁不再是玩家「${S.players[was]?.name || ''}」）` : '關主模式已開啟');
      render(true);
      if (store.kind === 'remote') seedRemote().catch((e) => toast('初始化失敗：' + e.message));
    } else {
      toast('PIN 錯誤');
    }
  },
  'add-players'(fd, form) {
    const existing = new Set(L.players(S).map((p) => p.name));
    const names = String(fd.get('names') || '').split(/[\n,，、]/).map((s) => s.trim()).filter(Boolean);
    const role = L.ROLES[String(fd.get('role'))] ? String(fd.get('role')) : 'member';
    const u = {};
    let added = 0;
    const t = Date.now();
    for (const name of names) {
      if (existing.has(name)) continue;
      existing.add(name);
      u[`players/${uid()}`] = { name: name.slice(0, 20), ...L.roleFields(role), createdAt: t + added };
      added++;
    }
    if (!added) { toast('沒有新的名字（可能重複了）'); return; }
    form.reset();
    save(u).then((ok) => ok && toast(`新增了 ${added} 位（${L.ROLES[role].label.replace(/^我是/, '')}）`));
  },
  'game-info'(fd, form) {
    const gid = form.dataset.gid;
    const info = {};
    for (const k of ['name', 'icon', 'tagline', 'rules', 'props', 'scoring', 'unit', 'better', 'mode', 'groupSize', 'groupPoints', 'scope', 'groupBonus', 'caller']) {
      info[k] = String(fd.get(k) ?? '').trim();
    }
    save({ [`gameInfo/${gid}`]: info }).then((ok) => ok && toast('遊戲內容已儲存'));
    form.querySelector('button')?.blur();
  },
  'add-cards'(fd, form) {
    const deck = form.dataset.deck;
    const have = L.deckCards(S, deck);
    const seen = new Set(have.map((c) => c.text));
    let order = Math.max(0, ...have.map((c) => c.order || 0));
    const u = {};
    let added = 0;
    for (const c of L.parseCards(fd.get('cards'), deck === 'channel' || deck === 'limit')) {
      if (seen.has(c.text)) continue;
      seen.add(c.text);
      u[`cards/${deck}/c${Date.now().toString(36)}${added}`] = { ...c, order: ++order };
      added++;
    }
    if (!added) { toast('沒有新的卡片（可能重複了）'); return; }
    form.reset();
    save(u).then((ok) => ok && toast(`新增了 ${added} 張`));
  },
  'crown-redraw'(fd) {
    const di = L.drawInfo(S);
    const cid = di.order.find((id) => di.privs[id] === 'crown');
    if (!(isAdmin() || getMe() === cid) || !crownOpen(di) || di.crown.redraw) { toast('現在不能使用'); return; }
    const target = String(fd.get('target'));
    const slot = String(fd.get('slot'));
    const t = L.slotsOf(di.draws[target]).find((x) => x.slot === slot);
    if (!t) { toast('對方沒有這張卡，換一張選'); return; }
    const self = target === cid;
    const note = self ? `👑 你用第 1 名特權換掉了${t.label}` : `👑 第 1 名 ${S.players[cid].name} 讓你重抽了${t.label}`;
    const d = L.redraw(S, target, slot, note);
    if (!d) { toast('牌堆沒有可以換的卡了'); return; }
    const text = self ? `換掉自己的${t.label}` : `指定 ${S.players[target].name} 重抽${t.label}`;
    save({ [`draws/${target}`]: d, ...crownUpdates('redraw', { target, slot, text, at: Date.now() }) }).then((ok) => ok && toast(text));
  },
  'crown-gift'(fd) {
    const di = L.drawInfo(S);
    const cid = di.order.find((id) => di.privs[id] === 'crown');
    if (!(isAdmin() || getMe() === cid) || !crownOpen(di) || di.crown.gift) { toast('現在不能使用'); return; }
    const target = String(fd.get('target'));
    if (target === cid || !di.draws[target]) { toast('請選一位玩家'); return; }
    const d = structuredClone(di.draws[target]);
    const card = L.pickCard(S, 'limit', { avoid: (d.limits || []).map((c) => c.text) });
    if (!card) { toast(`牌堆沒有可以送給 ${S.players[target].name} 的限制卡了`); return; }
    d.limits = [...(d.limits || []), { id: card.id, text: card.text, note: card.note || '' }];
    d.notes = [...(d.notes || []), `👑 第 1 名 ${S.players[cid].name} 送你一張限制卡`];
    const text = `🎲 隨機送「${card.text}」給 ${S.players[target].name}`;
    save({ [`draws/${target}`]: d, ...crownUpdates('gift', { target, card: card.id, text, at: Date.now() }) }).then((ok) => ok && toast(text));
  },
  async 'gen-calls'(fd, form) {
    const gid = form.dataset.gid;
    if (S.calls?.[gid]?.list?.length && !(await ask('重新產生喊法清單？已經比過的組會跟後面的組用不同清單。', '重新產生'))) return;
    const level = Number(fd.get('level')) || 2;
    save({ [`calls/${gid}`]: { list: L.makeCalls(Number(fd.get('count')), level), level, traps: level >= 3, at: Date.now() } })
      .then((ok) => ok && toast('喊法清單已產生'));
  },
  'change-pin'(fd, form) {
    const pin = String(fd.get('pin') || '').trim();
    if (pin.length < 4) { toast('PIN 至少 4 碼'); return; }
    form.reset();
    save({ 'meta/pin': pin }).then((ok) => { if (!ok) return; store.setPin?.(pin); toast('PIN 已更新'); });
  },
};

const CHANGES = {
  'gift-for-sel'(el) { giftForPid = el.value; render(true); },
  'player-role'(el) {
    const { pid } = el.dataset;
    const r = el.value;
    if (!S.players?.[pid] || !L.ROLES[r]) return;
    const f = L.roleFields(r);
    save({ [`players/${pid}/partner`]: f.partner, [`players/${pid}/exchange`]: f.exchange });
    toast(`${S.players[pid].name} → ${ROLE_SHORT[r]}${L.drawInfo(S).status !== 'closed' ? '（抽卡已開始，抽卡名單不會跟著變）' : ''}`);
  },
  penalty(el) {
    const { pid, f } = el.dataset;
    const v = f === 'pts' ? (el.value === '' ? null : Math.abs(Number(el.value)) || null) : (el.value.trim() || null);
    save({ [`penalty/${pid}/${f}`]: v });
  },
  group(el) {
    el.blur();
    const { gid, pid } = el.dataset;
    const val = el.value ? Number(el.value) : null;
    if (L.isGM(pid)) {
      // 手動移動或移除關主補位
      save({ [`groups/${gid}/${pid}`]: val, ...(val ? {} : { [`results/${gid}/${pid}`]: null }) });
      return;
    }
    // 移動玩家後，自動重新補齊各組的關主
    const map = { ...(S.groups?.[gid] || {}) };
    if (val) map[pid] = val; else delete map[pid];
    save({ [`groups/${gid}/${pid}`]: val, ...L.refillGM(S, gid, map) });
  },
  'join-open'(el) {
    el.blur();
    save({ 'meta/joinOpen': el.checked }).then((ok) => ok && toast(el.checked ? '已開放報名' : '報名已截止'));
  },
  result(el) {
    const v = el.value.trim();
    const n = Number(v);
    if (v !== '' && !Number.isFinite(n)) { toast('請輸入數字'); return; }
    save({ [`results/${el.dataset.gid}/${el.dataset.pid}`]: v === '' ? null : n });
  },
};

// 只有關主能做的事：登記成績、分組、開放遊戲、編輯內容、管理名單…
// 玩家能寫入的只有「加入」和「修改自己的名字／身分」
// ⚠️ 這是前端的防呆；正式版要由 Apps Script 驗證關主 PIN 才接受寫入
// 測試工具：過了測試期限就不能用
const TEST_ONLY = new Set(['random-results', 'clear-all-results', 'clear-players', 'reset-all', 'sim-clear', 'sim-ktv', 'sim-time']);
const ADMIN_ONLY = new Set([
  'status', 'random-groups', 'clear-groups', 'rename-player', 'draw-redo', 'clear-results', 'del-player', 'reset-code', 'random-results', 'clear-all-results',
  'clear-players', 'reset-all', 'sim-clear', 'sim-ktv', 'logout', 'toggle-regroup',
  'result', 'group', 'join-open',
  'add-players', 'game-info', 'change-pin', 'sim-time',
  'del-card', 'add-cards', 'reset-cards', 'reset-progress', 'tb-up', 'tb-clear', 'gen-calls',
  'draw-for', 'draw-open', 'draw-close', 'draw-reopen', 'draw-reset',
  'player-role', 'pick-open', 'pick-for', 'pick-undo', 'pick-cancel', 'gift-for', 'gift-for-sel', 'gift-for-pick',
  'ktv-open', 'ktv-nudge', 'ktv-focus', 'ktv-next', 'ktv-reveal', 'ktv-reopen', 'ktv-host', 'ktv-vice', 'ktv-reset', 'penalty',
]);
function allowed(name) {
  if (TEST_ONLY.has(name) && !testMode()) { toast('測試工具已關閉（活動當天自動隱藏）'); return false; }
  if (!ADMIN_ONLY.has(name) || isAdmin()) return true;
  toast('只有關主可以操作');
  return false;
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const fn = ACTIONS[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  if (allowed(el.dataset.act)) fn(el);
});
document.addEventListener('submit', (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  if (allowed(form.dataset.form)) FORMS[form.dataset.form]?.(new FormData(form), form);
});
// 離開輸入框時會先觸發 change（這一刻焦點暫時在 body）：先不要重畫，
// 否則使用者剛點的下一格會被換掉，打的字就不見了。等焦點落定再決定要不要重畫。
document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (!el || !allowed(el.dataset.change)) return;
  inChange = true;
  try { CHANGES[el.dataset.change]?.(el); } finally { inChange = false; }
  setTimeout(() => { if (pending) render(); }, 0);
});
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.dataset.key) return;
  const k = d.dataset.key;
  if (d.open) { openDetails.add(k); openDetails.delete('!' + k); } else { openDetails.delete(k); openDetails.add('!' + k); }
}, true);
document.addEventListener('focusout', () => setTimeout(() => { if (pending) render(); }, 0));
// 按下去到放開之間不重畫（電腦上：按下時輸入框失焦→重畫→放開時按鈕已經換掉，點擊就不算數）
document.addEventListener('pointerdown', () => { pressing = true; }, true);
const release = () => { pressing = false; setTimeout(() => { if (pending) render(); }, 0); };
document.addEventListener('pointerup', release, true);
document.addEventListener('pointercancel', release, true);
// 關主登記成績：按鍵盤的「下一個」直接跳到下一格
document.addEventListener('keydown', (e) => {
  const el = e.target;
  if (e.key !== 'Enter' || !el.matches?.('input[data-change="result"]')) return;
  e.preventDefault();
  const sel = 'input[data-change="result"]';
  const nx = [...document.querySelectorAll(sel)][[...document.querySelectorAll(sel)].indexOf(el) + 1];
  const key = nx && `${sel}[data-gid="${nx.dataset.gid}"][data-pid="${CSS.escape(nx.dataset.pid)}"]`;
  // 先離開這格（存檔、畫面可能重新繪製），再到新畫面裡找下一格
  el.blur();
  if (key) document.querySelector(key)?.focus();
});
window.addEventListener('hashchange', () => { const id = location.hash.slice(1); if (id !== tab) go(id); });

// ── 啟動 ─────────────────────────────────────────
async function seedIfEmpty() {
  if (store.kind === 'remote') return seedRemote();
  // 卡池是公開資料：只在第一次寫入草稿，之後由關主維護
  if (!S.meta?.cardsSeeded) await store.update({ ...L.cardSeedUpdates(SEED_CARDS), 'meta/cardsSeeded': true, 'meta/cardsVersion': CARDS_VERSION });
  else if (S.meta.cardsVersion !== CARDS_VERSION) await store.update({ ...L.cardTopUpUpdates(S, SEED_CARDS), 'meta/cardsVersion': CARDS_VERSION });
  const { SEED_VERSION, SEED_PLAYERS, SEED_GAME_INFO } = await import('./seed.js?v=20261212a');
  if (S.meta?.seeded) {
    // 草稿期間：範例遊戲內容有新版本時，只更新遊戲內容，保留參加者與成績
    if (S.meta.seedVersion === SEED_VERSION) return;
    const u = { 'meta/seedVersion': SEED_VERSION };
    for (const [gid, info] of Object.entries(SEED_GAME_INFO)) u[`gameInfo/${gid}`] = info;
    await store.update(u);
    return;
  }
  const t = Date.now();
  const u = { 'meta/seeded': true, 'meta/seedVersion': SEED_VERSION };
  SEED_PLAYERS.forEach((name, i) => { u[`players/p${i + 1}`] = { name, createdAt: t + i }; });
  for (const [gid, info] of Object.entries(SEED_GAME_INFO)) u[`gameInfo/${gid}`] = info;
  await store.update(u);
}

// 正式版：關主第一次登入時，寫入卡池和小遊戲內容（不寫範例玩家）
// 小遊戲內容來自 seed.js：寫入一次之後就可以把 seed.js 從網站上刪掉，避免被偷看
async function seedRemote() {
  if (!isAdmin()) return;
  const u = {};
  if (!S.meta?.cardsSeeded) Object.assign(u, L.cardSeedUpdates(SEED_CARDS), { 'meta/cardsSeeded': true, 'meta/cardsVersion': CARDS_VERSION });
  else if (S.meta.cardsVersion !== CARDS_VERSION) Object.assign(u, L.cardTopUpUpdates(S, SEED_CARDS), { 'meta/cardsVersion': CARDS_VERSION });
  if (!S.meta?.seeded) {
    try {
      const { SEED_VERSION, SEED_GAME_INFO } = await import('./seed.js?v=20261212a');
      for (const [gid, info] of Object.entries(SEED_GAME_INFO)) if (!S.gameInfo?.[gid]) u[`gameInfo/${gid}`] = info;
      Object.assign(u, { 'meta/seeded': true, 'meta/seedVersion': SEED_VERSION });
    } catch { /* seed.js 已經刪掉了：遊戲內容請在關主區編輯 */ }
  }
  if (Object.keys(u).length) await store.update(u);
}

let myNotes = -1;
let prevDrawStatus = null;
let prevMyTurn = false;
let prevCrownTurn = false;
let firstState = true;
let prevKtv = 'closed';
let prevMyPick = false;
let prevFocus = null;
let prevNudge = 0;
let sharedSim = '';
function onState(next) {
  S = next || {};
  // 測試工具設定的「全部分頁共用模擬時間」；分頁自己設的模擬時間優先
  let own = '';
  try { own = sessionStorage.getItem('xmas2026:now') || ''; } catch { /* 無痕模式 */ }
  if (!own && (S.meta?.simNow || '') !== sharedSim) { sharedSim = S.meta?.simNow || ''; applySimTime(sharedSim); }
  if (isAdmin() && getMe()) setMe(null); // 關主和玩家分開：舊的分頁如果兩個都有，只留關主
  checkIdentity();
  fixGiftNos();
  const me = getMe();
  // 自己的禮物編號被改了（重複時關主自動換號）→ 提醒改禮物上的號碼
  const myNo = (me && S.gifts?.[me]?.no) || null;
  if (!firstState && myNo && prevMyGiftNo && myNo !== prevMyGiftNo) alertMe(`🔢 你的禮物編號改成 #${myNo} 了，請把禮物上寫的號碼改掉`);
  prevMyGiftNo = myNo;
  const di = L.drawInfo(S);
  const inOrder = !!me && di.order.includes(me);
  // 抽卡相關提醒（第一次載入不叫，避免一打開網頁就響）
  const myTurn = !!me && di.status === 'open' && L.canDraw(S, me);
  const crownTurn = !!me && crownOpen(di) && di.crownId === me && !di.crownDone;
  const n = me ? (S.draws?.[me]?.notes || []).length : 0;
  const ds = di.status || 'closed';
  if (!firstState) {
    if (myTurn && !prevMyTurn) alertMe('🎴 輪到你抽卡了！');
    else if (crownTurn && !prevCrownTurn) alertMe('👑 大家都抽完了，快用你的特權！');
    else if (myNotes >= 0 && n > myNotes) alertMe(S.draws[me].notes[n - 1]);
    else if (prevDrawStatus === 'closed' && ds === 'open' && inOrder) alertMe('🎴 抽卡開始了！', false);
    else if (prevDrawStatus === 'open' && ds === 'done') alertMe('🏁 抽卡結束！', false);
  }
  prevMyTurn = myTurn; prevCrownTurn = crownTurn; myNotes = n; prevDrawStatus = ds;
  // KTV 評分提醒
  const ki = L.ktvInfo(S);
  if (!firstState) {
    const myPick = ki.status === 'pick' && !!me && L.pickInfo(S).next === me && S.ktv?.phase !== 'rate';
    if (myPick && !prevMyPick) alertMe('🎁 輪到你挑禮物了！');
    else if (prevKtv === 'closed' && ki.status === 'pick') alertMe('🎁 開始挑禮物！', !!me && L.pickInfo(S).order.includes(me));
    else if (prevKtv === 'pick' && ki.status === 'open') alertMe('🎉 禮物挑完了！開始拆禮物＋評分');
    else if (prevKtv === 'closed' && ki.status === 'open') alertMe('⭐ 開始幫禮物評分！');
    else if (prevKtv !== 'revealed' && ki.status === 'revealed') alertMe('🥁 2027 總召、副召揭曉！');
    else if (ki.status === 'open' && ki.focus && ki.focus !== prevFocus) alertMe(`📣 現在展示：${S.players[ki.focus].name} 的禮物`, false);
    else if (ki.status === 'pick' && ki.focus && ki.focus !== prevFocus) {
      const g = S.gifts?.[ki.focus];
      const who = ki.receiver[ki.focus];
      alertMe(ki.focus === me ? `📦 ${S.players[who]?.name || ''} 挑了你的禮物！`
        : who === me ? `📦 你挑了 #${g?.no ?? ''} ${g?.name || ''}，拆開來看看！`
        : `📦 ${S.players[who]?.name || ''} 挑了 #${g?.no ?? ''} ${g?.name || ''}，快來評分！`, ki.focus !== me && who !== me);
    }
  }
  const nudge = S.ktv?.nudge;
  if (!firstState && nudge?.at && nudge.at !== prevNudge && me && (nudge.ids || []).includes(me) && ki.status !== 'revealed') {
    const left = L.rateProgress(S, me).left;
    if (left) alertMe(`⭐ 關主在催囉！你還有 ${left} 份禮物沒評分`, true);
  }
  prevNudge = nudge?.at || 0;
  if (ki.status !== 'revealed') revealWas = false;
  prevKtv = ki.status; prevFocus = ki.focus;
  prevMyPick = ki.status === 'pick' && !!me && L.pickInfo(S).next === me && S.ktv?.phase !== 'rate';
  if (!myTurn && !crownTurn && !document.hidden) stopFlash();
  syncWake();
  for (const g of GAMES) {
    const st = L.gameStatus(S, g.id);
    if (prevStatus[g.id] === 'locked' && st === 'open') {
      alertMe(`${L.gameInfo(S, g.id).icon || '🎮'} ${g.label}開放了！`, false);
    }
    prevStatus[g.id] = st;
  }
  firstState = false;
  render();
}

// 指引條要貼在 header 下面：header 高度會因瀏海（safe area）而不同
function syncHeadH() {
  const h = document.querySelector('.top')?.offsetHeight;
  if (h) document.documentElement.style.setProperty('--head-h', h + 'px');
}
window.addEventListener('resize', syncHeadH);

async function init() {
  syncHeadH();
  tab = VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : 'home';
  try {
    store = await createStore();
  } catch (e) {
    $view.innerHTML = `<section class="card"><h2>無法載入資料</h2><p>${esc(e.message)}</p></section>`;
    return;
  }
  store.subscribe(onState);
  // 這台裝置記的關主 PIN 不對了（例如在別的手機改過）→ 登出關主，免得看到的是玩家版資料還以為是關主
  if (store.kind === 'remote' && isAdmin()) {
    const ok = await store.checkAdmin().catch(() => true); // 連不上就先不動
    if (!ok) { setAdmin(false); render(true); toast('關主 PIN 已經變更，請重新登入關主'); }
  }
  await seedIfEmpty();
  setInterval(tick, 1000);
}

init();
