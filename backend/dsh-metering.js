'use strict';

// DSH (DeepSeek Harness) token ledger — 只读扫描 DSH 自己的会话日志。
//
// 数据源：
//   ~/.dsh-beta/sessions/<workspace>/<session-id>/session.v*.jsonl.zstd
//   （稳定版是 ~/.dsh；两份都存在时都扫，可用 DSH_SESSIONS 覆盖）
//
// 文件是「一行一条 JSON」的追加日志，但落盘时按帧做了 zstd 压缩：整份文件
// 是若干个独立的 zstd 帧首尾相接（不是单个多帧流）。Node 的
// zstdDecompressSync 只解第一帧，所以这里按 magic（28 b5 2f fd）切片逐帧解，
// 并对「压缩数据里恰好出现 magic」的误切做回退（解不出来就把切口往后挪）。
//
// 用量记录在 assistant/message.data.usage：
//   { inputTokens, outputTokens, totalTokens, cacheReadTokens }
// 语义与 Claude 相同：inputTokens 不含缓存，cacheReadTokens 独立；
// totalTokens = input + output + cacheRead（个别 provider 若把缓存算进 input，
// 下面 normalizeUsage 会按 total 判断并剥离，避免重复计价）。
//
// 只读、无网络、无 hook：DSH 即使没在运行也能扫历史；状态事件（桌宠动画）
// 仍需要 DSH 侧装 hook（dsh-hooks-claude-code），这里只做用量 + 最近会话。

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { STATE_DIR } = require('./paths');
const { num, dayKey, modelHistory, hourlyHistory, mergeLifetime } = require('./metering-common');
const { CNY_PER_USD } = require('../shared/money');
const { createMeterQueue } = require('./meter-queue');

// 口径（2026-10-22 用户定稿）：provider='trae' 的记录**不进** token/金额台账——
// Trae 网关上报的 inputTokens 是每轮重发的全量上下文（实测单条 70 万+、cacheRead
// 恒 0、totalTokens 恒 0），与 Trae 实扣积分完全不成比例（4.28 亿 token 只扣了
// 1990 分）。Trae 的消耗只以积分出现（trae-points 采样 = 唯一真账）；DSH 的
// token/金额只统计真实 API 计费通道（xiaomi / deepseek-account / workbuddy…）。
const TRAE_PROVIDER_KEYS = ['trae'];

const STATE_PATH = path.join(STATE_DIR, 'dsh-usage.json');
const PRICING_CACHE_PATH = path.join(STATE_DIR, 'pricing-cache.json');
const PRICING_OVERRIDE_PATH = path.join(STATE_DIR, 'dsh-pricing.json');
// schema 2（2026-10-22）：trae 通道记录不再计入 token/金额（此前把每轮重发的
// 全量上下文按牌价折算，数字虚高一个数量级）。旧台账里混着这部分量，作废重算——
// 会话文件保留 400 天，重建即完整历史（不含 trae 量），lifetime 一并回正。
// schema 3（2026-11-17）：dfmodel 等免费模型别名按 DeepSeek 官方价计价（此前落到
// default 兜底价，缓存读单价高 18 倍，DSH 当日金额虚高 6 倍+）。
// schema 4（2026-11-23）：带日期后缀的 deepseek-v4.1-flash-1017 归一到底价型号
// （models.dev 变体行把缓存读写成 0.15 美元，是官方价的 27 倍），旧台账重算。
const SCHEMA_VERSION = 4;
const DAILY_KEEP_DAYS = 95;
const SESSION_KEEP_DAYS = 400;
const ACTIVITY_WINDOW_MS = 30 * 60 * 1000;
const ZSTD_MAGIC_LE = 0xfd2fb528; // 文件里的字节序是 28 b5 2f fd（小端读出来是 0xfd2fb528）
const ZSTD_MAGIC_BUF = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
let lastFrameFailures = 0; // 每次 performScan 重置,累计本次扫描解不开的 zstd 帧(坏帧诊断)
const TITLE_MAX = 120;

// USD per 1M tokens. 兜底价只在 models.dev 缓存缺失/离线时用到；实际价目优先
// 读 pricing-cache.json（AgentPaw 已有同步逻辑），再读 dsh-pricing.json 覆盖。
// deepseek 兜底 = DeepSeek 官网牌价（2026-10）换算：高峰 输入¥2 / 输出¥8 / 缓存命中¥0.04
// 每百万，空闲时段（工作日 9-12、14-18 之外，含周末）半价——见 offpeak。
const DEFAULT_PRICING = {
  claude:   { input: 3.00,  output: 15.00, cachedInput: 0.30,  cacheWrite: 3.75 },
  deepseek: {
    input: 2 / CNY_PER_USD, output: 8 / CNY_PER_USD, cachedInput: 0.04 / CNY_PER_USD,
    offpeak: { discount: 0.5, windowsBjt: [['09:00', '12:00'], ['14:00', '18:00']], weekdaysOnly: true },
  },
  mimo:     { input: 0.435, output: 0.87,  cachedInput: 0.0036, cacheWrite: 0.5438 },
  gpt:      { input: 1.25,  output: 10.00, cachedInput: 0.125, cacheWrite: 1.5625 },
  default:  { input: 1.00,  output: 4.00,  cachedInput: 0.10,  cacheWrite: 1.25 },
};

