'use strict';

// 每日自动签到（Trae + WorkBuddy）—— 集成进 AgentPaw 主进程。
//
// 来源：独立工具 TraeCheckin（trae_checkin_app/src/main/auth-core.js /
// buddy-core.js），核心领取逻辑原样移植，零外部依赖（仅 Node 内置模块）。
// 原工具的 postJson 用全局 fetch，这里统一改走 https 模块，避免依赖
// Electron 内置 Node 的 fetch 可用性。
//
// 行为：
//   - 每天到点自动领取：Trae 每日积分 + WorkBuddy 每日积分（多账号逐个领）。
//   - 启动追赶：桌宠晚于设定时间启动且今天没签 → 启动 90s 后补签。
//   - 失败重试：每 10 分钟一次，每天最多 6 次尝试，次日重置。
//   - 状态持久化：~/.agentpaw/checkin-state.json（设置 + 今日结果 + 历史 200 条）。
//   - 全程只读本机登录态文件，不上传任何数据，不修改登录文件。

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const { STATE_DIR } = require('./paths');

// ── 状态持久化 ────────────────────────────────────────────────────────────────

const STATE_PATH = path.join(STATE_DIR, 'checkin-state.json');
const HISTORY_LIMIT = 200;
// 默认关闭：这是「代替用户操作第三方账号每日领取」的自动化，不该在用户没做过
// 任何选择的情况下自己跑起来（首次安装就带凭据请求厂商接口，风险和条款责任都
// 落在用户身上）。已有 checkin-state.json 的老用户会沿用文件里存着的 enabled，
// 不受这次默认值调整影响。
const DEFAULT_SETTINGS = { enabled: false, hour: 9, minute: 30 };
const TICK_MS = 60 * 1000;          // 每分钟看一眼到没到点
const FIRST_TICK_MS = 90 * 1000;    // 启动后 90s 做第一次判断（等网络/客户端就绪）
const RETRY_MS = 10 * 60 * 1000;    // 失败后 10 分钟重试
const MAX_ATTEMPTS = 6;             // 每天最多尝试次数（含首次）

function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function loadState() {
  const fresh = () => ({ schema: 1, settings: { ...DEFAULT_SETTINGS }, today: { date: dateKey(), trae: null, workbuddy: null }, attemptsToday: 0, lastAttemptAt: 0, history: [] });
  try {
    const d = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (!d || typeof d !== 'object') return fresh();
    d.settings = Object.assign({}, DEFAULT_SETTINGS, d.settings || {});
    if (!d.today || typeof d.today !== 'object') d.today = { date: dateKey(), trae: null, workbuddy: null };
    if (!Array.isArray(d.history)) d.history = [];
    if (!Number.isFinite(d.attemptsToday)) d.attemptsToday = 0;
    return d;
  } catch {
    return fresh();
  }
}

function saveState(st) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = STATE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_PATH);
  } catch { /* 忽略写失败 */ }
}

// ══════════════════════════════════════════════════════════════════════════════
// Trae 每日积分领取（移植自 auth-core.js）
// ══════════════════════════════════════════════════════════════════════════════

// 从 storage.json 键名(iCubeAuthInfo://icube-dc:<id>)提取设备id
function deviceIdFromStorage(storagePath) {
  try {
    const d = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    const key = Object.keys(d).find((k) => k.includes('icube-dc:'));
    if (!key) return '';
    return key.split('icube-dc:')[1] || '';
  } catch { return ''; }
}

// 组装设备环境头(claim 接口校验, 缺失会返回 code:9004)
function ugDeviceHeaders(storagePath) {
  const id = deviceIdFromStorage(storagePath);
  const h = {};
  if (id) h['x-device-id'] = id;
  if (os.type() === 'Windows_NT') h['x-device-type'] = 'Windows';
  else if (os.type() === 'Darwin') h['x-device-type'] = 'macOS';
  else h['x-device-type'] = os.type();
  if (os.release()) h['x-os-version'] = os.release();
  return h;
}

