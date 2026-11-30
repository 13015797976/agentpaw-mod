'use strict';

// Trae 积分余额采集 + 消耗跟踪（只读）。
//
// 数据来源：账号积分总账接口（与 Trae 官方 UI 同源）。
//   - 登录态：%APPDATA%/<TraeDir>/User/globalStorage/storage.json
//     `iCubeAuthInfo://icube.cloudide`（官方混淆，仅本机非对称读取）。
//   - 总账：POST api.trae.cn/trae/api/v2/pay/user_current_entitlement_list
//     → usage_summary { total_amount(总积分), consumed_amount(本账期已消耗) }，
//       以及各积分包（credits_limit / 已用）。
//
// 口径：
//   可用余额  = 所有通用积分包剩余之和（与 Trae UI 显示一致）
//   今日消耗  = 通用积分池累计消耗在当日内的增量（周期采样，单调递增，<0 截为 0）
// 属于本机估算，不读取 / 不上传任何提示词或会话内容。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { STATE_DIR } = require('./paths');

const BALANCE_URL = 'https://api.trae.cn/trae/api/v2/pay/user_current_entitlement_list';
const AUTH_KEY = 'iCubeAuthInfo://icube.cloudide';
const STATE_PATH = path.join(STATE_DIR, 'trae-points.json');
const SCHEMA_VERSION = 5;
// 消耗口径（2026-10-08 实测更正）：统计账户积分池里**全部包**（available_endpoint === 0）已用量
// 之和，恒等于 usage_summary.consumed_amount。
// 为什么不是「只统计某个 product_id」：总账里 208 与 209 是两个结构完全相同的「福利积分」包
// （同样的 package_name / package_source_type=10 / 期限 2026-09-09~2026-10-10 / 额度 2000），
// 只是 product_id 不同；208 那个用满 2000 后，消耗自然落到 209 上。所以按 product_id 切分只会
// 看到「一个包恒为满、另一个在涨」，并不代表 209 属于别的产品（那个接口就是 Trae 自己的账单）。
// 真正标识「签到奖励」的 26 个 208 日包 used 全是 0 —— 这才是判断 Trae 有没有消耗的可靠信号。
// 每个包的明细见 displayRows().pools，界面会摊出来便于核对。
const POLL_MS = 5 * 1000;
const KEEP_SAMPLES = 200;
const dayRE = /^(\d{4})-(\d{2})-(\d{2})$/;

// 一次性历史回填（2026-10-08）：口径从 product 208 换成通用积分池后，新序列没有历史值，
// 逐日视图会整段空掉。下面是旧口径下已经记录在 trae-points.json 里的每日首采基线，原样搬回来，
// 让 09-23～10-07 的逐日消耗和以前一模一样（10-01 起因 208 主包用满，旧口径本身就记 0）。
const LEGACY_DAY_BASE = Object.freeze({
  '2026-09-23': 675.4672,
  '2026-09-24': 676.1132,
  '2026-09-25': 807.6748,
  '2026-09-26': 807.6748,
  '2026-09-27': 807.6748,
  '2026-09-28': 807.6748,
  '2026-09-29': 1438.8272,
  '2026-09-30': 1838.4072,
  '2026-10-01': 2000,
  '2026-10-02': 2000,
  '2026-10-03': 2000,
  '2026-10-04': 2000,
  '2026-10-05': 2000,
  '2026-10-06': 2000,
  '2026-10-07': 2000,
});

// 一次性恢复（2026-10-14）：当天用户在两个 Trae 账号间来回切换，触发了当时的
// 「换号即整段清空」，把 A 账号（23513806151052，用户82583139817）已采到的逐日
// 历史清掉了。数值取自换号前的存档 trae-points.json.23513806151052_*.json
// （2026-10-14 16:15:58 落盘）：
//   · 10-13 消耗 462.35 分 = dayBaseAll[10-14] 1527.658 − dayBaseAll[10-13] 1065.3076
//     （相邻两天首采基线差，区间内无账期重置，可靠）
//   · 10-14 至少 308.79 分 = 换号前 dayUsed 305.3732（08:13→16:15 采样累加）
//     + 换回后实时累计 3.418（16:21→修复时），两段不重叠；用 max 合并，已采更多则不动
//   · 10-10..10-12 的首采基线一并装回，供 pointsByDay 差值兜底估算
//     （期间有账期重置，差值为负时 seriesDeltas 自动跳过，不造假数）
// 合并全部幂等（缺了才补 / 取 max），load() 与换号装回时都会调用。
const RECOVER_20261014 = Object.freeze({
  accountPrefix: '23513806151052',
  dayUsed1013: 462.35,
  dayUsed1014Min: 308.79,
  dayBaseAll: Object.freeze({
    '2026-10-10': 895.7752,
    '2026-10-11': 524.1692,
    '2026-10-12': 374.1692,
    '2026-10-13': 1065.3076,
  }),
});

// 一次性恢复（2026-10-23）：因 storageCandidates 静态顺序将 TRAE SOLO CN 排在
// Trae CN 之前，用户在 Trae CN 切换到账号 B（3981787159863899，用户01813667183）后，
// 采集器一直读到 TRAE SOLO CN 里未退出的旧账号 A（23513806151052），漏采了 B 号在
// 10-22 下午（16.408 分）与 10-23 上午（20.6556 分：09时 16.28 + 10时 4.3756）的消耗。
// 此处补回漏采值并初始化 B 号各积分包的已用基线（packUsed），避免首次切过来时把
// 20.6556 当作初始基线吞掉或重复累加。
const RECOVER_20261023 = Object.freeze({
  accountKeyB: '3981787159863899|CN|https://api.trae.cn',
  accountLabelB: '用户01813667183',
  dayUsed1022Min: 585.0972, // A号 568.6892 + B号 16.408
  dayUsed1023Min: 20.6556,  // B号 10-23 09:13~10:05 实耗 20.6556 分
  hour9Min: 16.28,          // 09时三轮：9.56 + 3.14 + 3.58
  hour10Min: 4.3756,        // 10时两轮：0.70 + 3.6756
  seedPackUsedB: Object.freeze({
    '371962451202': 0,
    'free_utc202610_3981787159863899': 0,
    'monthly_bonus_202610_3981787159863899': 0,
    'checkin_20260923_3981787159863899': 150,
    'checkin_20260924_3981787159863899': 20.6556,
  }),
  seedLastSeenB: 170.6556,
});