function defaultSessionRoots() {
  const home = os.homedir();
  return [path.join(home, '.dsh-beta', 'sessions'), path.join(home, '.dsh', 'sessions')];
}

// 模型 id 归一：去掉日期后缀、provider 前缀与 @tag，便于命中价目表。
function normModelName(model) {
  const s = String(model || '').toLowerCase().trim().split(':')[0];
  if (!s) return '';
  return s.replace(/-\d{8}\b/g, '').replace(/@.*$/, '').split('/').pop() || s;
}

function normalizePriceRow(row, fallback = DEFAULT_PRICING.default) {
  const input = Number.isFinite(row && row.input) ? row.input : fallback.input;
  const output = Number.isFinite(row && row.output) ? row.output : fallback.output;
  let cachedInput = Number.isFinite(row && row.cachedInput)
    ? row.cachedInput
    : Number.isFinite(row && row.cacheRead) ? row.cacheRead : input * 0.1;
  // models.dev 个别行把缓存价写成和输入价一样（实测 deepseek-v4.1-flash: 0.15/0.15），
  // 缓存命中不可能比新鲜输入贵——遇到这种行按本模块一贯的兜底口径处理。
  // 官方确认的价目写 ~/.agentpaw/dsh-pricing.json 覆盖（当前已写 DeepSeek 官方价）。
  if (!(cachedInput < input)) cachedInput = input * 0.1;
  const cacheWrite = Number.isFinite(row && row.cacheWrite)
    ? row.cacheWrite
    : Number.isFinite(row && row.cacheWrite5m) ? row.cacheWrite5m : input * 1.25;
  // 分时段价：{ discount, windowsBjt: [['09:00','12:00'],...], weekdaysOnly } —— 命中
  // 高峰窗口用全价，窗口外（含周末）按 discount 折算。windowsBjt 用本地钟点（本机 GMT+8）。
  let offpeak = row && row.offpeak;
  if (!(offpeak && typeof offpeak === 'object'
    && Number.isFinite(offpeak.discount) && offpeak.discount > 0 && offpeak.discount < 1)) {
    offpeak = null;
  }
  return { input, output, cachedInput, cacheWrite, offpeak };
}

function scaleRow(row, rate) {
  if (!rate || rate === 1) return row;
  const out = { ...row };
  for (const field of ['input', 'output', 'cachedInput', 'cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite1h']) {
    if (Number.isFinite(out[field])) out[field] = out[field] / rate;
  }
  return out;
}

function loadPricing() {
  const out = JSON.parse(JSON.stringify(DEFAULT_PRICING));
  out._models = {};
  try {
    const c = JSON.parse(fs.readFileSync(PRICING_CACHE_PATH, 'utf8'));
    for (const table of ['openaiModels', 'otherModels', 'models']) {
      const rows = c && c[table] && typeof c[table] === 'object' ? c[table] : {};
      // 与 zcode-metering 同规则：先写带 :variant 的行，再让裸型号胜出，
      // 否则 fast/ultraspeed 变体价会盖掉基础价。
      const ids = Object.keys(rows).sort((a, b) => Number(b.includes(':')) - Number(a.includes(':')));
      for (const id of ids) {
        const row = rows[id];
        if (row && typeof row === 'object' && Number.isFinite(row.input)) {
          const k = normModelName(id);
          out._models[k] = normalizePriceRow(row, out._models[k] || out.default);
        }
      }
    }
  } catch {}
  // 用户覆盖：~/.agentpaw/dsh-pricing.json；声明 currency=CNY 时按汇率折回美元。
  try {
    const raw = JSON.parse(fs.readFileSync(PRICING_OVERRIDE_PATH, 'utf8'));
    const rate = raw && String(raw.currency).toUpperCase() === 'CNY' ? CNY_PER_USD : 1;
    for (const [key, row] of Object.entries(raw)) {
      if (key === 'models' && row && typeof row === 'object') {
        for (const [id, r] of Object.entries(row)) {
          if (r && typeof r === 'object') {
            out._models[normModelName(id)] = normalizePriceRow(scaleRow(r, rate), out._models[normModelName(id)] || out.default);
          }
        }
      } else if (row && typeof row === 'object') {
        out[key] = normalizePriceRow(scaleRow(row, rate), out[key] || out.default);
      }
    }
  } catch {}
  return out;
}

// 渠道别名 → 真实型号。免费模型插件（our-free-model）把 DeepSeek-Flash 挂成
// dfmodel，价目表里没有这个 id，不映射会落到 default 兜底价（缓存读贵 18 倍）。
const MODEL_ALIASES = {
  dfmodel: 'deepseek-v4.1-flash',
};