const TRAE_STATUS_PATH = '/trae/api/v2/ug/checkin_credits/status';
const TRAE_CLAIM_PATH = '/trae/api/v2/ug/checkin_credits/claim';
const TRAE_HOST = 'api.trae.cn';
const AUTH_KEY = 'iCubeAuthInfo://icube.cloudide';

// 官方 KDF 常量
const URE = [82,9,106,213,48,54,165,56,191,64,163,158,129,243,215,251,124,227,57,130,155,47,255,135,52,142,67,68,196,222,233,203,84,123,148,50,166,194,35,61,238,76,149,11,66,250,195,78,8,46,161,102,40,217,36,178,118,91,162,73,109,139,209,37];
const DRE = [31,221,168,51,136,7,199,49,177,18,16,89,39,128,236,95,96,81,127,169,25,181,74,13,45,229,122,159,147,201,156,239,160,224,59,77,174,42,245,176,200,235,187,60,131,83,153,97,23,43,4,126,186,119,214,38,225,105,20,99,85,33,12,125];

function sha512(buf) {
  return crypto.createHash('sha512').update(Buffer.from(buf)).digest();
}

// 解密登录态, 返回 auth JSON 字符串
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

// 环境兜底：个别启动方式（计划任务/被裁剪的 shell）可能没有 APPDATA，
// 用标准路径补齐，保证登录态探测在任何启动环境下都能工作。
const APPDATA_DIR = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const LOCALAPPDATA_DIR = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

// 候选的 storage.json 路径
function storageCandidates() {
  const base = APPDATA_DIR;
  if (!base) return [];
  const names = ['TRAE SOLO CN', 'TraeWork CN', 'Trae CN', 'Trae', 'Trae SOLO'];
  const out = [];
  for (const n of names) {
    out.push(path.join(base, n, 'User', 'globalStorage', 'storage.json'));
    out.push(path.join(base, n, 'globalStorage', 'storage.json'));
  }
  return out;
}

// 扫描全部候选客户端的 storage.json，按修改时间（mtimeMs）和签发时间（tokenReleaseAt）
// 从新到旧排序，避免未退出的旧客户端（如 TRAE SOLO CN）遮蔽当前正在使用的 Trae CN。
function findAllTraeStorages(explicit) {
  const list = explicit && fs.existsSync(explicit) ? [explicit] : storageCandidates();
  const found = [];
  for (const p of list) {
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
      const uid = String(auth.userId || auth.token.slice(-16));
      const label = (auth.account && auth.account.username) || uid;
      found.push({
        storagePath: p,
        token: auth.token,
        region,
        uid,
        label,
        mtimeMs: Number(st && st.mtimeMs) || 0,
        releaseMs,
      });
    } catch { /* 跳过 */ }
  }
  found.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.releaseMs - a.releaseMs));
  const byUid = new Map();
  for (const item of found) {
    if (!byUid.has(item.uid)) byUid.set(item.uid, item);
  }
  return Array.from(byUid.values());
}

function findTraeStorage(explicit) {
  const all = findAllTraeStorages(explicit);
  return all.length ? all[0].storagePath : null;
}

// 解析登录态, 返回 { token, region }
function parseTraeAuth(storagePath) {
  if (!storagePath) return null;
  try {
    const d = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    const enc = d[AUTH_KEY];
    if (!enc) return null;
    const auth = JSON.parse(decryptAuth(enc));
    if (!auth.token) return null;
    return {
      token: auth.token,
      region: auth.userRegion && auth.userRegion.region ? auth.userRegion.region : '',
    };
  } catch {
    return null;
  }
}

