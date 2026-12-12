// 純計算：排名、積分（不碰畫面）
import { GAMES, DEFAULT_PIN, PRIVILEGE } from './config.js?v=20261212a';
import { CONFLICTS } from './cards.js?v=20261212a';

const entries = (o) => Object.entries(o || {});
const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

export function meta(s) {
  return { pin: DEFAULT_PIN, ...(s.meta || {}) };
}

export function players(s) {
  return entries(s.players)
    .map(([id, p]) => ({ id, ...p }))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.name).localeCompare(b.name));
}

/** 玩小遊戲的人：參加交換禮物的人（一般參加者＋攜伴交換）；不交換禮物的朋友不玩、不計分、不上排名 */
export function gamers(s) {
  return players(s).filter(inExchange);
}

/** locked = 未開放、open = 進行中、done = 已結束 */
export function gameStatus(s, gid) {
  return s.games?.[gid]?.status || 'locked';
}

export function gameInfo(s, gid) {
  return s.gameInfo?.[gid] || {};
}

/** 計分方式：rank = 全體排名；group = 分組賽，組內名次換積分 */
export function scoringOf(info) {
  if (info?.mode !== 'group') return { mode: 'rank' };
  return {
    mode: 'group',
    size: Math.max(2, Math.round(Number(info.groupSize)) || 3),
    points: parsePoints(info.groupPoints),
    scope: info.scope === 'group' ? 'group' : 'all', // all = 分組比賽、全場排名給分；group = 組內名次給分
    // 全場排名時的組內加分（例：3,2,1 → 組內冠軍 +3、第二 +2、第三 +1）；空白 = 不加分
    bonus: String(info.groupBonus ?? '').trim() ? parsePoints(info.groupBonus) : [],
  };
}
export function parsePoints(v) {
  const arr = String(v ?? '').split(/[,，、\s]+/).filter(Boolean).map(Number).filter(Number.isFinite);
  return arr.length ? arr : [5, 3, 1];
}

/** 分組人數：盡量每組 size 人，多出來的拆成 size−1 人的組（例：10 人 → 3,3,2,2） */
export function groupSizes(n, size) {
  if (n <= 0) return [];
  if (n <= size) return [n];
  const g = Math.ceil(n / size);
  const d = g * size - n;
  return Array.from({ length: g }, (_, i) => (i < g - d ? size : size - 1));
}

export function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ── 關主補位 ──────────────────────────────────
// 人數不足的組自動補上「關主」：關主的成績會算進組內排名，但關主本身不拿分、不進總排名
export const GM = '__gm';
export const isGM = (id) => String(id).startsWith(GM);
let gmSeq = 0;
const gmKey = () => `${GM}${Date.now().toString(36)}${(gmSeq++).toString(36)}`;

/**
 * 依分組結果補齊關主 → 回傳要寫入的 updates
 * 保留還需要的補位（連同成績），多的刪掉，不夠的新增
 */
export function refillGM(s, gid, map) {
  const size = scoringOf(gameInfo(s, gid)).size || 3;
  const count = {};
  const gms = {};
  for (const [id, no] of Object.entries(map || {})) {
    if (!(Number(no) > 0)) continue;
    if (isGM(id)) (gms[no] ||= []).push(id);
    else count[no] = (count[no] || 0) + 1;
  }
  const u = {};
  const nos = new Set([...Object.keys(count), ...Object.keys(gms)].map(Number));
  for (const no of nos) {
    const need = count[no] ? Math.max(0, size - count[no]) : 0; // 只剩關主的組 → 移除
    const have = gms[no] || [];
    have.slice(need).forEach((id) => { u[`groups/${gid}/${id}`] = null; u[`results/${gid}/${id}`] = null; });
    for (let i = have.length; i < need; i++) u[`groups/${gid}/${gmKey()}`] = no;
  }
  return u;
}

/** 隨機分組 → 要寫入的 updates（玩家分組＋自動補關主，清掉舊的補位成績） */
export function randomGroupUpdates(s, gid) {
  const size = scoringOf(gameInfo(s, gid)).size || 3;
  const ids = shuffle(gamers(s).map((p) => p.id));
  const map = {};
  let i = 0;
  groupSizes(ids.length, size).forEach((n, gi) => {
    for (let k = 0; k < n; k++) map[ids[i++]] = gi + 1;
  });
  const u = {};
  for (const id of Object.keys(s.results?.[gid] || {})) if (isGM(id)) u[`results/${gid}/${id}`] = null;
  const fill = refillGM(s, gid, map);
  for (const [path, no] of Object.entries(fill)) if (no) map[path.split('/').pop()] = no;
  u[`groups/${gid}`] = map;
  return u;
}

function rankBy(list, better) {
  list.sort((a, b) => (better === 'high' ? b.result - a.result : a.result - b.result));
  let rank = 0;
  let prev;
  list.forEach((p, i) => {
    if (p.result !== prev) { rank = i + 1; prev = p.result; }
    p.rank = rank;
  });
  list.forEach((p) => { p.tied = list.filter((q) => q.rank === p.rank).length > 1; });
  return list;
}