// 带日期后缀的 DeepSeek 官方型号（如 deepseek-v4.1-flash-1017）：models.dev 的
// 变体行价目不可信（缓存读 0.15 vs 官方 0.04），先归一到底价型号再查价，
// 让 dsh-pricing.json 的官方价覆盖生效。
const DEEPSEEK_DATED_VARIANT = /^(deepseek-(?:v4(?:[.-]1)?-(?:flash|pro)|flash))-\d{4}$/;

function priceFor(model, pricing) {
  const p = pricing || DEFAULT_PRICING;
  const models = p._models || {};
  const norm = normModelName(model);
  const alias = MODEL_ALIASES[norm] || norm;
  const base = alias.replace(DEEPSEEK_DATED_VARIANT, '$1');
  if (base !== alias && models[base]) return normalizePriceRow(models[base]);
  if (alias && models[alias]) return normalizePriceRow(models[alias]);
  const m = String(alias || '').toLowerCase();
  if (m.includes('claude')) return normalizePriceRow(p.claude);
  if (m.includes('gemini')) return normalizePriceRow(p.gpt);
  if (m.includes('gpt')) return normalizePriceRow(p.gpt);
  if (m.includes('deepseek')) return normalizePriceRow(p.deepseek);
  if (m.includes('mimo')) return normalizePriceRow(p.mimo || p.default);
  return normalizePriceRow(p.default);
}

function emptyUsage() {
  return { tokens: 0, input: 0, output: 0, cachedInput: 0, reasoningOutput: 0, cacheWrite: 0, cost: 0, cacheRead: 0 };
}

function emptyDay() {
  return { ...emptyUsage(), msgs: 0, messages: 0 };
}

function addUsage(target, delta, messageDelta = 0) {
  for (const key of Object.keys(emptyUsage())) target[key] = num(target[key]) + num(delta[key]);
  target.msgs = num(target.msgs) + messageDelta;
  target.messages = target.msgs;
}

// DSH 的 usage → 统一口径。返回 null 表示这条记录没有可计量的 token。
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputAll = num(raw.inputTokens);
  const output = num(raw.outputTokens);
  const cacheRead = num(raw.cacheReadTokens);
  const total = num(raw.totalTokens);
  const cacheInsideInput = total > 0 && (cacheRead > 0) && total <= inputAll + output + 1;
  const input = cacheInsideInput ? Math.max(0, inputAll - cacheRead) : inputAll;
  const tokens = total || (inputAll + output + cacheRead);
  if (tokens <= 0) return null;
  return {
    tokens,
    input,
    output,
    cacheRead,
    cachedInput: cacheRead,
    cacheWrite: 0,
    reasoningOutput: 0,
  };
}

function parseHm(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return (h >= 0 && h <= 23 && min >= 0 && min <= 59) ? h * 60 + min : null;
}

// 该时刻是否高峰：工作日（周一~周五）且落在任一高峰窗口内（北京时间，本机时区）。
// 法定节假日无法程序化识别，节假日会按高峰计——略有高估，官方价表如此，先接受。
function isPeakTs(ts, offpeak) {
  if (!offpeak) return true;
  const d = new Date(ts || Date.now());
  if (offpeak.weekdaysOnly !== false) {
    const day = d.getDay();
    if (day === 0 || day === 6) return false;
  }
  const mins = d.getHours() * 60 + d.getMinutes();
  const windows = Array.isArray(offpeak.windowsBjt) ? offpeak.windowsBjt : [];
  for (const w of windows) {
    const start = parseHm(w && w[0]);
    const end = parseHm(w && w[1]);
    if (start == null || end == null) continue;
    if (mins >= start && mins < end) return true;
  }
  return false;
}

// 按消费时刻选价：高峰窗口全价，窗口外（空闲时段）按 discount 折算。
function effectivePrice(price, ts) {
  const p = normalizePriceRow(price);
  if (p.offpeak && !isPeakTs(ts, p.offpeak)) {
    const k = p.offpeak.discount;
    return { input: p.input * k, output: p.output * k, cachedInput: p.cachedInput * k, cacheWrite: p.cacheWrite * k };
  }
  return { input: p.input, output: p.output, cachedInput: p.cachedInput, cacheWrite: p.cacheWrite };
}

function usageCost(usage, price, ts) {
  const u = usage || {};
  const p = effectivePrice(price, ts);
  return (num(u.input) * p.input
    + num(u.output) * p.output
    + num(u.cacheRead || u.cachedInput) * p.cachedInput) / 1e6;
}

// ---------------------------------------------------------------------------
// zstd 分帧解压
// ---------------------------------------------------------------------------

function zstdBoundaries(buf) {
  // buf.indexOf 找 magic 比逐字节 readUInt32LE 快一个数量级(9.97MB 实测 44ms→3ms)
  const offsets = [];
  let p = 0;
  while ((p = buf.indexOf(ZSTD_MAGIC_BUF, p)) !== -1) {
    offsets.push(p);
    p += 1;
  }
  return offsets;
}