// 查看今日签到状态
async function traeQueryStatus(storagePath) {
  const a = parseTraeAuth(storagePath);
  if (!a) return { ok: false, message: '未找到有效的 Trae 登录态' };
  const r = await httpsJson(TRAE_HOST, TRAE_STATUS_PATH, {
    'Authorization': 'Cloud-IDE-JWT ' + a.token,
    'Content-Type': 'application/json',
    ...(a.region ? { 'X-User-Region': a.region } : {}),
    ...ugDeviceHeaders(storagePath),
  }, 'POST', Buffer.from(JSON.stringify({ req_source: 2 })));
  let d = {};
  try { d = JSON.parse(r.body); } catch { d = {}; }
  if (r.status === 401 || d.code === 401) {
    return { ok: false, message: '登录态已失效，请打开 Trae 客户端重新登录一次' };
  }
  if (r.status !== 200 || (d.code && d.code !== 0)) {
    return { ok: false, message: '查询失败: ' + (d.message || ('HTTP ' + r.status)) };
  }
  return {
    ok: true,
    checkedIn: !!d.checked_in,
    enable: !!d.enable,
    credits: d.credits != null ? Number(d.credits) : 0,
    extra: d.extra_credits != null ? Number(d.extra_credits) : 0,
  };
}

async function traeCheckinOne(sp) {
  const a = parseTraeAuth(sp);
  if (!a) return { ok: false, action: 'fail', credits: 0, message: 'Trae 登录态解析失败，请重新登录 Trae 客户端' };
  const st = await traeQueryStatus(sp);
  if (!st.ok) return { ok: false, action: 'fail', credits: 0, message: st.message };
  if (st.checkedIn) {
    return { ok: true, action: 'already', credits: st.credits, message: '今天已经签过了(当前 ' + st.credits + ' 积分)' };
  }
  if (!st.enable) return { ok: false, action: 'fail', credits: 0, message: '今日签到未开启' };
  const r = await httpsJson(TRAE_HOST, TRAE_CLAIM_PATH, {
    'Authorization': 'Cloud-IDE-JWT ' + a.token,
    'Content-Type': 'application/json',
    ...(a.region ? { 'X-User-Region': a.region } : {}),
    ...ugDeviceHeaders(sp),
  }, 'POST', Buffer.from(JSON.stringify({ req_source: 2 })));
  let d = {};
  try { d = JSON.parse(r.body); } catch { d = {}; }
  if (r.status === 401 || d.code === 401) {
    return { ok: false, action: 'fail', credits: 0, message: '登录态已失效，请打开 Trae 客户端重新登录一次' };
  }
  // claim 必须校验 HTTP 状态:网关 5xx/错误页返回非 JSON 时 d={} ,
  // 旧逻辑 d.code == null 恒成立会误判"领取成功",当天不再补签,积分实际丢失。
  if (r.status === 200 && (d.code === 0 || d.code == null)) {
    const cred = d.data && d.data.credits != null ? Number(d.data.credits) : (st.credits + st.extra);
    return { ok: true, action: 'success', credits: cred, message: '领取成功 +' + cred + ' 积分' };
  }
  return { ok: false, action: 'fail', credits: 0, message: '领取失败: ' + (d.message || ('HTTP ' + r.status)) };
}