// 官方混淆常量（与登录态同一套，仅本机读取用）
const URE = [82,9,106,213,48,54,165,56,191,64,163,158,129,243,215,251,124,227,57,130,155,47,255,135,52,142,67,68,196,222,233,203,84,123,148,50,166,194,35,61,238,76,149,11,66,250,195,78,8,46,161,102,40,217,36,178,118,91,162,73,109,139,209,37];
const DRE = [31,221,168,51,136,7,199,49,177,18,16,89,39,128,236,95,96,81,127,169,25,181,74,13,45,229,122,159,147,201,156,239,160,224,59,77,174,42,245,176,200,235,187,60,131,83,153,97,23,43,4,126,186,119,214,38,225,105,20,99,85,33,12,125];

function sha512(buf) {
  return crypto.createHash('sha512').update(Buffer.from(buf)).digest();
}

function decryptAuth(b64) {
  const t = Buffer.from(b64, 'base64');
  const key = t.slice(6, 38);
  const sha = sha512(key);
  const xor = Buffer.alloc(64);
  for (let i = 0; i < 64; i++) xor[i] = URE[i] ^ DRE[i];
  const comb = Buffer.concat([sha, xor]);
  const hash = sha512(comb);
  const aesKey = hash.slice(0, 16);
  const iv = hash.slice(16, 32);
  const ct = t.slice(38);
  const dec = crypto.createDecipheriv('aes-128-cbc', aesKey, iv);
  const raw = Buffer.concat([dec.update(ct), dec.final()]);
  return raw.slice(64).toString('utf8');
}

function storageCandidates(base) {
  return ['TRAE SOLO CN', 'TraeWork CN', 'Trae CN', 'Trae', 'Trae SOLO'].flatMap((n) => [
    path.join(base, n, 'User', 'globalStorage', 'storage.json'),
    path.join(base, n, 'globalStorage', 'storage.json'),
  ]);
}

// 扫描所有候选客户端的登录态，按 storage.json 修改时间（mtimeMs）和登录签发时间
// （tokenReleaseAt）从新到旧排序，避免未退出的旧客户端（如 TRAE SOLO CN）遮蔽当前
// 正在使用的客户端（如 Trae CN）。只保留国内版（CN / trae.cn）账号（国际版走不同网关）。
function parseAllAuth() {
  const base = process.env.APPDATA === undefined
    ? path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.APPDATA;
  if (!base) return [];
  const found = [];
  for (const p of storageCandidates(base)) {
    try {
      const st = fs.statSync(p);
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const enc = d && d[AUTH_KEY];
      if (!enc) continue;
      const auth = JSON.parse(decryptAuth(enc));
      if (!auth || !auth.token) continue;
      const region = auth.userRegion && auth.userRegion.region ? auth.userRegion.region : '';
      const host = auth.host || '';
      if (region === 'US' || /traeapi\.us/i.test(host)) continue;
      const releaseMs = Date.parse(auth.tokenReleaseAt || '') || 0;
      const accountKey = `${auth.userId || ''}|${region}|${host}`;
      const accountLabel = (auth.account && auth.account.username) || (auth.userId ? String(auth.userId) : '未知账号');
      found.push({
        token: auth.token,
        region,
        accountKey,
        accountLabel,
        storagePath: p,
        mtimeMs: Number(st && st.mtimeMs) || 0,
        releaseMs,
      });
    } catch {}
  }
  found.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.releaseMs - a.releaseMs));
  const byAccount = new Map();
  for (const item of found) {
    if (!byAccount.has(item.accountKey)) byAccount.set(item.accountKey, item);
  }
  return Array.from(byAccount.values());
}

function parseAuth() {
  const list = parseAllAuth();
  return list.length ? list[0] : null;
}