// 把「多个独立 zstd 帧首尾相接」的文件解成一段连续文本。
// 某个切口解不出来，说明压缩数据里恰好出现了 magic：跳过它、让这一帧
// 和下一段合并重试，直到成功或到文件尾。
function decompressSession(buf) {
  if (!buf || !buf.length) return buf;
  if (buf.length < 4 || buf.readUInt32LE(0) !== ZSTD_MAGIC_LE) return buf; // 未压缩 jsonl
  if (typeof zlib.zstdDecompressSync !== 'function') {
    const err = new Error('zstd-unavailable');
    err.code = 'zstd-unavailable';
    throw err;
  }
  const bounds = zstdBoundaries(buf);
  if (!bounds.length) return buf;
  bounds.push(buf.length);
  const out = [];
  let start = bounds[0];
  let i = 1;
  while (i < bounds.length) {
    try {
      out.push(zlib.zstdDecompressSync(buf.slice(start, bounds[i])));
      start = bounds[i];
      i++;
    } catch {
      // 误切：把这一帧延长到下一个候选边界再试;仍解不开就计入坏帧诊断
      lastFrameFailures++;
      i++;
    }
  }
  return out.length ? Buffer.concat(out) : Buffer.alloc(0);
}

// ---------------------------------------------------------------------------
// 会话文件解析
// ---------------------------------------------------------------------------

function listSessionFiles(root) {
  const files = [];
  const cutoff = Date.now() - SESSION_KEEP_DAYS * 86400000;
  let workspaces = [];
  try { workspaces = fs.readdirSync(root, { withFileTypes: true }); } catch { return files; }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue;
    const wsDir = path.join(root, ws.name);
    let sessions = [];
    try { sessions = fs.readdirSync(wsDir, { withFileTypes: true }); } catch { continue; }
    for (const dir of sessions) {
      if (!dir.isDirectory()) continue;
      const abs = path.join(wsDir, dir.name);
      let entries = [];
      try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!/^session.*\.jsonl(\.zstd)?$/i.test(entry.name)) continue;
        const file = path.join(abs, entry.name);
        let stat;
        try { stat = fs.statSync(file); } catch { continue; }
        if (stat.mtimeMs < cutoff) continue;
        files.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }
  return files.sort((a, b) => a.file.localeCompare(b.file));
}

function previewText(content) {
  if (!Array.isArray(content)) return '';
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      const text = part.text.trim().replace(/\s+/g, ' ');
      return text.length > TITLE_MAX ? text.slice(0, TITLE_MAX) + '…' : text;
    }
  }
  return '';
}

// 会话此刻应该是什么状态。只输出 idle/working/needsinput 三个（与 core 的
// RUNTIME_STATES 对齐）；不新鲜的一律 idle，交给 core 的 stale 兜底去收尾。
const WORKING_FRESH_MS = 5 * 60 * 1000;
function runtimeStateFor(item, lastTs) {
  const now = Date.now();
  if (!item || now - lastTs > WORKING_FRESH_MS) return 'idle';
  if (item.lastType === 'approval/asked') return 'needsinput';
  if (item.lastType === 'turn/end' || item.lastType === 'session' || item.lastType === 'session/end-seed') return 'idle';
  return 'working';
}