// 领取 Trae 每日积分（支持多客户端/多账号逐个领取，主结果以当前最新活跃账号为准）
// ── 便携版 TraeCheckin 结果借用 ──────────────────────────────────────────────
// 独立工具 TraeCheckin-便携版(计划任务 TraeCheckinDaily:每天 07:10 + 登录时运行,
// --autocheckin)每天签 Trae + WorkBuddy,其 buddy-core 已适配新版 WorkBuddy 客户端的
// 加密登录态($wbEncrypted envelope);本文件的内置解析在新格式下只能拿到失效
// token(401)。因此优先读它的当日结果,读不到/没签再走内置逻辑兜底。
const PORTABLE_DIR = path.join(APPDATA_DIR, 'TraeCheckin');
function portableTodayResults() {
  try {
    const hist = JSON.parse(fs.readFileSync(path.join(PORTABLE_DIR, 'history.json'), 'utf8'));
    const arr = Array.isArray(hist) ? hist : (hist.history || hist.entries || []);
    const today = dateKey();
    const isToday = (t) => {
      const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(String(t || ''));
      return !!m && (m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0')) === today;
    };
    const pick = (type) => {
      const row = (Array.isArray(arr) ? arr : []).find((r) => r && r.type === type && isToday(r.time)
        && (r.action === 'success' || r.action === 'already'));
      if (!row) return null;
      return { ok: true, action: row.action, credits: Number(row.credits) || 0, message: '便携版已签(' + row.time + '): ' + (row.message || '') };
    };
    return { trae: pick('Trae'), workbuddy: pick('WorkBuddy') };
  } catch { return { trae: null, workbuddy: null }; }
}

async function traeCheckin() {
  const portable = portableTodayResults();
  if (portable.trae) return portable.trae;
  const all = findAllTraeStorages();
  if (!all.length) return { ok: false, action: 'fail', credits: 0, message: '未找到 Trae 登录文件(storage.json)' };
  let primaryRes = null;
  for (let i = 0; i < all.length; i++) {
    const res = await traeCheckinOne(all[i].storagePath);
    if (i === 0) primaryRes = res;
    else if (!primaryRes.ok && res.ok) primaryRes = res;
  }
  return primaryRes;
}

// ══════════════════════════════════════════════════════════════════════════════
// WorkBuddy 每日积分领取（移植自 buddy-core.js，多账号）
// ══════════════════════════════════════════════════════════════════════════════

const WB_CLAIM = '/billing/meter/daily-checkin';
const WB_DEFAULT_HOST = 'copilot.tencent.com';
const WB_ALREADY_CODES = new Set([10001]);
const WB_ALREADY_WORDS = ['已签到', '已经签到', '明天再来', '已领取', '重复'];

// 定位客户端登录态文件(明文 JSON), 返回候选路径列表
function buddyCandidates() {
  const out = [];
  const seen = new Set();
  const roots = [];
  const bases = [LOCALAPPDATA_DIR, APPDATA_DIR];
  for (const base of bases) {
    if (!base || !fs.existsSync(base)) continue;
    roots.push(base);
    let names = [];
    try { names = fs.readdirSync(base); } catch { continue; }
    for (const n of names) {
      if (/extension|buddy|copilot/i.test(n)) roots.push(path.join(base, n, 'Data'));
    }
  }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let subs = [root];
    try { subs = subs.concat(fs.readdirSync(root).map((s) => path.join(root, s))); } catch { /* ignore */ }
    for (const sub of subs) {
      const ad = path.join(sub, 'auth');
      if (!fs.existsSync(ad)) continue;
      let files = [];
      try { files = fs.readdirSync(ad); } catch { continue; }
      for (const fn of files) {
        if (fn.toLowerCase().endsWith('.info')) {
          const p = path.join(ad, fn);
          if (!seen.has(p)) { seen.add(p); out.push(p); }
        }
      }
    }
  }
  // 主文件(workbuddy-desktop.info)优先, 其余按修改时间新->旧, 避免取到旧备份失效token
  return out.sort((a, b) => {
    const am = path.basename(a);
    const bm = path.basename(b);
    const aMain = !/[.]\d{4}-/.test(am);
    const bMain = !/[.]\d{4}-/.test(bm);
    if (aMain !== bMain) return aMain ? -1 : 1;
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
  });
}

function parseBuddyInfo(text) {
  try {
    const d = JSON.parse(text);
    if (!d || typeof d !== 'object') return null;
    const a = d.auth || {};
    const token = a.accessToken || '';
    if (!token) return null;
    let ac = d.account || {};
    if (!ac.uid) {
      for (const k of ['accounts', 'allAccounts']) {
        const arr = d[k];
        if (Array.isArray(arr)) {
          const hit = arr.find((x) => x && x.uid);
          if (hit) { ac = hit; break; }
        }
      }
    }
    return {
      uid: String(ac.uid || ''),
      nick: ac.nickname || '',
      token,
      domain: a.domain || WB_DEFAULT_HOST,
    };
  } catch { return null; }
}

