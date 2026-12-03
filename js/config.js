// ───────────────────────────────────────────────
// 活動設定：公開資訊都放這裡（這個檔案會被所有人看到）
// ⚠️ 小遊戲的「內容細節」不要寫在這裡，正式版要放在 Apps Script / Google Sheet
// ───────────────────────────────────────────────

// 資料後端：草稿模式（存在瀏覽器，多開分頁可模擬多人）或正式模式（Google Apps Script，見 README）
// 部署好 Apps Script 後，把網址貼在這裡（https://script.google.com/macros/s/.../exec）
// 留空 = 草稿模式（資料只存在這個瀏覽器）；網址後面加 ?local=1 也可以強制用草稿模式測試
export const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbwCMeq5D2Xfs9cttEF-BtxIyTtA5gNuFE1ujPSOMeYqwb6fRAsD9hdX009ZgnQmMr4LXQ/exec';
export const BACKEND = APPS_SCRIPT_URL && !/[?&]local=1/.test(globalThis.location?.search || '') ? 'remote' : 'local';
export const POLL_MS = 3000;

export const DEFAULT_PIN = '1212'; // 草稿用的關主 PIN，正式版改由後端驗證

export const EVENT = {
  title: '2026 阿咿嗚欸喔 聖誕趴!',
  titleLines: ['2026 阿咿嗚欸喔', '聖誕趴!'], // 首頁大標題的斷行位置
  subtitle: '禮物爭奪大作戰',
  date: '2026-12-12',
  dateLabel: '12/12（六）',
  tz: '+08:00',
  // 測試工具（快速跳關、模擬時間、隨機成績…）顯示到這個時間為止（用真實時間判斷），之後自動隱藏
  testToolsUntil: '2026-12-12T00:00',
};

export const SCHEDULE = [
  {
    id: 'lunch', time: '13:00', end: '15:00', icon: '🍲', title: '午餐＋小遊戲',
    place: '星曜雞湯', map: 'https://maps.app.goo.gl/arpVfCGC9ACbHna27',
    desc: '餐廳已包場，共 18 鍋，少數朋友共用一鍋，座位絕對足夠。邊吃邊玩三個小遊戲，累積總分排名。',
    note: '名次會直接決定等一下的購物任務！',
    games: true,
  },
  {
    id: 'draw', time: '15:00', end: '15:30', icon: '🃏', title: '抽任務卡',
    desc: '每人抽三張卡：🏪 通路卡、🎯 題目卡、⛓️ 限制卡。',
    note: '第 1 名可重抽或指定別人重抽，還能隨機送一張限制卡給別人；前 3 名免抽限制卡；倒數 3 名加抽一張限制卡。',
    cards: true,
  },
  {
    id: 'shop', time: '15:30', end: '18:00', icon: '🛍️', title: '大地遊戲',
    desc: '各自出發完成任務、買禮物。買的時候別被其他人看到！',
    note: '18:00 前包好禮物準時抵達 KTV，遲到扣分。',
  },
  {
    id: 'ktv', time: '18:00', end: null, icon: '🎤', title: 'KTV 交換禮物',
    place: '好樂迪 館前店',
    map: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent('好樂迪 館前店'),
    desc: '交換禮物＋評分（扣題度／創意／實用或笑果），然後唱到天荒地老。',
    note: '💀 最低分者成為 2027 聖誕趴總召，倒數第二成為副召。',
    ktv: true,
  },
];

export const RULES = [
  ['💰', '預算上限 1,500 元，收據請保留，超支直接扣分'],
  ['📸', '限制卡任務需拍照作為證明'],
  ['🤫', '買禮物時別被其他人看到，晚上拆開才有驚喜'],
  ['⏱️', '18:00 前包好禮物準時抵達 KTV，遲到扣分'],
  ['👫', '攜伴的伴侶或朋友可自由選擇是否參加交換禮物，但不列入總召／副召候選名單'],
];

export const REMINDERS = ['👟 穿好走的鞋', '📱 帶好手機', '💵 帶現金'];

// 三個小遊戲的公開代號（名稱與內容屬於機密，開放後才看得到）
export const GAMES = [
  { id: 'g1', label: '第一關', num: '1' },
  { id: 'g2', label: '第二關', num: '2' },
  { id: 'g3', label: '第三關', num: '3' },
];

// 名次特權（只在參加交換禮物、要抽卡的人之間排）
// gift = 第 1 名可以送出幾張限制卡
export const PRIVILEGE = { top: 3, bottom: 3, gift: 1 };
export const PRIVILEGE_RULES = [
  ['👑', '第 1 名', '可指定別人重抽一張，或換掉自己的一張；另外可以指定一位玩家，從牌堆隨機抽一張限制卡送給他（前 3 名也可以）'],
  ['🛡️', '前 3 名', '免抽限制卡'],
  ['😈', `倒數 ${PRIVILEGE.bottom} 名`, '加抽一張限制卡'],
];