/**
 * 單一遊戲的計分表
 * 全體排名：積分 = 參賽總人數 − 名次 + 1（同成績同名次），沒有成績的人 0 分
 * 分組賽：組內名次依序拿 points（預設 5,3,1），沒有成績的人 0 分
 */
export function gameTable(s, gid) {
  const info = gameInfo(s, gid);
  if (scoringOf(info).mode === 'group') return groupTable(s, gid, info);
  const res = s.results?.[gid] || {};
  const better = info.better === 'low' ? 'low' : 'high';
  const ps = gamers(s);
  const N = ps.length;

  const scored = ps
    .filter((p) => isNum(res[p.id]))
    .map((p) => ({ ...p, result: Number(res[p.id]) }))
    .sort((a, b) => (better === 'high' ? b.result - a.result : a.result - b.result));

  let rank = 0;
  let prev;
  scored.forEach((p, i) => {
    if (p.result !== prev) { rank = i + 1; prev = p.result; }
    p.rank = rank;
    p.points = N - rank + 1;
  });
  scored.forEach((p) => { p.tied = scored.filter((q) => q.rank === p.rank).length > 1; });

  const rest = ps
    .filter((p) => !isNum(res[p.id]))
    .map((p) => ({ ...p, result: null, rank: null, points: 0 }));

  return { mode: 'rank', rows: [...scored, ...rest], done: scored.length, total: N, better, unit: info.unit || '' };
}

function groupTable(s, gid, info) {
  const { points, scope, bonus } = scoringOf(info);
  const res = s.results?.[gid] || {};
  const grp = s.groups?.[gid] || {};
  const better = info.better === 'low' ? 'low' : 'high';
  const ps = gamers(s);
  const byNo = new Map();
  const ungrouped = [];
  for (const p of ps) {
    const no = Number(grp[p.id]);
    const row = { ...p, group: no > 0 ? no : null, result: isNum(res[p.id]) ? Number(res[p.id]) : null, rank: null, points: 0 };
    if (!row.group) { ungrouped.push(row); continue; }
    if (!byNo.has(no)) byNo.set(no, []);
    byNo.get(no).push(row);
  }
  for (const [id, v] of Object.entries(grp)) {
    const no = Number(v);
    if (!isGM(id) || !(no > 0)) continue;
    if (!byNo.has(no)) byNo.set(no, []);
    byNo.get(no).push({ id, name: '關主', gm: true, group: no, result: isNum(res[id]) ? Number(res[id]) : null, rank: null, points: null });
  }
  let groups;
  let rows;
  if (scope === 'all') {
    // 全場排名：所有玩家（不含補位關主）的成績放在一起排，積分 = 人數 − 名次 + 1
    const N = ps.length;
    const all = [...byNo.values()].flat().filter((r) => !r.gm);
    rankBy(all.filter((r) => r.result !== null).concat(ungrouped.filter((r) => r.result !== null)), better)
      .forEach((r) => { r.base = N - r.rank + 1; r.points = r.base; });
    const beats = (a, b) => (better === 'high' ? a > b : a < b);
    for (const list of byNo.values()) {
      list.forEach((r) => {
        if (r.gm) { if (!bonus.length) r.result = null; return; }
        if (r.result === null || !bonus.length) return;
        // 組內名次（補位關主的成績也算進來，只是關主不拿分）
        r.grank = 1 + list.filter((q) => q.result !== null && beats(q.result, r.result)).length;
        r.bonus = bonus[r.grank - 1] ?? 0;
        r.points = r.base + r.bonus;
      });
    }
    groups = [...byNo.keys()].sort((a, b) => a - b).map((no) => ({ no, rows: byNo.get(no) }));
    rows = [...groups.flatMap((g) => g.rows), ...ungrouped]
      .sort((a, b) => (a.gm - b.gm) || ((a.rank ?? 1e9) - (b.rank ?? 1e9)) || ((a.group ?? 1e9) - (b.group ?? 1e9)));
  } else {
    groups = [...byNo.keys()].sort((a, b) => a - b).map((no) => {
      const members = byNo.get(no);
      const scored = rankBy(members.filter((r) => r.result !== null), better);
      scored.forEach((r) => { r.points = r.gm ? null : (points[r.rank - 1] ?? 0); });
      const rest = members.filter((r) => r.result === null);
      return { no, rows: [...scored, ...rest] };
    });
    rows = [...groups.flatMap((g) => g.rows), ...ungrouped];
  }
  return {
    mode: 'group', scope, bonus, groups, ungrouped, rows, points,
    done: rows.filter((r) => !r.gm && r.result !== null).length, total: ps.length, better, unit: info.unit || '',
    gmCount: rows.filter((r) => r.gm).length,
  };
}