// 发现全部 WorkBuddy 账号(按 uid 去重, 每个uid取主文件/最新的登录文件)
function findAllBuddyAccounts() {
  const byUid = new Map();
  for (const p of buddyCandidates()) {
    try {
      const info = parseBuddyInfo(fs.readFileSync(p, 'utf8'));
      if (!info || !info.uid) continue;
      if (!byUid.has(info.uid)) byUid.set(info.uid, Object.assign({ path: p }, info));
    } catch { /* 跳过坏文件 */ }
  }
  return Array.from(byUid.values());
}

// 对单个账号执行领取, 返回 { ok, action, credits, message, uid, nick }
async function buddyCheckinOne(info) {
  const host = info.domain || WB_DEFAULT_HOST;
  const r = await httpsJson(host, WB_CLAIM, {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + info.token,
    'X-User-Id': info.uid,
    'X-Domain': host,
    'User-Agent': 'AgentPaw/1.0 (Windows)',
  }, 'POST', Buffer.from('{}'));
  const base = { uid: info.uid, nick: info.nick || '' };
  if (r.err) return Object.assign({ ok: false, action: 'fail', credits: 0, message: '网络请求失败: ' + r.err }, base);
  let data = {};
  try { data = JSON.parse(r.body) || {}; } catch { data = {}; }
  const code = data.code;
  const msg = (data.msg || '').trim();
  if (r.status === 401 || code === 401) {
    return Object.assign({ ok: false, action: 'fail', credits: 0, message: '登录态已失效，请打开 WorkBuddy 客户端重新登录一次' }, base);
  }
  if (code === 0) {
    const d = data.data || {};
    const credit = d.credit != null ? Number(d.credit) : 0;
    const streak = d.streak_days;
    const bits = [];
    if (credit) bits.push('+' + credit + ' 积分');
    if (streak != null) bits.push('连续第 ' + streak + ' 天');
    return Object.assign({ ok: true, action: 'success', credits: credit, message: '领取成功 ' + bits.join(' ') }, base);
  }
  if (WB_ALREADY_CODES.has(code) || WB_ALREADY_WORDS.some((w) => msg.indexOf(w) >= 0) || WB_ALREADY_WORDS.some((w) => r.body.indexOf(w) >= 0)) {
    return Object.assign({ ok: true, action: 'already', credits: 0, message: '今天已经领过了(' + (msg || ('code=' + code)) + ')' }, base);
  }
  return Object.assign({ ok: false, action: 'fail', credits: 0, message: '领取失败: ' + (msg || ('HTTP ' + r.status + ' code=' + code + ' ' + r.body.slice(0, 120))) }, base);
}

// 领取全部 WorkBuddy 账号, 返回 { ok, action, results, message }
async function workbuddyCheckinAll() {
  const portable = portableTodayResults();
  if (portable.workbuddy) {
    return { ok: true, action: 'all', results: [portable.workbuddy], message: '便携版已签: ' + portable.workbuddy.message };
  }
  const list = findAllBuddyAccounts();
  if (!list.length) {
    return { ok: false, action: 'fail', results: [], message: '没找到 WorkBuddy 客户端登录态，请先登录客户端' };
  }
  const results = [];
  for (const info of list) {
    if (!info || !info.token || !info.uid) continue;
    results.push(await buddyCheckinOne(info));
  }
  const ok = results.some((r) => r.ok);
  const msg = results.length === 0
    ? '没有可用的 WorkBuddy 登录态'
    : '共 ' + results.length + ' 个账号, 成功 ' + results.filter((r) => r.action === 'success').length
      + ' / 已领 ' + results.filter((r) => r.action === 'already').length
      + ' / 失败 ' + results.filter((r) => !r.ok).length;
  return { ok: results.length > 0 && ok, action: 'all', results, message: msg };
}