// 项目名（给桌宠气泡/通知用）：取 cwd 末段，和面板的会话行同一口径。
function projectLabel(cwd) {
  const parts = String(cwd || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function isTraeProvider(provider, keys) {
  const p = String(provider || '').toLowerCase();
  if (!p) return false;
  return keys.some((key) => p.includes(key));
}

// 解析一份会话：返回元信息 + 每条 assistant/message 的用量记录。
function parseSessionFile(entry) {
  const text = decompressSession(fs.readFileSync(entry.file)).toString('utf8');
  const result = {
    id: '',
    cwd: '',
    title: '',
    createdAt: 0,
    updatedAt: entry.mtimeMs || 0,
    model: '',
    provider: '',
    firstUserText: '',
    lastType: '',
    lastUserTs: 0,
    lastTurnEndTs: 0,
    lastDoneTurnTs: 0,
    records: [],
  };
  const seen = new Set();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object') continue;
    const t = Number(o.time) || 0;
    if (t > result.updatedAt) result.updatedAt = t;
    if (o.type === 'session') {
      result.id = String(o.id || '');
      result.cwd = String(o.cwd || '');
      result.createdAt = Number(o.createdAt) || result.createdAt;
      result.lastType = o.type;
      continue;
    }
    if (o.type === 'session/title') {
      const title = o.data && typeof o.data.title === 'string' ? o.data.title.trim() : '';
      if (title) result.title = title;
    } else if (o.type === 'user/message') {
      if (t > result.lastUserTs) result.lastUserTs = t;
      if (!result.firstUserText) result.firstUserText = previewText(o.data && o.data.content);
    } else if (o.type === 'turn/end') {
      if (t > result.lastTurnEndTs) result.lastTurnEndTs = t;
      const reason = o.data && o.data.reason && o.data.reason.kind;
      if (reason === 'completed' && t > result.lastDoneTurnTs) result.lastDoneTurnTs = t;
    } else if (o.type !== 'assistant/message') {
      // 其他类型直接落到 lastType
    }
    if (o.type === 'assistant/message') {
      const data = o.data || {};
      const usage = normalizeUsage(data.usage);
      if (usage) {
        const message = data.message || {};
        const source = message.source || data.source || {};
        const model = String(source.model || '');
        const provider = String(source.provider || '');
        const key = String(message.id || o.seq || '') + ':' + String(t);
        if (!seen.has(key)) {
          seen.add(key);
          if (model) result.model = model;
          if (provider) result.provider = provider;
          result.records.push({ ts: t || entry.mtimeMs || Date.now(), model: model || 'unknown', provider, usage });
        }
      }
    }
    result.lastType = String(o.type || result.lastType);
  }
  if (!result.id) result.id = path.basename(path.dirname(entry.file));
  return result;
}

// ---------------------------------------------------------------------------
// Meter
// ---------------------------------------------------------------------------

function createDshMetering(options = {}) {
  const stateDir = options.stateDir || STATE_DIR;
  const statePath = options.statePath || path.join(stateDir, 'dsh-usage.json');
  const roots = Array.isArray(options.sessionRoots) && options.sessionRoots.length
    ? options.sessionRoots
    : (options.sessionsDir ? [options.sessionsDir] : defaultSessionRoots());
  const onSessionActivity = typeof options.onSessionActivity === 'function' ? options.onSessionActivity : null;
  const onTurnEvent = typeof options.onTurnEvent === 'function' ? options.onTurnEvent : null;
  const traeProviderKeys = (Array.isArray(options.traeProviders) && options.traeProviders.length
    ? options.traeProviders : TRAE_PROVIDER_KEYS).map((key) => String(key).toLowerCase());

  let pricing = loadPricing();
  const state = {
    schemaVersion: SCHEMA_VERSION,
    pricingFp: '',
    fileSigs: {},
    daily: {},
    hourlyByDay: {},
    hourlyCostByDay: {},
    byModelByDay: {},
    hourlyByModel: {},
    lifetime: emptyDay(),
    sessions: [],
    turnSeen: {}, // sessionId -> { userTs, doneTs }：只在桌宠运行期间出现的新回合才发事件
    diagnostics: { lastScanTs: 0, files: 0, sessions: 0, events: 0, unavailable: null, estimatedModels: {} },
  };
  const operations = createMeterQueue();
  // 增量解析缓存：file -> { sig, parsed }。sig 与 fileSigs 同口径（size:mtime）。
  // 避免活跃会话一追加就触发「全部历史文件重读 + 全量 zstd 解压 + 全量逐行
  // parse」的主进程风暴（DSH 干活时每 15 秒一次，71MB 压缩日志全量重扫）。
  const dshParseCache = new Map();
  let loaded = false;
  let timer = null;
  let saveTimer = null;
  let dirty = false;
  let scanning = false;

  function pricingFingerprint() {
    try {
      return String(fs.statSync(PRICING_OVERRIDE_PATH).mtimeMs) + ':' + String(fs.statSync(PRICING_CACHE_PATH).mtimeMs);
    } catch { return 'none'; }
  }

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (raw && raw.schemaVersion === SCHEMA_VERSION) {
        Object.assign(state, {
          pricingFp: String(raw.pricingFp || ''),
          fileSigs: raw.fileSigs && typeof raw.fileSigs === 'object' ? raw.fileSigs : {},
          daily: raw.daily && typeof raw.daily === 'object' ? raw.daily : {},
          hourlyByDay: raw.hourlyByDay && typeof raw.hourlyByDay === 'object' ? raw.hourlyByDay : {},
          hourlyCostByDay: raw.hourlyCostByDay && typeof raw.hourlyCostByDay === 'object' ? raw.hourlyCostByDay : {},
          byModelByDay: raw.byModelByDay && typeof raw.byModelByDay === 'object' ? raw.byModelByDay : {},
          hourlyByModel: raw.hourlyByModel && typeof raw.hourlyByModel === 'object' ? raw.hourlyByModel : {},
          lifetime: { ...emptyDay(), ...(raw.lifetime || {}) },
          sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
          turnSeen: raw.turnSeen && typeof raw.turnSeen === 'object' ? raw.turnSeen : {},
          diagnostics: { ...state.diagnostics, ...(raw.diagnostics || {}) },
        });
      }
    } catch {}
  }

  function saveNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!dirty) return;
    dirty = false;
    try {
      const payload = {
        schemaVersion: SCHEMA_VERSION,
        pricingFp: state.pricingFp,
        fileSigs: state.fileSigs,
        daily: state.daily,
        hourlyByDay: state.hourlyByDay,
        hourlyCostByDay: state.hourlyCostByDay,
        byModelByDay: state.byModelByDay,
        hourlyByModel: state.hourlyByModel,
        lifetime: state.lifetime,
        sessions: state.sessions,
        turnSeen: state.turnSeen,
        diagnostics: state.diagnostics,
      };
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      // 原子写:直接原地写,崩溃/断电截断会让 load() 静默清空整个台账
      const tmp = statePath + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, statePath);
    } catch {}
  }

  function scheduleSave() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 2000);
    if (saveTimer.unref) saveTimer.unref();
  }

  function trimDaily(map, keepDays) {
    const cutoff = dayKey(Date.now() - keepDays * 86400000);
    for (const key of Object.keys(map)) if (key < cutoff) delete map[key];
  }

  function aggregate(parsed, sigs) {
    const daily = {};
    const hourlyByDay = {};
    const hourlyCostByDay = {};
    const byModelByDay = {};
    const hourlyByModel = {};
    let events = 0;
    let excludedTraeEvents = 0;
    const sessions = [];

    for (const item of parsed) {
      let lastTs = item.updatedAt;
      for (const rec of item.records) {
        const ts = rec.ts;
        const day = dayKey(ts);
        const hour = new Date(ts).getHours();
        // trae 通道：inputTokens 是每轮重发的全量上下文（与实扣积分完全不成比例），
        // 不进 token/金额台账；只保留活性证据（lastTs / 回合事件）。
        if (isTraeProvider(rec.provider, traeProviderKeys)) {
          excludedTraeEvents++;
          if (ts > lastTs) lastTs = ts;
          continue;
        }
        const price = priceFor(rec.model, pricing);
        const usage = { ...rec.usage, cost: usageCost(rec.usage, price, rec.ts) };
        events++;

        addUsage((daily[day] = daily[day] || emptyDay()), usage, 1);
        const hourTokens = (hourlyByDay[day] = hourlyByDay[day] || new Array(24).fill(0));
        hourTokens[hour] += usage.tokens;
        const hourCost = (hourlyCostByDay[day] = hourlyCostByDay[day] || new Array(24).fill(0));
        hourCost[hour] += usage.cost;

        const models = (byModelByDay[day] = byModelByDay[day] || {});
        addUsage((models[rec.model] = models[rec.model] || emptyDay()), usage, 1);

        const dayModels = (hourlyByModel[day] = hourlyByModel[day] || {});
        const hourModels = (dayModels[hour] = dayModels[hour] || {});
        addUsage((hourModels[rec.model] = hourModels[rec.model] || emptyDay()), usage, 1);
        if (ts > lastTs) lastTs = ts;
      }
      sessions.push({
        id: item.id,
        cwd: item.cwd,
        title: item.title || item.firstUserText || '',
        createdAt: item.createdAt || item.updatedAt,
        updatedAt: lastTs,
        model: item.model,
        provider: item.provider,
        file: item.file,
        // 工作状态推断：最后一条记录是 turn/end = 这一轮已收尾；等确认 = needsinput；
        // 其余类型且 5 分钟内还有新记录 = working（超过 5 分钟交还给 core 的 stale 兜底）。
        lastType: item.lastType || '',
        lastUserTs: item.lastUserTs || 0,
        lastTurnEndTs: item.lastTurnEndTs || 0,
        lastDoneTurnTs: item.lastDoneTurnTs || 0,
        runtimeState: runtimeStateFor(item, lastTs),
      });
    }

    const lifetime = emptyDay();
    for (const day of Object.keys(daily)) addUsage(lifetime, daily[day], 0);
    lifetime.msgs = daily ? Object.values(daily).reduce((sum, row) => sum + num(row.msgs), 0) : 0;
    lifetime.messages = lifetime.msgs;

    trimDaily(daily, DAILY_KEEP_DAYS);
    trimDaily(hourlyByDay, DAILY_KEEP_DAYS);
    trimDaily(hourlyCostByDay, DAILY_KEEP_DAYS);
    trimDaily(byModelByDay, DAILY_KEEP_DAYS);
    trimDaily(hourlyByModel, DAILY_KEEP_DAYS);
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);

    return {
      daily, hourlyByDay, hourlyCostByDay, byModelByDay, hourlyByModel,
      lifetime, sessions, events, excludedTraeEvents, sigs,
    };
  }

  function emitActivity(rows) {
    if (!onSessionActivity) return;
    const now = Date.now();
    const recent = (rows || [])
      .filter((row) => row && row.updatedAt >= now - ACTIVITY_WINDOW_MS)
      .slice(0, 20);
    if (!recent.length) return;
    try { onSessionActivity(recent); } catch {}
  }

  // 回合事件：新 user/message = 「收到任务」，completed 的 turn/end = 「干完了」。
  // 只对桌宠运行期间新出现的回合发（turnSeen 记账，重启后旧回合不补发）。
  function collectTurnEvents(sessions) {
    if (!onTurnEvent) return;
    const seen = state.turnSeen = state.turnSeen || {};
    const events = [];
    for (const row of sessions || []) {
      const userTs = row.lastUserTs || 0;
      const doneTs = row.lastDoneTurnTs || 0;
      const prev = seen[row.id];
      if (!prev) { seen[row.id] = { userTs, doneTs }; continue; }
      if (userTs > (prev.userTs || 0)) {
        events.push({ kind: 'start', sessionId: row.id, project: projectLabel(row.cwd), title: row.title || '', model: row.model || '', at: userTs });
        prev.userTs = userTs;
      }
      if (doneTs > (prev.doneTs || 0)) {
        events.push({ kind: 'done', sessionId: row.id, project: projectLabel(row.cwd), title: row.title || '', model: row.model || '', at: doneTs });
        prev.doneTs = doneTs;
      }
    }
    const ids = new Set((sessions || []).map((row) => row.id));
    for (const key of Object.keys(seen)) if (!ids.has(key)) delete seen[key];
    if (events.length) {
      try { onTurnEvent(events); } catch {}
    }
  }

  async function performScan() {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      state.diagnostics.unavailable = 'zstd-unavailable';
      return getStats();
    }
    scanning = true;
    try {
      load();
      const files = roots.flatMap((root) => listSessionFiles(root));
      if (!files.length && !Object.keys(state.fileSigs).length) {
        state.diagnostics.lastScanTs = Date.now();
        return getStats();
      }
      const sigs = {};
      let changed = false;
      for (const entry of files) {
        const sig = entry.size + ':' + Math.round(entry.mtimeMs);
        sigs[entry.file] = sig;
        if (state.fileSigs[entry.file] !== sig) changed = true;
      }
      if (!changed && Object.keys(state.fileSigs).length && files.length === Object.keys(state.fileSigs).length) {
        state.diagnostics.lastScanTs = Date.now();
        state.diagnostics.files = files.length;
        // 没变化也要把「上次扫到的会话」重新播一次：重启后 fileSigs 命中、
        // 不会走下面的聚合分支，否则 core 里的会话列表会一直是空的。
        emitActivity(state.sessions);
        return getStats();
      }

      const parsed = [];
      let failed = 0;
      lastFrameFailures = 0;
      // 只重读真正变化的文件：sig 命中缓存的直接复用上次解析结果。
      const liveFiles = new Set(files.map((f) => f.file));
      for (const key of [...dshParseCache.keys()]) {
        if (!liveFiles.has(key)) dshParseCache.delete(key);
      }
      // 常驻解析缓存必须装得下「当前存活的会话文件」:上一版封顶 48 份,而 400 天
      // 保留窗口里有 97 份会话(约 72MB 压缩),于是每轮扫描都会淘汰再重读最早的
      // 几十份——每 15 秒在主进程里重新解压约 35MB、整段卡死 4-5 秒(桌宠和面板
      // 一起假死)。这里改成跟随存活文件数(留 8 份余量)的 LRU,内存上界≈一轮扫描
      // 的解析结果;DSH_PARSE_CACHE_HARD_MAX 兜底极端语料,防 400 天账本吃穿内存。
      const DSH_PARSE_CACHE_HARD_MAX = 400;
      const dshParseCacheMax = Math.min(
        Math.max(files.length + 8, 48),
        DSH_PARSE_CACHE_HARD_MAX,
      );
      // 首次扫描(或大量会话同时变动)要连续解压/解析几十份会话:同步 parse 全
      // 堆在一个 tick 里会把主进程整段堵死(实测启动时一次 5.6 秒,桌宠要等它
      // 跑完才出现)。每处理 8 份让出一次事件循环,把一次性大卡拆成小段。
      let parseChunk = 0;
      for (const entry of files) {
        if (++parseChunk >= 8) {
          parseChunk = 0;
          await new Promise((resolve) => setImmediate(resolve));
        }
        const sig = entry.size + ':' + Math.round(entry.mtimeMs);
        try {
          const hit = dshParseCache.get(entry.file);
          if (hit && hit.sig === sig) {
            dshParseCache.delete(entry.file);
            dshParseCache.set(entry.file, hit);
            parsed.push({ ...hit.parsed, file: entry.file });
            continue;
          }
          const result = { ...parseSessionFile(entry), file: entry.file };
          dshParseCache.set(entry.file, { sig, parsed: result });
          while (dshParseCache.size > dshParseCacheMax) {
            dshParseCache.delete(dshParseCache.keys().next().value);
          }
          parsed.push(result);
        } catch (err) {
          failed++;
          if (err && err.code === 'zstd-unavailable') {
            state.diagnostics.unavailable = 'zstd-unavailable';
            return getStats();
          }
        }
      }

      // 同一份会话可能同时出现在 ~/.dsh-beta 与 ~/.dsh（迁移时复制），
      // 按 session id 去重，保留记录更全的那份，避免双计。
      const bySessionId = new Map();
      for (const item of parsed) {
        const prev = bySessionId.get(item.id);
        if (!prev || item.records.length > prev.records.length
          || (item.records.length === prev.records.length && item.updatedAt > prev.updatedAt)) {
          bySessionId.set(item.id, item);
        }
      }
      const unique = [...bySessionId.values()];

      const previousLifetime = { ...state.lifetime };
      const result = aggregate(unique, sigs);
      // 会话文件被 DSH 清理/压缩重写时，历史总量不允许倒退。
      state.lifetime = mergeLifetime(previousLifetime, result.lifetime);
      state.daily = result.daily;
      state.hourlyByDay = result.hourlyByDay;
      state.hourlyCostByDay = result.hourlyCostByDay;
      state.byModelByDay = result.byModelByDay;
      state.hourlyByModel = result.hourlyByModel;
      state.sessions = result.sessions;
      state.fileSigs = sigs;
      state.pricingFp = pricingFingerprint();
      state.diagnostics = {
        lastScanTs: Date.now(),
        files: files.length,
        sessions: result.sessions.length,
        events: result.events,
        excludedTraeEvents: result.excludedTraeEvents,
        unavailable: failed && !result.events ? 'parse-failed' : null,
        frameFailures: lastFrameFailures,
        estimatedModels: {},
      };
      scheduleSave();
      emitActivity(result.sessions);
      collectTurnEvents(result.sessions);
      return getStats();
    } finally {
      scanning = false;
    }
  }

  function scan() { return operations.scan(performScan); }

  async function rebuild() {
    return operations.exclusive(async () => {
      load();
      const previousLifetime = { ...state.lifetime };
      state.fileSigs = {};
      pricing = loadPricing();
      await performScan();
      state.lifetime = mergeLifetime(previousLifetime, state.lifetime);
      state.pricingFp = pricingFingerprint();
      saveNow();
      return getStats();
    });
  }

  let priceInfoMemo = { fp: '', value: null };
  function priceInfo() {
    // getStats 在活跃期每秒被调多次,128KB 价目缓存按指纹(两文件 mtime)缓存,不变不重读
    const fp = pricingFingerprint();
    if (priceInfoMemo.value && priceInfoMemo.fp === fp) return priceInfoMemo.value;
    let live = false;
    let ts = 0;
    let count = Object.keys(DEFAULT_PRICING).length - 1;
    let source = 'builtin';
    try {
      const c = JSON.parse(fs.readFileSync(PRICING_CACHE_PATH, 'utf8'));
      const total = ['openaiModels', 'otherModels', 'models']
        .reduce((n, t) => n + Object.keys((c && c[t]) || {}).length, 0);
      if (total > 0) { live = true; ts = Number(c.ts) || 0; source = 'models.dev'; count = total; }
    } catch {}
    try { fs.accessSync(PRICING_OVERRIDE_PATH); live = true; source = 'override'; } catch {}
    const stale = ts > 0 && Date.now() - ts > 48 * 60 * 60 * 1000;
    const value = { live, count, ts, source, stale, estimate: true };
    priceInfoMemo = { fp, value };
    return value;
  }

  function readSessions(options = {}) {
    load();
    const cutoff = Number(options.cutoffMs) > 0 ? Date.now() - Number(options.cutoffMs) : 0;
    const limit = Number(options.limit) > 0 ? Number(options.limit) : 100;
    return state.sessions
      .filter((row) => row && row.updatedAt >= cutoff)
      .slice(0, limit)
      .map((row) => ({
        id: row.id,
        cwd: row.cwd,
        title: row.title || '',
        model: row.model || '',
        updatedAt: row.updatedAt,
        createdAt: row.createdAt,
        agent: 'dsh',
      }));
  }

  function getStats() {
    load();
    const todayKey = dayKey(Date.now());
    const today = { ...emptyDay(), ...(state.daily[todayKey] || {}) };
    const byModel = {};
    if (state.byModelByDay[todayKey]) {
      for (const [model, row] of Object.entries(state.byModelByDay[todayKey])) {
        // 面板按 Claude 语义读 cacheRead / cacheWrite5m。
        byModel[model] = {
          ...emptyDay(),
          ...row,
          cacheRead: row.cacheRead || row.cachedInput || 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
        };
      }
    }
    return {
      today,
      lifetime: { ...emptyDay(), ...state.lifetime },
      hourlyTok: (state.hourlyByDay[todayKey] || new Array(24).fill(0)).slice(),
      hourly: (state.hourlyCostByDay[todayKey] || new Array(24).fill(0)).slice(),
      daily: Object.fromEntries(Object.entries(state.daily).map(([key, value]) => [
        key, { ...emptyDay(), ...value },
      ])),
      byModel,
      byModelByDay: modelHistory(state.byModelByDay),
      hourlyByModel: (state.hourlyByModel[todayKey] || {}),
      diagnostics: {
        ...state.diagnostics,
        pricing: priceInfo(),
      },
    };
  }

  function start(intervalMs = 15000) {
    load();
    // 先用磁盘上的台账把会话摆出来，避免等第一趟扫描（可能因 fileSigs 命中而跳过）。
    emitActivity(state.sessions);
    if (pricingFingerprint() !== (state.pricingFp || '')) {
      rebuild().catch(() => {});
    } else {
      scan();
    }
    const ms = Number(intervalMs) > 0 ? Number(intervalMs) : 15000;
    if (timer) clearInterval(timer);
    timer = setInterval(() => { scan(); }, ms);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    saveNow();
  }

  return {
    start,
    stop,
    scan,
    rebuild,
    getStats,
    priceInfo,
    getHourlyHistory: () => hourlyHistory(state.hourlyByDay, state.hourlyCostByDay),
    readSessions,
    isRunning: () => !!timer || scanning,
    _state: state,
    _parseSessionFile: parseSessionFile,
    _decompressSession: decompressSession,
  };
}

module.exports = { createDshMetering, normalizeUsage, decompressSession, priceFor, usageCost, STATE_PATH };