/**
 * 總排名：只計算已開放（進行中或已結束）的遊戲
 * 同分依序比：拿到單關第 1 名的次數 → 單關第 2 名的次數 → 關主手動決定（tiebreak）
 */
export function overall(s) {
  const ps = gamers(s);
  const per = {};
  for (const g of GAMES) {
    if (gameStatus(s, g.id) === 'locked') continue;
    per[g.id] = Object.fromEntries(gameTable(s, g.id).rows.map((r) => [r.id, r]));
  }
  const tb = s.tiebreak || {};
  const rows = ps.map((p) => {
    const byGame = {};
    let total = 0;
    let wins = 0;
    let seconds = 0;
    for (const g of GAMES) {
      const r = per[g.id]?.[p.id];
      byGame[g.id] = r ? r.points : null;
      total += r ? r.points : 0;
      if (r?.rank === 1) wins++;
      if (r?.rank === 2) seconds++;
    }
    return { ...p, byGame, total, wins, seconds, tb: Number(tb[p.id]) || 0 };
  }).sort((a, b) => compareRows(a, b) || (a.createdAt || 0) - (b.createdAt || 0));

  let rank = 0;
  rows.forEach((r, i) => {
    if (i === 0 || compareRows(rows[i - 1], r) !== 0) rank = i + 1;
    r.rank = rank;
  });
  rows.forEach((r) => {
    const same = rows.filter((q) => q.rank === r.rank);
    r.tied = same.length > 1;
    // 總分同分、但靠「第 1 名次數」等規則分出勝負 → 標示出來
    r.brokeBy = !r.tied && rows.some((q) => q !== r && q.total === r.total) ? tieReason(r, rows) : '';
  });
  return { rows, anyOpen: Object.keys(per).length > 0 };
}

/** 排序比較：負數 = a 排前面 */
export function compareRows(a, b) {
  return (b.total - a.total) || (b.wins - a.wins) || (b.seconds - a.seconds) || (b.tb - a.tb);
}
function tieReason(r, rows) {
  const same = rows.filter((q) => q !== r && q.total === r.total);
  if (same.some((q) => q.wins !== r.wins)) return 'wins';
  if (same.some((q) => q.seconds !== r.seconds)) return 'seconds';
  return 'manual';
}