// ══════════════════════════════════════════════════════════════════════════════
// 通用 https JSON 请求（原工具两处分别用 fetch / https，这里统一 https）
// ══════════════════════════════════════════════════════════════════════════════

function httpsJson(host, p, headers, method, bodyBuf) {
  return new Promise((resolve) => {
    const req = https.request({
      host,
      path: p,
      method: method || 'POST',
      timeout: 15000,
      headers,
    }, (res) => {
      let raw = '';
      let settled = false;
      const MAX_BODY_BYTES = 1 * 1024 * 1024; // 签到接口响应远小于此；防失控/恶意主机灌内存
      let tooLarge = false;
      const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
      res.on('data', (c) => {
        if (tooLarge) return;
        raw += c;
        if (raw.length > MAX_BODY_BYTES) {
          tooLarge = true;
          try { req.destroy(); } catch {}
          finish({ status: 0, body: '', err: '响应超过 1MB，已中断' });
        }
      });
      res.on('error', () => finish({ status: 0, body: '', err: '响应中断' }));
      res.on('aborted', () => finish({ status: 0, body: '', err: '响应中断' }));
      res.on('end', () => finish(tooLarge ? { status: 0, body: '', err: '响应超过 1MB，已中断' } : { status: res.statusCode, body: raw, err: null }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '', err: '请求超时(15s)' }); });
    req.on('error', (e) => resolve({ status: 0, body: '', err: e.message }));
    req.end(bodyBuf);
  });
}

// ══════════════════════════════════════════════════════════════════════════════
// 调度器
// ══════════════════════════════════════════════════════════════════════════════