function pad(v) {
  return String(v).padStart(2, '0');
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toDisplayTime(ts) {
  if (!Number.isFinite(ts)) return '--';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '--';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseDay(key) {
  const m = dayRE.exec(key);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : 0;
}

// 从总账响应中提取：总积分、本账期已消耗、通用消耗、通用余额、以及逐包的已用明细（packUsed）。
//   · generalBalance（余额）= 所有通用积分包（endpoint=0）剩余之和 —— 与 Trae UI 显示一致。
//   · generalConsumed（已消耗）= 所有通用积分包（endpoint=0）已用量之和。
//   · packUsed = { [entitlement_id]: used } —— 按独立积分包追踪已用量，天然免疫每日 07:10
//     旧签到包过期下架导致的总账回落。
function parseSummary(data) {
  let total = 0;
  let consumed = 0;
  let generalConsumed = 0;
  let generalBalance = 0;
  const pools = {};
  const packUsed = {};
  const us = data && data.usage_summary;
  if (us) {
    if (us.total_amount != null) total = Number(us.total_amount) || 0;
    if (us.consumed_amount != null) consumed = Number(us.consumed_amount) || 0;
  }
  const packs = Array.isArray(data && data.user_entitlement_pack_list)
    ? data.user_entitlement_pack_list
    : [];
  for (let i = 0; i < packs.length; i++) {
    const pk = packs[i];
    const bi = (pk && pk.entitlement_base_info) || {};
    const endpoint = bi.available_endpoint;
    const used = pk.usage && pk.usage.credits_amount != null ? Number(pk.usage.credits_amount) || 0 : 0;
    const lim = bi.quota && bi.quota.credits_limit != null ? Number(bi.quota.credits_limit) || 0 : 0;
    const remaining = Math.max(0, lim - used);
    if (endpoint === 0) {
      generalConsumed += used;   // 通用积分池已消耗
      generalBalance += remaining; // 通用余额
      const pid = bi.product_id == null ? '?' : String(bi.product_id);
      const g = pools[pid] || (pools[pid] = { product: pid, packs: 0, limit: 0, used: 0, remaining: 0 });
      g.packs += 1;
      g.limit += lim;
      g.used += used;
      g.remaining += remaining;
      const packId = bi.entitlement_id != null
        ? String(bi.entitlement_id)
        : `${pid}_${bi.start_time || 0}_${bi.end_time || 0}_${i}`;
      packUsed[packId] = Math.round(((packUsed[packId] || 0) + used) * 10000) / 10000;
    }
  }
  for (const g of Object.values(pools)) {
    g.limit = Math.round(g.limit * 100) / 100;
    g.used = Math.round(g.used * 100) / 100;
    g.remaining = Math.round(g.remaining * 100) / 100;
  }
  return { total, consumed, generalConsumed, generalBalance, pools, packUsed };
}

function createTraePoints(options = {}) {
  const pollMs = Number(options.pollMs) || POLL_MS;
  const statePath = options.statePath || STATE_PATH;
  const state = {
    schemaVersion: SCHEMA_VERSION,
    samples: [],      // [{ ts, generalConsumed }] 通用积分消耗的快照（仅诊断用）
    // 两个逐日基线序列，键都是 'YYYY-MM-DD'：
    //   dayBase    —— 「Trae Code 专属包(product 208)」累计消耗的每日首采基线。2026-10-08 之前
    //                 的历史记录，已冻结，只用于保留历史逐日视图（208 主包用满后不再增长）。
    //   dayBaseAll —— 「通用积分池(endpoint=0)全部包」累计消耗的每日首采基线，2026-10-08 起启用。
    // 两个序列各自算相邻日差值、绝不相减，避免口径切换那天造出假的当日消耗。
    dayBase: {},
    dayBaseAll: {},
    backfilledLegacy: false,
    // 新口径：逐次采样累加（见 applySample）——账期重置/积分包到期会让累计值回落，
    // 「基线相减」会算出负数被截成 0（"今天用了却显示 0"），累加只吃正增量，天然免疫。
    dayUsed: {},      // { 'YYYY-MM-DD': 当日累计消耗 }（只累加正向增量）
    // 今日积分的小时台账：{ 'YYYY-MM-DD': [24] 该小时消耗 }（与 dayUsed 同口径，
    // 只累加正向增量）。面板「今日 24 小时柱」的费用视图靠它把积分画进柱子
    // （WorkBuddy 积分侧的对应物是 workbuddy-credits 的 byHour）。
    hourUsed: {},
    lastSeen: null,   // 上一次采样到的累计值
    lastDay: '',      // 上一次采样所属的自然日
    // 当前采集的是哪个 Trae 账号（换号先存档再切换、换回装回存档，见 poll()）
    accountKey: '',
    accountLabel: '',
    packUsed: {},     // 当前账号各积分包的已用基线 { [entitlement_id]: used }
    accounts: {},     // 多账号独立基线表 { [accountKey]: { accountLabel, lastSeen, lastDay, packUsed, total, consumed, generalConsumed, balance, pools, updatedAt } }
    recovered20261023: false,
    total: 0,
    consumed: 0,
    generalConsumed: 0,
    balance: 0,
    // { product_id: { packs, limit, used, remaining } } —— 账户积分池按 product_id 拆分，供界面核对
    pools: {},
    connected: false,
    lastError: null,
    updatedAt: 0,
  };
  let saving = false;
  let loaded = false;
  let timer = null;
  let stopped = true;
  let lastPrimaryMtime = 0;

  function mergeDayUsed(target, src) {
    if (!src || typeof src !== 'object') return;
    for (const [k, v] of Object.entries(src)) {
      const n = Number(v);
      if (dayRE.test(k) && Number.isFinite(n) && n > 0) {
        target[k] = Math.max(Number(target[k]) || 0, n);
      }
    }
  }

  function mergeHourUsed(target, src) {
    if (!src || typeof src !== 'object') return;
    for (const [k, arr] of Object.entries(src)) {
      if (!dayRE.test(k) || !Array.isArray(arr)) continue;
      const dst = Array.isArray(target[k]) && target[k].length === 24
        ? target[k]
        : (target[k] = new Array(24).fill(0));
      for (let i = 0; i < 24; i++) {
        const n = Number(arr[i]);
        if (Number.isFinite(n) && n > 0) dst[i] = Math.max(Number(dst[i]) || 0, n);
      }
    }
  }

  function ingestAccountSnapshot(raw) {
    if (!raw || typeof raw !== 'object') return;
    mergeDayUsed(state.dayUsed, raw.dayUsed);
    mergeHourUsed(state.hourUsed, raw.hourUsed);
    const key = typeof raw.accountKey === 'string' ? raw.accountKey : '';
    if (!key) return;
    const prev = state.accounts[key] || {};
    const prevTs = Number(prev.updatedAt) || 0;
    const rawTs = Number(raw.updatedAt) || 0;
    if (!state.accounts[key] || rawTs >= prevTs) {
      state.accounts[key] = {
        accountLabel: typeof raw.accountLabel === 'string' ? raw.accountLabel : (prev.accountLabel || ''),
        lastSeen: Number.isFinite(Number(raw.lastSeen)) ? Number(raw.lastSeen) : (prev.lastSeen ?? null),
        lastDay: typeof raw.lastDay === 'string' && raw.lastDay ? raw.lastDay : (prev.lastDay || ''),
        packUsed: (raw.packUsed && typeof raw.packUsed === 'object')
          ? { ...(prev.packUsed || {}), ...raw.packUsed }
          : (prev.packUsed || {}),
        total: Number.isFinite(Number(raw.total)) ? Number(raw.total) : (prev.total || 0),
        consumed: Number.isFinite(Number(raw.consumed)) ? Number(raw.consumed) : (prev.consumed || 0),
        generalConsumed: Number.isFinite(Number(raw.generalConsumed)) ? Number(raw.generalConsumed) : (prev.generalConsumed || 0),
        balance: Number.isFinite(Number(raw.balance)) ? Number(raw.balance) : (prev.balance || 0),
        pools: (raw.pools && typeof raw.pools === 'object') ? raw.pools : (prev.pools || {}),
        updatedAt: Math.max(prevTs, rawTs),
      };
    }
  }

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      // v4 → v5 迁移：消耗口径从「只看 product 208」改成「通用积分池全部包」。dayBase 存的是
      // 累计消耗值，口径一变历史值就无法换算 —— 跨口径相减会凭空造出当天的消耗，所以只继承与
      // 口径无关的字段，dayBase 与 samples 重建（历史逐日积分从今天开始重新累积）。
      const v4 = raw && typeof raw === 'object' && raw.schemaVersion === 4;
      if (raw && typeof raw === 'object' && (raw.schemaVersion === SCHEMA_VERSION || v4)) {
        if (!v4 && Array.isArray(raw.samples)) state.samples = raw.samples;
        if (Number.isFinite(raw.total)) state.total = raw.total;
        if (Number.isFinite(raw.consumed)) state.consumed = raw.consumed;
        if (!v4 && Number.isFinite(raw.generalConsumed)) state.generalConsumed = raw.generalConsumed;
        if (Number.isFinite(raw.balance)) state.balance = raw.balance;
        if (typeof raw.connected === 'boolean') state.connected = raw.connected;
        if (typeof raw.lastError === 'string') state.lastError = raw.lastError;
        if (Number.isFinite(raw.updatedAt)) state.updatedAt = raw.updatedAt;
        if (!v4 && raw.dayBase && typeof raw.dayBase === 'object') state.dayBase = raw.dayBase;
        if (!v4 && raw.dayBaseAll && typeof raw.dayBaseAll === 'object') {
          state.dayBaseAll = raw.dayBaseAll;
        } else if (!v4 && raw.dayBase && typeof raw.dayBase === 'object' && !raw.dayBaseAll) {
          // 5.0 的中间版本把新口径的当日基线写进了 dayBase，并丢弃了历史。把它挪回 dayBaseAll，
          // 历史稍后由 LEGACY_DAY_BASE 一次性回填。
          state.dayBaseAll = raw.dayBase;
          state.dayBase = {};
        }
        if (raw.backfilledLegacy === true) state.backfilledLegacy = true;
        if (typeof raw.accountKey === 'string') state.accountKey = raw.accountKey;
        if (typeof raw.accountLabel === 'string') state.accountLabel = raw.accountLabel;
        if (raw.dayUsed && typeof raw.dayUsed === 'object') state.dayUsed = raw.dayUsed;
        if (raw.hourUsed && typeof raw.hourUsed === 'object') state.hourUsed = raw.hourUsed;
        if (Number.isFinite(raw.lastSeen)) state.lastSeen = raw.lastSeen;
        if (typeof raw.lastDay === 'string') state.lastDay = raw.lastDay;
        if (raw.packUsed && typeof raw.packUsed === 'object') state.packUsed = raw.packUsed;
        if (raw.pools && typeof raw.pools === 'object') state.pools = raw.pools;
        if (raw.accounts && typeof raw.accounts === 'object') state.accounts = raw.accounts;
        if (raw.recovered20261023 === true) state.recovered20261023 = true;
        ingestAccountSnapshot(raw);
      }
    } catch {}
    // 合并同目录下已有的分账号存档（trae-points.json.<account>.json），确保历史逐日消耗不因换号丢失
    try {
      const dir = path.dirname(statePath);
      const prefix = path.basename(statePath) + '.';
      for (const fn of fs.readdirSync(dir)) {
        if (!fn.startsWith(prefix) || !fn.endsWith('.json')) continue;
        try {
          const snap = JSON.parse(fs.readFileSync(path.join(dir, fn), 'utf8'));
          ingestAccountSnapshot(snap);
        } catch {}
      }
    } catch {}
    try {
      // 一次性回填旧口径的历史逐日基线（只做一次，结果落到 state 里持久化）。
      if (!state.backfilledLegacy) {
        for (const [k, v] of Object.entries(LEGACY_DAY_BASE)) {
          if (state.dayBase[k] == null) state.dayBase[k] = v;
        }
        state.backfilledLegacy = true;
      }
      // 一次性恢复（幂等）：补回 2026-10-14 换号事故与 2026-10-23 多客户端遮蔽事故漏采的逐日历史。
      applyRecovery20261014();
      applyRecovery20261023();
      // 今日小时台账补齐：dayUsed 里今天已有消耗、hourUsed 还没跟上（重启前采样的
      // 小时归属缺失）→ 差额记到当前小时，保证「今日 24 小时柱的积分合计」=
      // 「今日积分合计」。只补差额，幂等，重启多少次都不会重复累加。
      const todayNow = dayKey(Date.now());
      const usedNow = Number.isFinite(state.dayUsed && state.dayUsed[todayNow]) ? state.dayUsed[todayNow] : 0;
      if (usedNow > 0) {
        const hours0 = (state.hourUsed[todayNow] = state.hourUsed[todayNow] || new Array(24).fill(0));
        const have = hours0.reduce((sum, v) => sum + (Number(v) || 0), 0);
        if (usedNow > have + 1e-6) {
          hours0[new Date().getHours()] = Math.round(((Number(hours0[new Date().getHours()]) || 0) + (usedNow - have)) * 10000) / 10000;
        }
      }
      // 迁移：老版本没有基线时，用已有快照回填今日基线，避免升级瞬间清零
      const d = dayKey(Date.now());
      if (state.dayBaseAll[d] == null) {
        for (let i = state.samples.length - 1; i >= 0; i--) {
          if (dayKey(state.samples[i].ts) === d) { state.dayBaseAll[d] = state.samples[i].generalConsumed; break; }
        }
      }
    } catch {}
  }

  let lastSavedSig = '';
  function save() {
    if (saving) return;
    // 数值没变化就不写盘：轮询很勤，samples 的时间戳每轮都变，不能整包比对
    const sig = JSON.stringify([
      state.connected, state.lastError, state.accountKey, state.accountLabel,
      state.total, state.consumed, state.generalConsumed, state.balance,
      state.dayBase, state.dayBaseAll, state.backfilledLegacy,
      state.dayUsed, state.hourUsed, state.lastSeen, state.lastDay,
      state.packUsed, state.pools, state.accounts, state.recovered20261023,
    ]);
    if (sig === lastSavedSig) return;
    saving = true;
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const tmp = path.join(STATE_DIR, `.trae-points.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, statePath);
      lastSavedSig = sig;
    } catch {} finally {
      saving = false;
    }
  }

  // ★ 采样累加：优先按独立积分包（packUsed[entitlement_id]）计算正向增量，天然免疫
  //   每日 07:10 旧签到包过期下架导致的总账回落；未传 packUsed 时退化为 cur 与 lastSeen 差值。
  //   每个账号在 state.accounts[accountKey] 维护各自的 packUsed / lastSeen / lastDay，
  //   切换账号绝不清空 dayUsed / hourUsed，也不会把切换前的已消耗当成新基线吞掉。
  function applySample(cur, now = Date.now(), packUsed = null, accountKey = state.accountKey) {
    const value = Number(cur);
    if (!Number.isFinite(value)) return 0;
    const day = dayKey(now);
    if (!state.dayUsed || typeof state.dayUsed !== 'object') state.dayUsed = {};
    if (!Number.isFinite(state.dayUsed[day])) state.dayUsed[day] = 0;
    if (!state.hourUsed || typeof state.hourUsed !== 'object') state.hourUsed = {};
    if (!state.accounts || typeof state.accounts !== 'object') state.accounts = {};

    const dayChanged = state.lastDay !== day;
    if (dayChanged) {
      state.lastDay = day;
      // 跨天只修剪超过 35 天的旧桶，历史逐日保留（面板近 7/30 天区间靠它）。
      const dayKeys = Object.keys(state.dayUsed).sort();
      while (dayKeys.length > 35) delete state.dayUsed[dayKeys.shift()];
      const hourKeys = Object.keys(state.hourUsed).sort();
      while (hourKeys.length > 35) delete state.hourUsed[hourKeys.shift()];
    }

    const key = typeof accountKey === 'string' ? accountKey : '';
    const acc = key
      ? (state.accounts[key] = state.accounts[key] || {
          accountLabel: key === state.accountKey ? state.accountLabel : '',
          lastSeen: key === state.accountKey ? state.lastSeen : null,
          lastDay: key === state.accountKey ? (dayChanged ? '' : state.lastDay) : '',
          packUsed: key === state.accountKey && state.packUsed ? { ...state.packUsed } : {},
          total: 0,
          consumed: 0,
          generalConsumed: 0,
          balance: 0,
          pools: {},
          updatedAt: 0,
        })
      : null;

    let delta = 0;
    const hasPackMap = packUsed && typeof packUsed === 'object' && Object.keys(packUsed).length > 0;
    if (hasPackMap) {
      const prevPacks = (acc && acc.packUsed && typeof acc.packUsed === 'object' && Object.keys(acc.packUsed).length > 0)
        ? acc.packUsed
        : ((!key || key === state.accountKey) && state.packUsed && typeof state.packUsed === 'object' && Object.keys(state.packUsed).length > 0
            ? state.packUsed
            : null);
      const prevDay = (acc && acc.lastDay) || ((!key || key === state.accountKey) ? state.lastDay : '');
      const prevSeen = (acc && Number.isFinite(acc.lastSeen))
        ? acc.lastSeen
        : ((!key || key === state.accountKey) && Number.isFinite(state.lastSeen) ? state.lastSeen : null);
      // 只要该账号此前已有包基线（prevPacks），且上次采样在今天或昨天（间隔 ≤1 天），
      // 逐包计算正增量：旧包过期消失不会产生负值，新包或存量包用掉的积分精确计入今日。
      const dayGap = (prevDay && dayRE.test(prevDay)) ? Math.round((parseDay(day) - parseDay(prevDay)) / 86400000) : 999;
      if (prevPacks && dayGap >= 0 && dayGap <= 1) {
        for (const [pid, u] of Object.entries(packUsed)) {
          const uNum = Number(u) || 0;
          if (Object.prototype.hasOwnProperty.call(prevPacks, pid)) {
            const diff = uNum - (Number(prevPacks[pid]) || 0);
            if (diff > 0) delta += diff;
          } else if (dayGap === 0 && uNum > 0) {
            delta += uNum;
          }
        }
      } else if (prevDay === day && Number.isFinite(prevSeen) && value > prevSeen) {
        delta = value - prevSeen;
      }
      if (acc) acc.packUsed = { ...packUsed };
      if (!key || key === state.accountKey) state.packUsed = { ...packUsed };
    } else {
      // 未传 packUsed（如单元测试直接调 _applySample(cur, now)）：维持单序列同日正向累加
      const prevSeen = acc ? acc.lastSeen : state.lastSeen;
      const prevDay = acc ? acc.lastDay : (dayChanged ? '' : day);
      if (!dayChanged && prevDay === day && Number.isFinite(prevSeen) && value > prevSeen) {
        delta = value - prevSeen;
      }
    }

    if (delta > 0) {
      delta = Math.round(delta * 10000) / 10000;
      state.dayUsed[day] = Math.round(((state.dayUsed[day] || 0) + delta) * 10000) / 10000;
      const hours = (state.hourUsed[day] = state.hourUsed[day] || new Array(24).fill(0));
      const h = new Date(now).getHours();
      hours[h] = Math.round(((Number(hours[h]) || 0) + delta) * 10000) / 10000;
    }

    if (acc) {
      acc.lastSeen = value;
      acc.lastDay = day;
      acc.updatedAt = now;
    }
    if (!key || key === state.accountKey) {
      state.lastSeen = value;
      state.lastDay = day;
    }
    return delta;
  }

  function todayConsumed() {
    const used = state.dayUsed && state.dayUsed[dayKey(Date.now())];
    return Number.isFinite(used) && used > 0 ? used : 0;
  }

  // 每日积分消耗：某天的消耗 ≈ 次日的首采基线 − 当天首采基线（基线是每天第一次
  // 采到的累计值），今天用实时值。dayBase 只留最近 35 天，更早的日期拿不到。
  // 一个序列内部的相邻日差值。绝不跨序列相减：dayBase(旧口径) 与 dayBaseAll(新口径)
  // 的累计值基准不同，跨着减会凭空造出一天上千点的消耗。
  function seriesDeltas(base, out) {
    const keys = Object.keys(base || {}).sort();
    for (let i = 0; i + 1 < keys.length; i++) {
      const delta = base[keys[i + 1]] - base[keys[i]];
      if (delta > 0) out[keys[i]] = Math.round(delta * 100) / 100;
    }
  }

  function pointsByDay() {
    const out = {};
    seriesDeltas(state.dayBase, out);    // 旧口径（product 208）历史，若有
    // 兜底：dayBaseAll 自己的相邻日首采基线差，补桌宠没采样到的天（关闭/换号间隙）。
    // 账期重置会让差值为负，seriesDeltas 自动跳过——宁可缺一天也不造假数。
    seriesDeltas(state.dayBaseAll, out);
    // 新口径（最准）：逐次采样累加，覆盖上面的兜底值（免疫账期重置）
    for (const [day, used] of Object.entries(state.dayUsed || {})) {
      if (Number.isFinite(used) && used > 0) out[day] = Math.round(used * 100) / 100;
    }
    const today = todayConsumed();
    if (today > 0) out[dayKey(Date.now())] = Math.round(today * 100) / 100;
    return out;
  }

  // 只要历史上成功采到过一次（updatedAt > 0），就始终 available: true：
  // 拉取临时失败时显示上一次的已知值（并给出 stale 标记），而不是把整行隐藏
  // —— 隐藏会让人以为「功能坏了 / 看不到了」。
  function displayRows() {
    const today = todayConsumed();
    const everOk = Number.isFinite(state.updatedAt) && state.updatedAt > 0;
    if (!state.connected && !everOk) {
      return {
        available: false,
        stale: false,
        account: state.accountLabel || '',
        balance: '--',
        consumed: '--',
        today: '--',
        byDay: {},
        hourPoints: [],
        pools: {},
        updated: toDisplayTime(state.updatedAt),
        error: state.lastError || 'not-signed-in',
      };
    }
    return {
      available: true,
      stale: state.connected !== true,
      account: state.accountLabel || '',
      balance: String(state.balance),
      consumed: String(Math.floor(state.generalConsumed * 100) / 100),
      today: String(Math.floor(today * 100) / 100),
      byDay: pointsByDay(),
      // 今日积分的小时台账（24 长数组，单位分）：给「今日 24 小时柱」的费用视图用
      hourPoints: (state.hourUsed || {})[dayKey(Date.now())] || [],
      pools: state.pools || {},
      updated: toDisplayTime(state.updatedAt),
      error: state.connected ? null : state.lastError,
    };
  }

  function getStats() {
    const today = todayConsumed();
    return {
      connected: state.connected,
      balance: state.balance,
      total: state.total,
      consumed: Math.floor(state.generalConsumed * 100) / 100,
      consumedToday: Math.floor(today * 100) / 100,
      updatedAt: state.updatedAt,
      lastError: state.lastError,
      pools: state.pools || {},
      samples: state.samples.slice(-40),
    };
  }

  // 换号时把旧账号的当前内存态存档到「trae-points.json.<账号片段>.json」及 state.accounts。
  // 直接序列化内存中的 state（避免 save() 尚未落盘时 copyFileSync 拷出磁盘旧快照）。
  function archiveForAccount(key) {
    if (!key) return;
    try {
      state.accounts[key] = {
        ...(state.accounts[key] || {}),
        accountLabel: state.accountLabel || '',
        lastSeen: state.lastSeen,
        lastDay: state.lastDay,
        packUsed: { ...(state.packUsed || {}) },
        total: state.total,
        consumed: state.consumed,
        generalConsumed: state.generalConsumed,
        balance: state.balance,
        pools: state.pools || {},
        updatedAt: state.updatedAt || Date.now(),
      };
      const safe = String(key).replace(/[^0-9a-zA-Z]+/g, '_').slice(0, 60);
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(`${statePath}.${safe}.json`, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    } catch {}
  }

  // 换回某个账号时，把它的账号级基线装回来（lastSeen / lastDay / packUsed / 余额与积分包），
  // 而逐日/逐小时消耗台账（dayUsed / hourUsed）采用 max 合并，绝不因为换号抹掉另一个账号
  // 在当天或近 30 天内已经产生的消耗。
  function restoreForAccount(key) {
    if (!key) return false;
    let raw = null;
    try {
      const safe = String(key).replace(/[^0-9a-zA-Z]+/g, '_').slice(0, 60);
      raw = JSON.parse(fs.readFileSync(`${statePath}.${safe}.json`, 'utf8'));
    } catch {}
    if (raw && typeof raw === 'object') {
      ingestAccountSnapshot(raw);
    }
    const acc = state.accounts && state.accounts[key];
    if (!acc && (!raw || typeof raw !== 'object')) return false;
    const src = acc || raw;
    const numOf = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const ls = numOf(src.lastSeen);
    state.lastSeen = ls;
    state.lastDay = typeof src.lastDay === 'string' ? src.lastDay : '';
    state.packUsed = (src.packUsed && typeof src.packUsed === 'object') ? { ...src.packUsed } : {};
    const total = numOf(src.total);
    if (total !== null) state.total = total;
    const consumed = numOf(src.consumed);
    if (consumed !== null) state.consumed = consumed;
    const gen = numOf(src.generalConsumed);
    if (gen !== null) state.generalConsumed = gen;
    const bal = numOf(src.balance);
    if (bal !== null) state.balance = bal;
    if (src.pools && typeof src.pools === 'object') state.pools = src.pools;
    state.samples = []; // 快照是诊断用时间线，跨账号不混用
    state.backfilledLegacy = true;
    applyRecovery20261014();
    applyRecovery20261023();
    return true;
  }

  // 把 2026-10-14 换号事故丢掉的 A 账号逐日历史补回当前状态（幂等，可重复调用）。
  function applyRecovery20261014() {
    if (!state.dayUsed || typeof state.dayUsed !== 'object') state.dayUsed = {};
    if (!Number.isFinite(state.dayUsed['2026-10-13'])) state.dayUsed['2026-10-13'] = RECOVER_20261014.dayUsed1013;
    const cur14 = Number.isFinite(state.dayUsed['2026-10-14']) ? state.dayUsed['2026-10-14'] : 0;
    state.dayUsed['2026-10-14'] = Math.max(cur14, RECOVER_20261014.dayUsed1014Min);
    for (const [k, v] of Object.entries(RECOVER_20261014.dayBaseAll)) {
      if (state.dayBaseAll[k] == null) state.dayBaseAll[k] = v;
    }
  }

  // 把 2026-10-23 因 TRAE SOLO CN 遮蔽 Trae CN 漏采的 B 账号消耗（10-22 下午 16.408 分、
  // 10-23 上午 20.6556 分）补回，并初始化 B 账号的积分包已用基线（幂等）。
  function applyRecovery20261023() {
    if (!state.dayUsed || typeof state.dayUsed !== 'object') state.dayUsed = {};
    if (!state.hourUsed || typeof state.hourUsed !== 'object') state.hourUsed = {};
    if (!state.accounts || typeof state.accounts !== 'object') state.accounts = {};
    state.dayUsed['2026-10-22'] = Math.max(Number(state.dayUsed['2026-10-22']) || 0, RECOVER_20261023.dayUsed1022Min);
    state.dayUsed['2026-10-23'] = Math.max(Number(state.dayUsed['2026-10-23']) || 0, RECOVER_20261023.dayUsed1023Min);
    const hours23 = Array.isArray(state.hourUsed['2026-10-23']) && state.hourUsed['2026-10-23'].length === 24
      ? state.hourUsed['2026-10-23']
      : (state.hourUsed['2026-10-23'] = new Array(24).fill(0));
    hours23[9] = Math.max(Number(hours23[9]) || 0, RECOVER_20261023.hour9Min);
    hours23[10] = Math.max(Number(hours23[10]) || 0, RECOVER_20261023.hour10Min);

    if (!state.recovered20261023) {
      const keyB = RECOVER_20261023.accountKeyB;
      const prevB = state.accounts[keyB] || {};
      const mergedPacks = { ...RECOVER_20261023.seedPackUsedB };
      if (prevB.packUsed && typeof prevB.packUsed === 'object') {
        for (const [pid, val] of Object.entries(prevB.packUsed)) {
          mergedPacks[pid] = Math.max(Number(mergedPacks[pid]) || 0, Number(val) || 0);
        }
      }
      state.accounts[keyB] = {
        ...prevB,
        accountLabel: prevB.accountLabel || RECOVER_20261023.accountLabelB,
        lastSeen: Math.max(Number(prevB.lastSeen) || 0, RECOVER_20261023.seedLastSeenB),
        lastDay: '2026-10-23',
        packUsed: mergedPacks,
      };
      if (state.accountKey === keyB) {
        state.packUsed = { ...mergedPacks };
        state.lastSeen = state.accounts[keyB].lastSeen;
        state.lastDay = '2026-10-23';
      }
      state.recovered20261023 = true;
    }
  }

  async function fetchAccountSummary(authItem) {
    const ctrl = new AbortController();
    const abortTimer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(BALANCE_URL, {
        method: 'POST',
        headers: {
          'Authorization': 'Cloud-IDE-JWT ' + authItem.token,
          'Content-Type': 'application/json',
          ...(authItem.region ? { 'X-User-Region': authItem.region } : {}),
        },
        body: '{}',
        signal: ctrl.signal,
      });
      let data = {};
      try { data = await res.json(); } catch { data = {}; }
      const code = data && data.code != null ? data.code : 0;
      if (res.status === 401 || code === 401) {
        return { ok: false, error: 'not-signed-in', auth: authItem };
      }
      if (res.status !== 200 || code !== 0) {
        return { ok: false, error: 'http-' + (data.message || res.status), auth: authItem };
      }
      const summary = parseSummary(data);
      if (summary.total <= 0) {
        return { ok: false, error: 'no-data', auth: authItem };
      }
      return { ok: true, summary, auth: authItem };
    } catch {
      return { ok: false, error: 'network', auth: authItem };
    } finally {
      clearTimeout(abortTimer);
    }
  }

  async function poll() {
    load();
    const authList = parseAllAuth();
    if (!authList.length) {
      state.connected = false;
      state.lastError = 'not-signed-in';
      save();
      return;
    }
    const now = Date.now();
    const results = await Promise.all(authList.map((a) => fetchAccountSummary(a)));
    const okResults = results.filter((r) => r.ok);
    if (!okResults.length) {
      state.connected = false;
      state.lastError = results[0].error || 'network';
      save();
      return;
    }

    // 对所有在线的本机 Trae 账号更新各自的包基线与当日增量，确保多客户端切换/并行使用时
    // 任何一个账号产生的消耗都不会漏记，且切换瞬间包基线始终处于最新状态。
    let consumingResult = null;
    for (const r of okResults) {
      const key = r.auth.accountKey;
      const delta = applySample(r.summary.generalConsumed, now, r.summary.packUsed, key);
      const acc = state.accounts[key] || (state.accounts[key] = {});
      acc.accountLabel = r.auth.accountLabel;
      acc.total = r.summary.total;
      acc.consumed = r.summary.consumed;
      acc.generalConsumed = r.summary.generalConsumed;
      acc.balance = Math.max(0, Math.round(r.summary.generalBalance));
      acc.pools = r.summary.pools || {};
      acc.updatedAt = now;
      if (delta > 0 && !consumingResult) consumingResult = r;
    }

    // 决定当前主显示账号：
    //   1. 若本轮某个账号刚产生了实际积分消耗（delta > 0），优先显示正在消耗的这个账号；
    //   2. 若最新 storage.json 的修改时间比上次记录更新（用户刚登录/切号），切到 storage.json 最新的账号；
    //   3. 否则保持当前已选账号（若仍在线），默认取 storage.json 最新的账号（okResults[0]）。
    const primary = okResults[0];
    const primaryMtimeChanged = primary.auth.mtimeMs > lastPrimaryMtime + 1;
    if (primary.auth.mtimeMs > lastPrimaryMtime) lastPrimaryMtime = primary.auth.mtimeMs;

    let active = primary;
    if (consumingResult) {
      active = consumingResult;
    } else if (!primaryMtimeChanged && state.accountKey) {
      const keep = okResults.find((r) => r.auth.accountKey === state.accountKey);
      if (keep) active = keep;
    }

    const s = active.summary;
    const auth = active.auth;
    const storedBase = Math.max(0, ...Object.values(state.dayBaseAll || {}).map(Number).filter((n) => Number.isFinite(n)));
    const changedAccount = (state.accountKey && state.accountKey !== auth.accountKey)
      || (!state.accountKey && storedBase > s.generalConsumed + 1);
    if (changedAccount) {
      if (state.accountKey) archiveForAccount(state.accountKey);
      restoreForAccount(auth.accountKey);
      archiveForAccount(auth.accountKey); // 换入的新账号也立即存档
    }

    state.accountKey = auth.accountKey;
    state.accountLabel = auth.accountLabel;
    state.packUsed = { ...(s.packUsed || {}) };
    state.lastSeen = s.generalConsumed;
    state.lastDay = dayKey(now);
    state.updatedAt = now;
    state.total = s.total;
    state.consumed = s.consumed;
    state.generalConsumed = s.generalConsumed;
    state.balance = Math.max(0, Math.round(s.generalBalance));
    state.pools = s.pools || {};

    const d = dayKey(now);
    if (state.dayBaseAll[d] == null) state.dayBaseAll[d] = s.generalConsumed;
    for (const map of [state.dayBase, state.dayBaseAll]) {
      const keys = Object.keys(map).sort();
      while (keys.length > 35) delete map[keys.shift()];
    }
    while (state.samples.length >= KEEP_SAMPLES) state.samples.shift();
    state.samples.push({ ts: now, generalConsumed: s.generalConsumed });
    state.connected = true;
    state.lastError = null;
    // archiveForAccount 只在换号分支做(上面 changedAccount):这里原来每轮无条件
    // 存档,等于每 10s 写一个 19KB 快照文件,纯磁盘写放大;save() 自带签名去重。
    save();
  }

  // 自排程轮询:上一轮 poll 完(含 15s 超时)才排下一轮,天然防重入;
  // 旧的 setInterval 在网络慢时会并发重入(15s 超时 > 10s 间隔)。
  function start(intervalMs) {
    load();
    const ms = Number(intervalMs) > 0 ? Number(intervalMs) : pollMs;
    stopped = false;
    const tick = async () => {
      if (stopped) return;
      try {
        await poll();
      } catch { /* 单轮失败静默,下一轮重试 */ }
      if (options.onUpdate) { try { options.onUpdate(); } catch {} }
      if (stopped) return;
      timer = setTimeout(tick, ms);
      if (timer && timer.unref) timer.unref();
    };
    stop();
    stopped = false;
    tick();
  }

  function stop() {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
  }

  return { start, stop, poll, getStats, displayRows, _state: state, _applySample: applySample };
}

module.exports = { createTraePoints };