/** 完全同分（連第 1、2 名次數都一樣）的組別 → 關主要手動決定 */
export function tieGroups(s) {
  const { rows, anyOpen } = overall(s);
  if (!anyOpen) return [];
  const map = new Map();
  for (const r of rows) {
    const k = `${r.total}|${r.wins}|${r.seconds}`;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return [...map.values()].filter((g) => g.length > 1);
}

// ── 參加者身分 ──────────────────────────────────
// member     一般參加者：參加交換禮物，是總召候選人
// partner-ex 攜伴/朋友，參加交換禮物，不列入總召候選
// partner    攜伴/朋友，不參加交換禮物
export const ROLES = {
  member: { label: '一般參加者', note: '玩小遊戲＋交換禮物，列入總召候選', tag: '' },
  'partner-ex': { label: '我是攜伴/朋友 參加交換禮物', note: '一樣要玩小遊戲＋交換禮物，只是不列入總召候選', tag: '攜伴・交換禮物' },
  partner: { label: '我是攜伴/朋友 不參加交換禮物', note: '不玩小遊戲、不交換禮物、不評分，一起來熱鬧就好', tag: '攜伴・不交換禮物' },
};
export function role(p) {
  if (!p?.partner) return 'member';
  return p.exchange ? 'partner-ex' : 'partner';
}
export function roleFields(r) {
  return { partner: r !== 'member', exchange: r !== 'partner' };
}
export const inExchange = (p) => role(p) !== 'partner';
export const isHostCandidate = (p) => role(p) === 'member';
/** 可以幫禮物評分的人：有參加交換禮物的人（不交換禮物的朋友只能看） */
export const isVoter = (s, id) => !!s.players?.[id] && inExchange(s.players[id]);

// ── 卡池 ────────────────────────────────────────
/** 某一疊卡，依 order 排序 */
export function deckCards(s, deckId) {
  return entries(s.cards?.[deckId])
    .map(([id, c]) => ({ id, ...c }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.text).localeCompare(b.text));
}

/** 草稿卡池 → 要寫入的 updates */
export function cardSeedUpdates(seed) {
  const u = { cards: {} };
  for (const [deckId, list] of Object.entries(seed)) {
    u.cards[deckId] = Object.fromEntries(list.map(([text, note], i) => [`${deckId}${i + 1}`, { text, note: note || '', order: i + 1 }]));
  }
  return u;
}

/** 草稿有新版本時：補上新的草稿卡、移除已從草稿拿掉的卡；關主自己新增的卡（id 以 c 開頭＋時間碼）保留 */
export function cardTopUpUpdates(s, seed) {
  const u = {};
  for (const [deckId, list] of Object.entries(seed)) {
    const want = new Set(list.map(([t]) => t));
    const fromSeed = new RegExp(`^${deckId}v?\\d+$`);
    const have = deckCards(s, deckId);
    const noteOf = new Map(list.map(([t, n]) => [t, n || '']));
    const seen = new Set();
    for (const c of have) {
      if (!fromSeed.test(c.id)) continue;
      if (!want.has(c.text) || seen.has(c.text)) { u[`cards/${deckId}/${c.id}`] = null; continue; }
      seen.add(c.text);
      if ((c.note || '') !== noteOf.get(c.text)) u[`cards/${deckId}/${c.id}/note`] = noteOf.get(c.text);
    }
    const texts = new Set(have.map((c) => c.text));
    let order = Math.max(0, ...have.map((c) => c.order || 0));
    list.forEach(([text, note], i) => {
      if (texts.has(text)) return;
      u[`cards/${deckId}/${deckId}v${Date.now()}${i}`] = { text, note: note || '', order: ++order };
    });
  }
  return u;
}

/** 關主貼上的文字 → 卡片清單。有說明欄的卡片一行一張（「文字｜說明」），其餘也可用逗號、頓號分隔 */
export function parseCards(raw, withNote) {
  const parts = withNote ? String(raw || '').split('\n') : String(raw || '').split(/[\n,，、]/);
  return parts.map((line) => {
    const [text, ...rest] = line.split(/[｜|]/);
    return { text: text.trim().slice(0, 30), note: rest.join('｜').trim().slice(0, 60) };
  }).filter((c) => c.text);
}

/**
 * 名次特權：只在參加交換禮物的人之間排名（同分規則和總排名一樣）
 * 回傳 { [id]: { kind: 'crown' | 'shield' | 'devil', pending } }
 * 名額固定：第 1 名 1 人、前 3 名 3 人、倒數 3 名 3 人。
 * 完全同分卡在名額邊界時 → pending（標「?」），由關主在「同分處理」決定順序後才確定。
 */
export function privileges(s) {
  const rows = overall(s).rows.filter(inExchange);
  const out = {};
  rows.forEach((r) => {
    const better = rows.filter((q) => compareRows(q, r) < 0).length;
    const worse = rows.filter((q) => compareRows(q, r) > 0).length;
    const same = rows.length - better - worse; // 含自己
    // 這群同分的人佔掉的名次：前段 better+1 ~ better+same；後段 worse+1 ~ worse+same
    const inTop = (n) => (better + same <= n ? 'sure' : better + 1 <= n ? 'maybe' : '');
    const inBottom = (n) => (worse + same <= n ? 'sure' : worse + 1 <= n ? 'maybe' : '');
    let res = null;
    if (inTop(1)) res = { kind: 'crown', pending: inTop(1) === 'maybe' };
    if (res?.pending && inTop(PRIVILEGE.top) === 'sure') res = { kind: 'crown', pending: true, sureShield: true };
    if (!res && inTop(PRIVILEGE.top)) res = { kind: 'shield', pending: inTop(PRIVILEGE.top) === 'maybe' };
    // 前段優先；人少時前後段重疊就不給後段
    if (!res && better >= PRIVILEGE.top && inBottom(PRIVILEGE.bottom)) res = { kind: 'devil', pending: inBottom(PRIVILEGE.bottom) === 'maybe' };
    if (res) out[r.id] = res;
  });
  return out;
}

// ── 第二關喊法清單（淘汰制）──────────────────────────
const TIERS = ['慢', '中', '快', '很快', '超快', '極速'];
// 難度：1 簡單（只有糖／酸）、2 普通（＋反話）、3 地獄（＋一起舔、換手、陷阱）
// 「糖」＝棒棒糖、「酸」＝酸梅（不用「梅」：聽起來像「沒」，「不要梅」會聽成「不要沒」）
export const CALL_LEVELS = { 1: '簡單：只喊糖／酸', 2: '普通：＋反話', 3: '地獄：＋反話、一起舔、換手、陷阱' };
// 每種喊法：喊什麼、要做什麼（ans：糖／酸／兩個／換手／不動；舊清單可能有「皂」）
export const CALL_KINDS = {
  basic: { label: '直接', hint: '「糖」→ 舔棒棒糖；「酸」→ 舔酸梅' },
  neg: { label: '反話', hint: '「不要糖」→ 舔酸梅；「不要酸」→ 舔棒棒糖' },
  assoc: { label: '聯想', hint: '聽描述猜是哪一個' }, // 已停用（太難），留著讓舊清單能顯示
  both: { label: '一起舔', hint: '棒棒糖和酸梅同時舔' },
  swap: { label: '換手', hint: '左右手交換，不用舔' },
  trap: { label: '陷阱', hint: '「糖糖」「酸酸」不能動，舔了就出局' },
};
/** 產生喊法清單：每 5 題加速一次；前 5 題只有直接喊，之後依難度慢慢加入其他喊法 */
export function makeCalls(count = 30, level = 1) {
  const n = Math.min(60, Math.max(5, Math.round(count) || 30));
  const lv = level === true ? 3 : Math.min(3, Math.max(1, Number(level) || 1)); // 舊版 traps=true 視為地獄
  const list = [];
  let last = '';
  for (let i = 0; i < n; i++) {
    const tier = TIERS[Math.min(TIERS.length - 1, Math.floor(i / 5))];
    // 可以出現的喊法（第 6 題起反話、第 11 題起地獄題）
    const pool = [['basic', 4]];
    if (lv >= 2 && i >= 5) pool.push(['neg', 2]);
    if (lv >= 3 && i >= 10) pool.push(['both', 1], ['swap', 1], ['trap', 1]);
    let kind;
    do {
      let r = Math.random() * pool.reduce((a, [, w]) => a + w, 0);
      kind = pool.find(([, w]) => (r -= w) < 0)[0];
    } while (kind !== 'basic' && kind === last); // 特殊題不連續出現
    last = kind;
    const base = Math.random() < 0.5 ? '糖' : '酸';
    const other = base === '糖' ? '酸' : '糖';
    const item = {
      basic: { call: base, ans: base },
      neg: { call: `不要${base}`, ans: other },
      both: { call: Math.random() < 0.5 ? '糖酸一起' : '都要', ans: '兩個' },
      swap: { call: '換手', ans: '換手' },
      trap: { call: base + base, ans: '不動' },
    }[kind];
    list.push({ ...item, kind, tier, trap: kind === 'trap' });
  }
  return list;
}

// ── 15:00 抽卡 ───────────────────────────────────
// draw  = { status: 'open' | 'done', order: [pid…]（名次順序）, privs: { pid: kind }, crown: { redraw, gift } }
// draws = { pid: { channel, adj, cat, limits: [card…], at, notes: [] } }，card = { id, text, note }
export const SLOT_LABEL = { channel: '🏪 通路卡', adj: '🎯 形容詞', cat: '🎁 品類', limit: '⛓️ 限制卡' };

export function drawInfo(s) {
  const d = s.draw || {};
  const order = (d.order || []).filter((id) => s.players?.[id]);
  const draws = s.draws || {};
  const done = order.filter((id) => draws[id]);
  const next = order.find((id) => !draws[id]) || null;
  const privs = d.privs || {};
  const crown = d.crown || {};
  const crownId = order.find((id) => privs[id] === 'crown') || null;
  const allDone = order.length > 0 && !next;
  const allDoneAt = d.allDoneAt || null;
  return {
    status: d.status || 'closed', order, privs, crown, draws, done: done.length, next, allDone,
    crownId, allDoneAt, endReason: d.endReason || '',
    crownDone: !crownId || !!(crown.redraw && crown.gift),
    deadline: allDone && allDoneAt ? allDoneAt + CROWN_WINDOW_MS : null,
    // 目前輪到的人：從上一個人抽完（或開始抽卡）起算 2 分鐘，沒抽就自動代抽
    turnDeadline: next && (d.turnAt || d.openedAt) ? (d.turnAt || d.openedAt) + TURN_MS : null,
  };
}

/** 每人 2 分鐘自己抽，逾時自動代抽；大家都抽完後，第 1 名有 5 分鐘用特權，用完或時間到就自動結束抽卡 */
export const TURN_MS = 2 * 60 * 1000;
export const CROWN_WINDOW_MS = 5 * 60 * 1000;
export const mmss = (ms) => `${String(Math.floor(Math.max(0, ms) / 60000)).padStart(2, '0')}:${String(Math.floor((Math.max(0, ms) % 60000) / 1000)).padStart(2, '0')}`;
export function autoEndReason(s, nowMs = Date.now()) {
  const di = drawInfo(s);
  if (di.status !== 'open' || !di.allDone) return '';
  if (di.crownDone) return 'crown';
  if (di.deadline && nowMs >= di.deadline) return 'timeout';
  return '';
}

/** 開始抽卡：凍結抽卡順序和特權（之後改成績也不會變）。有卡在名額邊界的同分 → 回傳 error */
export function openDrawUpdates(s) {
  const priv = privileges(s);
  const pend = Object.entries(priv).filter(([, p]) => p.pending);
  if (pend.length) return { error: `還有 ${pend.length} 人同分卡在特權名額邊界，請先到「總排名 → 同分處理」決定` };
  const order = overall(s).rows.filter(inExchange).map((r) => r.id);
  if (!order.length) return { error: '沒有參加交換禮物的人' };
  const privs = Object.fromEntries(Object.entries(priv).map(([id, p]) => [id, p.kind]));
  return { updates: { draw: { status: 'open', order, privs, crown: {}, openedAt: Date.now(), turnAt: Date.now() }, draws: null } };
}

const snap = (c) => (c ? { id: c.id, text: c.text, note: c.note || '' } : null);
const cardsOf = (d) => [d?.channel, d?.adj, d?.cat, ...(d?.limits || [])].filter(Boolean);

/** 已被抽走的卡（不重複的牌堆用）；except = 不算這張（重抽時把舊卡放回去） */
function taken(s, deckId, exceptId) {
  const ids = new Set();
  for (const d of Object.values(s.draws || {})) {
    const list = deckId === 'limit' ? d.limits || [] : [d[deckId]];
    list.forEach((c) => { if (c && c.id !== exceptId) ids.add(c.id); });
  }
  return ids;
}
export function conflictPair(a, b) {
  return CONFLICTS.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
}
/** 從牌堆抽一張：不重複的牌堆避開已抽走的；限制卡避開和手上限制卡衝突的 */
export function pickCard(s, deckId, { unique = true, avoid = [], exceptId = null, exclude = [] } = {}) {
  const used = unique ? taken(s, deckId, exceptId) : new Set();
  const pool = deckCards(s, deckId).filter((c) => !used.has(c.id) && !exclude.includes(c.id) && !avoid.some((t) => conflictPair(t, c.text)));
  return pool.length ? snap(pool[Math.floor(Math.random() * pool.length)]) : null;
}
/** 還沒被抽走的限制卡（第 1 名送卡時選） */
export function freeLimits(s) {
  const used = taken(s, 'limit');
  return deckCards(s, 'limit').filter((c) => !used.has(c.id));
}

export function canDraw(s, pid) {
  const d = drawInfo(s);
  return d.status === 'open' && d.next === pid;
}

/** 幫某人抽一整套任務卡 */
export function drawFor(s, pid) {
  const { privs } = drawInfo(s);
  const kind = privs[pid];
  const limitCount = kind === 'crown' || kind === 'shield' ? 0 : kind === 'devil' ? 2 : 1;
  const d = { channel: pickCard(s, 'channel'), adj: pickCard(s, 'adj', { unique: false }), cat: pickCard(s, 'cat'), limits: [], at: Date.now(), notes: [] };
  const tmp = { ...s, draws: { ...(s.draws || {}), [pid]: d } };
  for (let i = 0; i < limitCount; i++) {
    const c = pickCard(tmp, 'limit', { avoid: d.limits.map((x) => x.text) });
    if (c) d.limits.push(c);
  }
  return d;
}

/** 重抽一張：slot = channel | adj | cat | limit:0 | limit:1 → 回傳新的 draw 物件（舊卡放回牌堆） */
export function redraw(s, pid, slot, note) {
  const cur = s.draws?.[pid];
  if (!cur) return null;
  const d = structuredClone(cur);
  const [deck, idx] = slot.split(':');
  if (deck === 'limit') {
    const i = Number(idx) || 0;
    const old = d.limits[i];
    if (!old) return null;
    const others = d.limits.filter((_, k) => k !== i).map((x) => x.text);
    const c = pickCard(s, 'limit', { avoid: others, exceptId: old.id, exclude: [old.id] });
    if (!c) return null;
    d.limits[i] = c;
  } else {
    const old = d[deck];
    const c = pickCard(s, deck, { unique: deck !== 'adj', exceptId: old?.id, exclude: old ? [old.id] : [] });
    if (!c) return null;
    d[deck] = c;
  }
  if (note) d.notes = [...(d.notes || []), note];
  return d;
}

/** 這個人手上可以被重抽的卡 */
export function slotsOf(d) {
  if (!d) return [];
  return [
    ...['channel', 'adj', 'cat'].filter((k) => d[k]).map((k) => ({ slot: k, label: SLOT_LABEL[k], card: d[k] })),
    ...(d.limits || []).map((c, i) => ({ slot: `limit:${i}`, label: `${SLOT_LABEL.limit}${d.limits.length > 1 ? ` ${i + 1}` : ''}`, card: c })),
  ];
}
export { cardsOf };

// ── KTV 評分與總召揭曉 ──────────────────────
// ratings/{評分者}/{禮物主人} = { t, c, f }（各 1～5 顆星）
// penalty/{禮物主人} = { pts, note }：超支、遲到等扣分，直接從禮物分數扣掉
// ktv = { status: closed | open | revealed, focus: 正在展示的禮物, revealAt, hostPick, vicePick }
export const RATE_ITEMS = [
  { k: 't', label: '扣題度', hint: '有沒有符合任務卡' },
  { k: 'c', label: '創意', hint: '想到別人想不到的' },
  { k: 'f', label: '實用或笑果', hint: '真的用得到，或讓人笑出來' },
];
export const RATE_MAX = 5;
export const REVEAL_MS = 5000; // 按下揭曉後，全場一起倒數 5 秒
const round2 = (n) => Math.round(n * 100) / 100;
export const rateComplete = (r) => !!r && RATE_ITEMS.every((i) => Number(r[i.k]) >= 1 && Number(r[i.k]) <= RATE_MAX);

export function ktvInfo(s) {
  const k = s.ktv || {};
  const order = drawInfo(s).order.filter((id) => s.players?.[id]);
  // 有禮物的人：抽過任務卡的人；沒抽卡的話就用所有參加交換禮物的人
  let gifts = order.length ? order : players(s).filter(inExchange).map((p) => p.id);
  // 挑過禮物 → 依挑禮物順序排（第 1 位挑走的那份先拆）
  const pi = pickInfo(s);
  if (pi.done) {
    const first = pi.order.map((p) => pi.picks[p]?.g).filter((g) => g && gifts.includes(g));
    gifts = [...first, ...gifts.filter((g) => !first.includes(g))];
  }
  const voters = players(s).filter(inExchange).map((p) => p.id); // 有交換禮物的人才能評（不能評自己）
  return {
    status: k.status || 'closed',
    focus: gifts.includes(k.focus) ? k.focus : null,
    revealAt: k.revealAt || null,
    hostPick: k.hostPick || null,
    vicePick: k.vicePick || null,
    gifts, voters,
    receiver: pi.receiver,
  };
}

/** 現在可以評的禮物：輪流挑禮物時只有「已經拆開」的；直接評分時是全部 */
export function rateable(s) {
  const ki = ktvInfo(s);
  if (ki.status === 'pick') return ki.gifts.filter((g) => ki.receiver[g]);
  return ki.status === 'open' ? ki.gifts : [];
}
export function canRate(s, voter, gid) {
  if (!voter || voter === gid || !isVoter(s, voter)) return false;
  return rateable(s).includes(gid);
}
/** 某份禮物有幾個人評完（不含買的人自己） */
export function giftRateCount(s, gid) {
  const voters = ktvInfo(s).voters.filter((v) => v !== gid);
  return { done: voters.filter((v) => rateComplete(s.ratings?.[v]?.[gid])).length, total: voters.length };
}

/** 這份禮物還沒評完的人 */
export function giftUnrated(s, gid) {
  return ktvInfo(s).voters.filter((v) => v !== gid && !rateComplete(s.ratings?.[v]?.[gid]));
}
/** 還有禮物沒評完的人：[{ v, left }] */
export function unratedVoters(s) {
  return ktvInfo(s).voters.map((v) => ({ v, left: rateProgress(s, v).left })).filter((x) => x.left > 0);
}

/** 某人的評分進度 */
export function rateProgress(s, voter) {
  if (!isVoter(s, voter)) return { done: 0, total: 0, left: 0 };
  const targets = rateable(s).filter((id) => id !== voter);
  const done = targets.filter((id) => rateComplete(s.ratings?.[voter]?.[id])).length;
  return { done, total: targets.length, left: targets.length - done };
}

/** 白天總排名前三，禮物分數加分 */
export const DAY_BONUS = [1.5, 1, 0.5];
/** 評分結果：平均分（三項加總，滿分 15）＋白天前三加分 − 扣分；一般參加者裡最低分 = 總召、倒數第二 = 副召 */
export function ktvResults(s) {
  const ki = ktvInfo(s);
  const pen = s.penalty || {};
  const ov = overall(s);
  const dayRank = Object.fromEntries(ov.rows.map((r) => [r.id, r.rank]));
  const bonusOf = (id) => (ov.anyOpen ? DAY_BONUS[(dayRank[id] ?? 999) - 1] || 0 : 0);
  const rows = ki.gifts.map((id) => {
    const rs = entries(s.ratings)
      .filter(([v]) => v !== id && isVoter(s, v))
      .map(([, m]) => m?.[id])
      .filter(rateComplete);
    const items = Object.fromEntries(RATE_ITEMS.map((i) => [i.k, rs.length ? round2(rs.reduce((a, r) => a + Number(r[i.k]), 0) / rs.length) : null]));
    const raw = rs.length ? round2(rs.reduce((a, r) => a + RATE_ITEMS.reduce((b, i) => b + Number(r[i.k]), 0), 0) / rs.length) : null;
    const penalty = Number(pen[id]?.pts) || 0;
    const bonus = bonusOf(id);
    return {
      id, name: s.players[id].name, n: rs.length, items, raw, penalty, penNote: pen[id]?.note || '', bonus,
      score: raw === null ? null : round2(raw + bonus - penalty),
      candidate: isHostCandidate(s.players[id]),
      dayRank: dayRank[id] ?? 999,
    };
  });
  // 高分在前；同分 → 白天總排名較前面的排前面
  const scored = rows.filter((r) => r.score !== null).sort((a, b) => b.score - a.score || a.dayRank - b.dayRank);
  scored.forEach((r, i) => { r.rank = i && scored[i - 1].score === r.score ? scored[i - 1].rank : i + 1; });
  const unscored = rows.filter((r) => r.score === null);

  // 一般參加者裡分數最低；同分 → 白天總排名比較後面的；再同分 → 關主決定
  const lowest = (pool, pick) => {
    if (!pool.length) return { id: null, by: '', tie: [] };
    const min = Math.min(...pool.map((r) => r.score));
    let low = pool.filter((r) => r.score === min);
    let by = '';
    if (low.length > 1) {
      by = 'day';
      const worst = Math.max(...low.map((r) => r.dayRank));
      low = low.filter((r) => r.dayRank === worst);
    }
    if (low.length === 1) return { id: low[0].id, by, tie: [] };
    if (low.some((r) => r.id === pick)) return { id: pick, by: 'manual', tie: [] };
    return { id: null, by: '', tie: low.map((r) => r.id) };
  };
  const cands = scored.filter((r) => r.candidate);
  const h = lowest(cands, ki.hostPick);
  // 副召：總召決定後，剩下的一般參加者裡最低分
  const v = h.id ? lowest(cands.filter((r) => r.id !== h.id), ki.vicePick) : { id: null, by: '', tie: [] };
  const top = scored.length ? scored[0].score : null;
  const best = scored.filter((r) => r.score === top).map((r) => r.id);
  return {
    rows: [...scored, ...unscored], best, unscored: unscored.map((r) => r.id),
    host: h.id, hostBy: h.by, hostTie: h.tie,
    vice: v.id, viceBy: v.by, viceTie: v.tie,
  };
}

/** 揭曉倒數中？ */
export const revealing = (ki, nowMs = Date.now()) => ki.status === 'revealed' && ki.revealAt && nowMs < ki.revealAt;

// ── 挑禮物：依白天總排名，看「品名＋介紹」挑一份（看不到是誰買的）─────
// gifts/{買的人} = { name, desc, no }：no = 禮物編號（寫在禮物外面）
// ktv.pickOrder = 開始挑禮物時凍結的順序；picks/{挑的人} = { g: 禮物主人, at, auto? }
export const GIFT_NAME_MAX = 20;
export const GIFT_DESC_MAX = 60;
export const hasGift = (s, id) => !!String(s.gifts?.[id]?.name || '').trim();

/** 新登記的禮物給一個沒用過的隨機編號（1～參加人數） */
export function nextGiftNo(s) {
  const used = new Set(Object.values(s.gifts || {}).map((g) => g?.no).filter(Boolean));
  const n = Math.max(drawInfo(s).order.length, players(s).filter(inExchange).length, used.size + 1);
  const free = Array.from({ length: n }, (_, i) => i + 1).filter((x) => !used.has(x));
  return free.length ? free[Math.floor(Math.random() * free.length)] : Math.max(0, ...used) + 1;
}

/** 開始挑禮物時的順序：白天總排名（交換禮物的人），只算有登記禮物的人 */
export function pickOrderOf(s) {
  const di = drawInfo(s);
  const base = di.order.length ? di.order : overall(s).rows.filter(inExchange).map((r) => r.id);
  return base.filter((id) => s.players?.[id] && hasGift(s, id));
}

export function pickInfo(s) {
  const order = (s.ktv?.pickOrder || []).filter((id) => s.players?.[id]);
  const picks = {};
  for (const [p, v] of entries(s.picks)) if (order.includes(p) && v?.g) picks[p] = v;
  const receiver = {}; // 禮物主人 → 挑走的人
  for (const [p, v] of Object.entries(picks)) receiver[v.g] = p;
  const next = order.find((id) => !picks[id]) || null;
  const done = order.filter((id) => picks[id]).length;
  return { order, picks, receiver, next, done, allDone: order.length > 0 && !next };
}

/** 能不能挑這份？最後剩兩人時要避免讓最後一位只剩自己的禮物 */
export function canPick(s, picker, owner) {
  const pi = pickInfo(s);
  if (s.ktv?.phase === 'rate') return { ok: false, why: '等大家評完這份，關主會叫下一位' };
  if (pi.next !== picker) return { ok: false, why: '還沒輪到你' };
  if (owner === picker) return { ok: false, why: '不能挑自己的禮物' };
  if (!pi.order.includes(owner)) return { ok: false, why: '沒有這份禮物' };
  if (pi.receiver[owner]) return { ok: false, why: '這份已經被挑走了' };
  const leftP = pi.order.filter((id) => !pi.picks[id] && id !== picker);
  const leftG = pi.order.filter((id) => !pi.receiver[id] && id !== owner);
  if (leftP.length === 1 && leftG.length === 1 && leftP[0] === leftG[0]) {
    return { ok: false, reserve: true, why: '這份要留給最後一位（不然他只剩自己的禮物）' };
  }
  return { ok: true };
}

/** 幫輪到的人隨機挑一份 */
export function randomPick(s, picker) {
  const pi = pickInfo(s);
  const can = pi.order.filter((g) => canPick(s, picker, g).ok);
  return can.length ? can[Math.floor(Math.random() * can.length)] : null;
}