function createCheckin({ onUpdate } = {}) {
  let state = loadState();
  let tickTimer = null;
  let running = false;
  let detectCache = { at: 0, value: null };

  function emit(type, extra) {
    if (typeof onUpdate === 'function') {
      try { onUpdate(Object.assign({ type, status: snapshot() }, extra || {})); } catch { /* 忽略 */ }
    }
  }

  function rollDateIfNeeded() {
    const today = dateKey();
    if (state.today.date !== today) {
      state.today = { date: today, trae: null, workbuddy: null };
      state.attemptsToday = 0;
      state.lastAttemptAt = 0;
      saveState(state);
    }
  }

  // 今天是否还需要签（任一工具没有「成功/已签」结果即视为未完成）
  function pending() {
    rollDateIfNeeded();
    const traeDone = !!(state.today.trae && state.today.trae.ok);
    const wbDone = !!(state.today.workbuddy && state.today.workbuddy.ok);
    return !(traeDone && wbDone);
  }

  function targetMinutes() {
    const h = Math.min(23, Math.max(0, Number(state.settings.hour) || 0));
    const m = Math.min(59, Math.max(0, Number(state.settings.minute) || 0));
    return h * 60 + m;
  }

  async function runOnce(trigger) {
    if (running) return { ok: false, message: '签到正在进行中，请稍候' };
    running = true;
    rollDateIfNeeded();
    const runDate = state.today.date;
    emit('started', { trigger });
    let trae = null;
    let wb = null;
    try {
      trae = await traeCheckin();
    } catch (e) {
      trae = { ok: false, action: 'fail', credits: 0, message: 'Trae 签到异常: ' + (e && e.message) };
    }
    try {
      wb = await workbuddyCheckinAll();
    } catch (e) {
      wb = { ok: false, action: 'fail', results: [], message: 'WorkBuddy 签到异常: ' + (e && e.message) };
    }
    running = false;
    rollDateIfNeeded();
    // 跨午夜竞态防护:网络请求期间跨天时,结果只进历史(记在发起当天),
    // 不覆盖新一天的 today——否则新一天会被误标"已签"而漏签。
    if (dateKey() === runDate) {
      state.today.trae = trae;
      state.today.workbuddy = wb;
      state.attemptsToday = (state.attemptsToday || 0) + 1;
    }
    state.lastAttemptAt = Date.now();
    state.history.unshift({ at: Date.now(), date: runDate, trigger, trae, workbuddy: wb });
    if (state.history.length > HISTORY_LIMIT) state.history.length = HISTORY_LIMIT;
    saveState(state);
    emit('finished', { trigger, trae, workbuddy: wb });
    return { ok: !!(trae && trae.ok) && !!(wb && wb.ok), trae, workbuddy: wb };
  }

  function autoTick() {
    if (!state.settings.enabled || running) return;
    if (!pending()) return;
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    if (mins < targetMinutes()) return;
    if ((state.attemptsToday || 0) >= MAX_ATTEMPTS) return;
    if (state.lastAttemptAt && Date.now() - state.lastAttemptAt < RETRY_MS) return;
    runOnce('auto').catch(() => {});
  }

  // 登录态探测（界面显示用，5 分钟缓存，不发网络请求）
  function detection() {
    if (detectCache.value && Date.now() - detectCache.at < 5 * 60 * 1000) return detectCache.value;
    let trae = false;
    try {
      const sp = findTraeStorage();
      trae = !!(sp && parseTraeAuth(sp));
    } catch { trae = false; }
    const wbAccounts = findAllBuddyAccounts().length;
    detectCache = { at: Date.now(), value: { trae, workbuddyAccounts: wbAccounts } };
    return detectCache.value;
  }

  function snapshot() {
    rollDateIfNeeded();
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    let nextAttemptAt = 0;
    if (state.settings.enabled && pending() && (state.attemptsToday || 0) < MAX_ATTEMPTS) {
      if (mins < targetMinutes()) {
        const t = new Date(now);
        t.setHours(targetMinutes() / 60 | 0, targetMinutes() % 60, 0, 0);
        nextAttemptAt = t.getTime();
      } else if (state.attemptsToday === 0 || Date.now() - state.lastAttemptAt >= RETRY_MS) {
        nextAttemptAt = Date.now();
      } else {
        nextAttemptAt = state.lastAttemptAt + RETRY_MS;
      }
    }
    return {
      settings: { ...state.settings },
      running,
      today: { ...state.today },
      attemptsToday: state.attemptsToday || 0,
      maxAttempts: MAX_ATTEMPTS,
      lastAttemptAt: state.lastAttemptAt || 0,
      nextAttemptAt,
      history: state.history.slice(0, 10),
      detection: detection(),
      statePath: STATE_PATH,
    };
  }

  function setSettings(next) {
    const v = next || {};
    const enabled = v.enabled === undefined ? state.settings.enabled : !!v.enabled;
    let hour = v.hour === undefined ? state.settings.hour : Number(v.hour);
    let minute = v.minute === undefined ? state.settings.minute : Number(v.minute);
    if (!Number.isFinite(hour) || hour < 0 || hour > 23) hour = state.settings.hour;
    if (!Number.isFinite(minute) || minute < 0 || minute > 59) minute = state.settings.minute;
    state.settings = { enabled, hour: Math.round(hour), minute: Math.round(minute) };
    saveState(state);
    emit('settings');
    return snapshot();
  }

  function start() {
    stop();
    // 60s 轮询本身就会在 1 分钟内完成首次判断(原 90s 首跳永远轮不到,双轨已删)
    tickTimer = setInterval(() => { autoTick(); }, TICK_MS);
    if (tickTimer.unref) tickTimer.unref();
  }

  function stop() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  return {
    start,
    stop,
    status: snapshot,
    setSettings,
    runNow: () => runOnce('manual'),
  };
}

module.exports = { createCheckin };
