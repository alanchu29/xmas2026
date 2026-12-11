// ───────────────────────────────────────────────
// 資料層：介面固定為
//   store.subscribe(fn)   → fn(state) 每次資料變動都會呼叫
//   store.update(updates) → updates 是 { 'a/b/c': value }，value 為 null 代表刪除
//   store.reset()         → 清空資料
// 換成 Apps Script 時，只需要另寫一個符合相同介面的 store。
// ───────────────────────────────────────────────
import { BACKEND, APPS_SCRIPT_URL } from './config.js?v=20261211d';

export async function createStore() {
  if (BACKEND === 'local') return createLocalStore();
  if (BACKEND === 'remote') return createRemoteStore(APPS_SCRIPT_URL);
  throw new Error(`尚未實作的後端：${BACKEND}`);
}

function setIn(obj, path, value) {
  const keys = path.split('/').filter(Boolean);
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {};
    cur = cur[k];
  }
  const last = keys[keys.length - 1];
  if (value === null || value === undefined) delete cur[last];
  else cur[last] = value;
}

function createLocalStore() {
  const KEY = 'xmas2026:state';
  const subs = new Set();
  const load = () => {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
  };
  let state = load();
  const emit = () => subs.forEach((fn) => fn(state));

  // 其他分頁寫入時會觸發 storage 事件 → 模擬多人即時同步
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) { state = load(); emit(); }
  });

  return {
    kind: 'local',
    fresh: () => true,
    subscribe(fn) { subs.add(fn); fn(state); return () => subs.delete(fn); },
    async update(updates) {
      const next = structuredClone(state);
      for (const [path, value] of Object.entries(updates)) setIn(next, path, value);
      state = next;
      try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { console.warn(e); }
      emit();
    },
    async reset() {
      state = {};
      try { localStorage.removeItem(KEY); } catch {}
      emit();
    },
  };
}

// ── 正式版：Google Apps Script ───────────────────
// 每 2 秒問一次後端有沒有新版本（網頁在背景時放慢到 15 秒）；寫入時先更新畫面，再送到後端
const PIN_KEY = 'xmas2026:pin';
function createRemoteStore(url) {
  const subs = new Set();
  let state = {};
  let v = -1;
  let writing = 0;      // 寫入中的次數：這段期間的輪詢結果先不採用，避免畫面跳回舊資料
  let syncedAt = 0;     // 上次確定拿到伺服器最新資料的時間
  let wseq = 0;
  let gen = 0;          // 身分的版本：換了身分，用舊身分發出去的請求回來就不採用         // 寫入的序號：輪詢送出後如果有新的寫入，這次輪詢的結果就是舊的
  let polling = false;
  let timer = null;
  let failures = 0;
  const emit = () => subs.forEach((fn) => fn(state));
  const cred = () => {
    let pin = null; let me = null; let code = null;
    try { pin = localStorage.getItem(PIN_KEY); me = localStorage.getItem('xmas2026:me'); code = localStorage.getItem('xmas2026:code'); } catch { /* 無痕模式 */ }
    return { pin, me, code };
  };
  async function call(body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // 用 text/plain 避免 CORS 預檢
      body: JSON.stringify({ ...cred(), ...body }),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`連線失敗（${res.status}）`);
    const j = await res.json();
    if (!j.ok) throw new Error(j.error || '後端錯誤');
    return j;
  }
  const accept = (j) => {
    if (j.state) { state = j.state; v = j.v; emit(); } else if (typeof j.v === 'number') v = j.v;
  };
  async function poll() {
    if (polling) return;
    polling = true;
    let again = false;
    try {
      const seq = wseq; const g = gen;
      const j = await call({ op: 'get', v });
      if (!writing && seq === wseq && g === gen) { accept(j); syncedAt = Date.now(); }
      again = g !== gen; // 途中換了身分：馬上用新身分再抓一次
      failures = 0;
      setOffline(false);
    } catch (e) {
      failures += 1;
      if (failures >= 3) setOffline(true);
    } finally {
      polling = false;
      schedule(again ? 0 : undefined);
    }
  }
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(poll, ms ?? (document.hidden ? 15000 : failures ? Math.min(10000, 2000 * failures) : 2000));
  }
  // 手機從睡眠醒來：手上的資料可能是舊的，等下一次輪詢回來前不算「最新」
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { syncedAt = 0; schedule(0); } });
  window.addEventListener('online', () => schedule(0));
  // 連不上時在畫面上方顯示提示
  function setOffline(on) {
    let el = document.getElementById('offline');
    if (!on) { el?.remove(); return; }
    if (el) return;
    el = document.createElement('div');
    el.id = 'offline';
    el.className = 'offline';
    el.textContent = '📡 連不上伺服器，正在重試…（請確認網路）';
    document.body.appendChild(el);
  }

  /** 換了身分（關主登入）：等路上的請求回來、丟掉，再用新身分抓一次 */
  async function resync() {
    v = -1; gen += 1; syncedAt = 0;
    while (polling) await new Promise((r) => setTimeout(r, 50));
    await poll();
  }

  return (async () => {
    accept(await call({ op: 'get', v: -1 }));
    schedule();
    return {
      kind: 'remote',
      /** 資料夠新（6 秒內和伺服器同步過）才能做自動動作，避免醒來的手機用舊資料代抽 */
      fresh: () => Date.now() - syncedAt < 6000,
      subscribe(fn) { subs.add(fn); fn(state); return () => subs.delete(fn); },
      async update(updates) {
        // 先在自己的畫面上套用，感覺比較快
        const next = structuredClone(state);
        for (const [path, value] of Object.entries(updates)) setIn(next, path, value);
        state = next;
        emit();
        writing += 1;
        wseq += 1;
        const g = gen;
        try {
          const j = await call({ op: 'update', updates });
          writing -= 1;
          if (!writing && g === gen) { accept(j); syncedAt = Date.now(); }
        } catch (e) {
          writing -= 1;
          v = -1; // 失敗：重新抓一次正確的資料
          schedule(0);
          throw e;
        }
      },
      async reset() {
        accept(await call({ op: 'reset' }));
      },
      /** 關主登入：後端驗證 PIN，對了就記在這台裝置 */
      async login(pin) {
        const j = await call({ op: 'login', pin });
        if (!j.admin) return false;
        try { localStorage.setItem(PIN_KEY, pin); } catch { /* 無痕模式 */ }
        await resync(); // 重新抓：關主看得到完整資料（還在路上的玩家版結果不採用）
        return true;
      },
      /** 打開網頁時確認這台裝置記的關主 PIN 還有效（可能在別的手機改過） */
      async checkAdmin() {
        const { pin } = cred();
        if (!pin) return false;
        return !!(await call({ op: 'login', pin })).admin;
      },
      logout() {
        try { localStorage.removeItem(PIN_KEY); } catch { /* 無痕模式 */ }
        v = -1; gen += 1; syncedAt = 0;
        schedule(0);
      },
      setPin(pin) { try { localStorage.setItem(PIN_KEY, pin); } catch { /* 無痕模式 */ } },
      /** 身分換了（加入、換人）→ 重新抓，拿到自己的機密資料 */
      refresh() { v = -1; gen += 1; syncedAt = 0; schedule(0); },
      /** 用名字接回身分：請後端檢查接回碼 */
      async claim(id, code) { return !!(await call({ op: 'claim', id, code })).match; },
    };
  })();
}
