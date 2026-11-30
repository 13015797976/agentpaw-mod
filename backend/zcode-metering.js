'use strict';

// ZCode token ledger — read-only poller over ZCode's own SQLite database.
//
// ZCode persists one row per completed model request in
//   ~/.zcode/cli/db/db.sqlite (WAL mode, table `model_usage`)
// with Claude-style token categories: `input_tokens` excludes cache, and
// cache reads/writes live in their own columns. Rows carry model id, status,
// timestamps and `query_source` (main_turn / session_title / …), so the meter
// can exclude background title-generation requests from the message counter
// while still counting their very real token spend.
//
// Unlike opencode there is nothing to install and no usage file to tail: this
// module opens the database read-only on a timer, folds new rows into the same
// stats shape as codex-metering / opencode-metering (so main.js merges the
// sources with zero special-casing), and closes the handle after each scan.
// node:sqlite ships with the Node runtime AgentPaw targets (>= 22.12); if it
// or the schema is missing the meter reports empty stats instead of throwing.
//
// The ZCode database only changes while ZCode itself runs, so a 30s poll is
// plenty and the DB handle is never held between scans.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { STATE_DIR } = require('./paths');
const { num, dayKey, modelHistory, hourlyHistory, mergeLifetime } = require('./metering-common');
const { CNY_PER_USD } = require('../shared/money');
const { createMeterQueue } = require('./meter-queue');
const zcodeDb = require('./zcode-db');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}

const DEFAULT_DB_PATH = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');
const STATE_PATH = path.join(STATE_DIR, 'zcode-usage.json');
const PRICING_CACHE_PATH = path.join(STATE_DIR, 'pricing-cache.json'); // models.dev sync cache
const PRICING_OVERRIDE_PATH = path.join(STATE_DIR, 'zcode-pricing.json');
const SCHEMA_VERSION = 1;
const DAILY_KEEP_DAYS = 95;
const BACKFILL_MS = DAILY_KEEP_DAYS * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 2000;
const TITLE_QUERY_SOURCES = new Set(['session_title']); // background, never a user message
// tool_usage 的「在飞工具」活性窗口：工具行在启动时写入（status=running、
// completed_at 为空）、结束时更新。超过该窗口仍悬空的行视为陈旧残留（ZCode
// 崩溃可能留下），不再当作会话活性——活动窗口内则是一趟长 Bash/Agent 派发
// 期间唯一可信的「这个会话真的还在跑」证据。
const TOOL_LIVE_MS = 20 * 60 * 1000;

// USD per 1,000,000 tokens. Last-resort fallback for models the sync cache
// doesn't cover; glm-5.3 is covered by models.dev today, the glm row only
// keeps estimates sane when the cache is missing or offline-stale.
const DEFAULT_PRICING = {
  claude:   { input: 3.00,  output: 15.00, cachedInput: 0.30,  cacheWrite: 3.75  },
  glm:      { input: 0.60,  output: 2.20,  cachedInput: 0.11,  cacheWrite: 0.75  },
  gpt:      { input: 1.25,  output: 10.00, cachedInput: 0.125, cacheWrite: 1.5625 },
  gemini:   { input: 1.25,  output: 10.00, cachedInput: 0.125, cacheWrite: 1.5625 },
  deepseek: { input: 0.27,  output: 1.10,  cachedInput: 0.027, cacheWrite: 0.34  },
  // mimo-flash 档兜底（精确型号在 zcode-pricing.json；未知新型号按 flash 档估算）
  mimo:     { input: 0.1389, output: 0.2778, cachedInput: 0.00278, cacheWrite: 0.1389 },
  default:  { input: 1.25,  output: 10.00, cachedInput: 0.125, cacheWrite: 1.5625 },
};

const REQUIRED_COLUMNS = Object.freeze([
  'id', 'session_id', 'query_source', 'agent', 'model_id', 'status', 'completed_at',
  'input_tokens', 'output_tokens', 'reasoning_tokens',
  'cache_creation_input_tokens', 'cache_read_input_tokens', 'computed_total_tokens',
]);

// Strip version dates/provider prefixes so dated model ids hit the cache table.
function normModelName(model) {
  const s = String(model || '').toLowerCase().trim().split(':')[0];
  if (!s) return '';
  return s.replace(/-\d{8}\b/g, '').replace(/@.*$/, '').split('/').pop() || s;
}

function normalizePriceRow(row, fallback = DEFAULT_PRICING.default) {
  const input = Number.isFinite(row && row.input) ? row.input : fallback.input;
  const output = Number.isFinite(row && row.output) ? row.output : fallback.output;
  const cachedInput = Number.isFinite(row && row.cachedInput)
    ? row.cachedInput
    : Number.isFinite(row && row.cacheRead) ? row.cacheRead : input * 0.1;
  const cacheWrite = Number.isFinite(row && row.cacheWrite)
    ? row.cacheWrite
    : Number.isFinite(row && row.cacheWrite5m) ? row.cacheWrite5m : input * 1.25;
  const out = { input, output, cachedInput, cacheWrite };
  // 时段价（DeepSeek 系）：价目行可用 offpeak: { discount, fromUTC, toUTC } 声明
  // 闲时折扣。四个基准价按「高峰时段」填，闲时按 discount 折算。
  const op = row && row.offpeak;
  if (op && typeof op === 'object' && Number.isFinite(op.discount) && op.discount > 0 && op.discount <= 1) {
    out.offpeak = {
      discount: op.discount,
      fromUTC: typeof op.fromUTC === 'string' ? op.fromUTC : DEFAULT_OFFPEAK_WINDOW.fromUTC,
      toUTC: typeof op.toUTC === 'string' ? op.toUTC : DEFAULT_OFFPEAK_WINDOW.toUTC,
    };
  }
  return out;
}

// DeepSeek 官方闲时窗口：UTC 16:30–00:30（= 北京时间 00:30–08:30），五折。
const DEFAULT_OFFPEAK_WINDOW = Object.freeze({ fromUTC: '16:30', toUTC: '00:30' });

function parseUtcClock(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!(h >= 0 && h <= 23 && min >= 0 && min <= 59)) return null;
  return h * 60 + min;
}

function isOffpeak(ts, window) {
  const from = parseUtcClock(window && window.fromUTC);
  const to = parseUtcClock(window && window.toUTC);
  if (from == null || to == null || from === to) return false;
  const d = new Date(ts || Date.now());
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return from < to ? (mins >= from && mins < to) : (mins >= from || mins < to);
}

// 按消费时刻选价：命中闲时窗口的时段价模型打折扣，否则用高峰价。
function effectivePrice(price, ts) {
  const p = normalizePriceRow(price);
  if (!p.offpeak || !isOffpeak(ts, p.offpeak)) {
    return { input: p.input, output: p.output, cachedInput: p.cachedInput, cacheWrite: p.cacheWrite };
  }
  const k = p.offpeak.discount;
  return {
    input: p.input * k,
    output: p.output * k,
    cachedInput: p.cachedInput * k,
    cacheWrite: p.cacheWrite * k,
  };
}

function loadPricing() {
  const out = JSON.parse(JSON.stringify(DEFAULT_PRICING));
  out._models = {};
  // Layer 1: models.dev sync cache — ZCode runs arbitrary providers.
  try {
    const c = JSON.parse(fs.readFileSync(PRICING_CACHE_PATH, 'utf8'));
    for (const table of ['openaiModels', 'otherModels', 'models']) {
      const rows = c && c[table] && typeof c[table] === 'object' ? c[table] : {};
      // models.dev 里同名型号有 "glm-5.3" 与 "glm-5.3:fast" 这类变体行，归一化后
      // 会撞成同一个 key。先写带后缀的变体、后写裸型号，让裸型号（正价）胜出，
      // 否则变体价会盖掉基础价（GLM/Kimi/Qwen 曾因此虚高 2~3 倍）。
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
  // Layer 2: user override (~/.workmeow/zcode-pricing.json) — wins.
  // 允许直接写人民币：文件声明 "currency": "CNY" 时按 shared/money 的汇率折回
  // 内部美元口径（展示层再换回人民币），offpeak.discount 是比例、不参与换算。
  try {
    const raw = JSON.parse(fs.readFileSync(PRICING_OVERRIDE_PATH, 'utf8'));
    const rate = raw && String(raw.currency).toUpperCase() === 'CNY' ? CNY_PER_USD : 1;
    for (const [key, row] of Object.entries(raw)) {
      if (key === 'models' && row && typeof row === 'object') {
        for (const [id, r] of Object.entries(row)) {
          const k = normModelName(id);
          if (r && typeof r === 'object') out._models[k] = normalizePriceRow(scaleRow(r, rate), out._models[k] || out.default);
        }
      } else if (row && typeof row === 'object') {
        out[key] = normalizePriceRow(scaleRow(row, rate), out[key] || out.default);
      }
    }
  } catch {}
  return out;
}

// 把人民币价目行换算成内部美元口径（rate=1 时原样返回）。
function scaleRow(row, rate) {
  if (!rate || rate === 1) return row;
  const out = { ...row };
  for (const field of ['input', 'output', 'cachedInput', 'cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite1h']) {
    if (Number.isFinite(out[field])) out[field] = out[field] / rate;
  }
  return out;
}

function priceFor(model, pricing) {
  const p = pricing || DEFAULT_PRICING;
  const models = p._models || {};
  const norm = normModelName(model);
  if (norm && models[norm]) return normalizePriceRow(models[norm]);
  const m = String(model || '').toLowerCase();
  if (m.includes('glm')) return normalizePriceRow(p.glm);
  if (m.includes('claude')) return normalizePriceRow(p.claude);
  if (m.includes('gemini')) return normalizePriceRow(p.gemini);
  if (m.includes('gpt')) return normalizePriceRow(p.gpt);
  if (m.includes('deepseek')) return normalizePriceRow(p.deepseek);
  if (m.includes('mimo')) return normalizePriceRow(p.mimo || p.default);
  return normalizePriceRow(p.default);
}

function emptyUsage() {
  return { tokens: 0, input: 0, output: 0, cachedInput: 0, reasoningOutput: 0, cacheWrite: 0, cost: 0 };
}

// 缓存归类：ZCode 的实际口径里 cacheRead/cacheWrite 是 input_tokens 的【子集】
// （computed_total = input + output，对所有 provider 一致），并非 Anthropic 的
// 并列四项。计价前必须把缓存从未命中里剥出来——否则命中部分会再按未命中价
// 计一遍（mimo/DeepSeek 这类缓存占比 ~98% 的会被虚高一个数量级）。
function normalizeUsage(row) {
  const inputAll = num(row && row.input_tokens);
  const output = num(row && row.output_tokens);
  const cachedInput = num(row && row.cache_read_input_tokens);
  const cacheWrite = num(row && row.cache_creation_input_tokens);
  const total = num(row && row.computed_total_tokens);
  // total 只等于 input+output → 缓存在 input 内部，需剥离；
  // 并列四项（Anthropic 风格）或缺 total 的旧行不动，保持原口径。
  const cacheInsideInput = total > 0 && (cachedInput + cacheWrite) > 0
    && total <= inputAll + output + 1;
  const input = cacheInsideInput
    ? Math.max(0, inputAll - cachedInput - cacheWrite)
    : inputAll;
  return {
    tokens: total || (inputAll + output + cachedInput + cacheWrite),
    input,
    output,
    cachedInput,
    reasoningOutput: num(row && row.reasoning_tokens),
    cacheWrite,
  };
}

function usageCost(usage, price) {
  const u = usage || emptyUsage();
  const p = normalizePriceRow(price);
  return (num(u.input) * p.input
    + num(u.output) * p.output
    + num(u.cachedInput) * p.cachedInput
    + num(u.cacheWrite) * p.cacheWrite) / 1e6;
}

function emptyDay() {
  return { ...emptyUsage(), msgs: 0 };
}

function addUsage(target, delta, messageDelta = 0) {
  for (const key of Object.keys(emptyUsage())) target[key] = num(target[key]) + num(delta[key]);
  target.msgs = num(target.msgs) + messageDelta;
}

function createZcodeMetering(options = {}) {
  const dbPath = options.dbPath || DEFAULT_DB_PATH;
  const stateDir = options.stateDir || STATE_DIR;
  const statePath = options.statePath || path.join(stateDir, 'zcode-usage.json');
  const onSessionActivity = typeof options.onSessionActivity === 'function'
    ? options.onSessionActivity
    : null;

  let pricing = loadPricing();
  const state = {
    schemaVersion: SCHEMA_VERSION,
    watermark: { ts: 0, id: '' }, // last model_usage row folded into the ledger
    records: {},       // row id -> { day, ts, model } (dedupe across rescans)
    daily: {},
    hourlyByDay: {},
    hourlyCostByDay: {},
    byModelByDay: {},
    hourlyByModel: {}, // 'YYYY-MM-DD' -> { hour: { model: usageRow } }
    lifetime: emptyDay(),
    diagnostics: { lastScanTs: 0, events: 0, unavailable: null, estimatedModels: {} },
  };
  const operations = createMeterQueue();
  let dirty = false;
  let saveTimer = null;
  let timer = null;
  let loaded = false;

  function reset() {
    state.watermark = { ts: 0, id: '' };
    state.records = {};
    state.daily = {};
    state.hourlyByDay = {};
    state.hourlyCostByDay = {};
    state.byModelByDay = {};
    state.hourlyByModel = {};
    state.lifetime = emptyDay();
    state.diagnostics = { lastScanTs: 0, events: 0, unavailable: null, estimatedModels: {} };
  }

  // 一次性回填：从 SQLite 取今天已入账的 model_usage 行，按小时×模型聚合。
  // records 不存 usage，回填只能现算；只补今天（面板仅今日视图可点小时），
  // 且跳过尚未入账的行——那部分由正常扫描的 record() 记入，避免双计。
  // 口径与 ingestRow 一致：normalizeUsage / effectivePrice / 标题行不计轮次。
  function backfillTodayHourlyByModel() {
    const db = openDb();
    if (!db) return;
    try {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const rows = db.prepare(
        `SELECT id, query_source, model_id, completed_at,
                input_tokens, output_tokens, reasoning_tokens,
                cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens
           FROM model_usage WHERE completed_at >= ?`
      ).all(start.getTime());
      const todayK = dayKey(Date.now());
      for (const row of rows) {
        try {
          if (!state.records[String(row.id || '')]) continue;
          const ts = num(row.completed_at);
          if (ts <= 0) continue;
          const usage = normalizeUsage(row);
          if (num(usage.tokens) <= 0) continue;
          const modelKey = String(row.model_id || 'unknown');
          usage.cost = usageCost(usage, effectivePrice(priceFor(modelKey, pricing), ts));
          const hour = new Date(ts).getHours();
          const hourModels = (state.hourlyByModel[todayK] = state.hourlyByModel[todayK] || {});
          const hourModelRows = (hourModels[hour] = hourModels[hour] || {});
          const msgs = TITLE_QUERY_SOURCES.has(String(row.query_source || '')) ? 0 : 1;
          addUsage((hourModelRows[modelKey] = hourModelRows[modelKey] || emptyDay()), usage, msgs);
        } catch {}
      }
    } finally {
      try { db.close(); } catch {}
    }
  }

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (raw.schemaVersion !== SCHEMA_VERSION) return; // force rescan
      state.watermark = raw.watermark && typeof raw.watermark === 'object'
        ? { ts: num(raw.watermark.ts), id: String(raw.watermark.id || '') } : { ts: 0, id: '' };
      state.records = raw.records && typeof raw.records === 'object' ? raw.records : {};
      state.daily = raw.daily && typeof raw.daily === 'object' ? raw.daily : {};
      state.hourlyByDay = raw.hourlyByDay && typeof raw.hourlyByDay === 'object' ? raw.hourlyByDay : {};
      state.hourlyCostByDay = raw.hourlyCostByDay && typeof raw.hourlyCostByDay === 'object' ? raw.hourlyCostByDay : {};
      state.byModelByDay = raw.byModelByDay && typeof raw.byModelByDay === 'object' ? raw.byModelByDay : {};
      state.lifetime = raw.lifetime && typeof raw.lifetime === 'object' ? { ...emptyDay(), ...raw.lifetime } : emptyDay();
      state.diagnostics = raw.diagnostics && typeof raw.diagnostics === 'object'
        ? { ...state.diagnostics, ...raw.diagnostics } : state.diagnostics;
      // 价目指纹必须随账本一起恢复：否则每次启动都误判「价目变了」→ 无谓的全量 rebuild 重扫
      if (raw.pricingFp != null) state.pricingFp = String(raw.pricingFp);
      // 旧状态没有小时×模型台账：从 SQLite 一次性回填今天的部分。
      if (!(raw.hourlyByModel && typeof raw.hourlyByModel === 'object')) {
        try { backfillTodayHourlyByModel(); scheduleSave(); } catch {}
      }
    } catch {}
  }

  function saveNow() {
    dirty = false;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const tmp = path.join(stateDir, `.zcode-usage.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, statePath);
      try { fs.chmodSync(statePath, 0o600); } catch {}
    } catch {}
  }

  function scheduleSave() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; if (dirty) saveNow(); }, 2000);
    if (saveTimer.unref) saveTimer.unref();
  }

  function pruneDaily() {
    const cutoff = dayKey(Date.now() - BACKFILL_MS);
    for (const key of ['daily', 'hourlyByDay', 'hourlyCostByDay', 'byModelByDay', 'hourlyByModel']) {
      for (const day of Object.keys(state[key])) if (day < cutoff) delete state[key][day];
    }
    for (const [id, record] of Object.entries(state.records)) {
      if (Number.isFinite(Number(record && record.ts))
        && Number(record.ts) < Date.now() - BACKFILL_MS) delete state.records[id];
    }
  }

  function record(ts, model, usage, messageDelta) {
    if (num(usage.tokens) <= 0) return;
    usage.cost = usageCost(usage, effectivePrice(priceFor(model, pricing), ts));

    const key = dayKey(ts);
    const day = (state.daily[key] = state.daily[key] || emptyDay());
    addUsage(day, usage, messageDelta);
    addUsage(state.lifetime, usage, messageDelta);

    const hour = new Date(ts).getHours();
    const hours = (state.hourlyByDay[key] = state.hourlyByDay[key] || new Array(24).fill(0));
    hours[hour] += usage.tokens;
    const hourCosts = (state.hourlyCostByDay[key] = state.hourlyCostByDay[key] || new Array(24).fill(0));
    hourCosts[hour] += usage.cost;

    const models = (state.byModelByDay[key] = state.byModelByDay[key] || {});
    const modelKey = model || 'unknown';
    const row = (models[modelKey] = models[modelKey] || emptyDay());
    addUsage(row, usage, messageDelta);

    // 小时×模型台账：与 byModelByDay 同一行结构，供面板点选小时后联动。
    const hourModels = (state.hourlyByModel[key] = state.hourlyByModel[key] || {});
    const hourModelRows = (hourModels[hour] = hourModels[hour] || {});
    const hmRow = (hourModelRows[modelKey] = hourModelRows[modelKey] || emptyDay());
    addUsage(hmRow, usage, messageDelta);

    if (pricing._models && !pricing._models[normModelName(model)]) {
      const estimates = state.diagnostics.estimatedModels || (state.diagnostics.estimatedModels = {});
      estimates[modelKey] = num(estimates[modelKey]) + (messageDelta > 0 ? 1 : 0);
    }
  }

  // Open the DB read-only for one scan (own diagnostics). Callers close.
  function openDb() {
    if (!DatabaseSync) {
      state.diagnostics.unavailable = 'node:sqlite unavailable in this runtime';
      return null;
    }
    const db = zcodeDb.openReadOnly(dbPath);
    if (!db) {
      state.diagnostics.unavailable = `open failed: ${dbPath}`;
      return null;
    }
    state.diagnostics.unavailable = null;
    return db;
  }

  // Page through every model_usage row at or after the watermark on an already
  // open connection. The (completed_at, id) key keeps ties stable across pages;
  // the records map still dedupes when scans overlap.
  function readNewRows(db) {
    try {
      const cols = db.prepare('PRAGMA table_info(model_usage)').all().map((c) => String(c.name));
      const missing = REQUIRED_COLUMNS.filter((c) => !cols.includes(c));
      if (missing.length) {
        state.diagnostics.unavailable = `schema changed (missing: ${missing.join(', ')})`;
        return [];
      }
      const out = [];
      let lastTs = num(state.watermark.ts);
      let lastId = String(state.watermark.id || '');
      for (;;) {
        const rows = db.prepare(
          `SELECT id, session_id, query_source, model_id, status, completed_at,
                  input_tokens, output_tokens, reasoning_tokens,
                  cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens
             FROM model_usage
            WHERE completed_at > ? OR (completed_at = ? AND id > ?)
            ORDER BY completed_at ASC, id ASC
            LIMIT ${PAGE_SIZE}`
        ).all(lastTs, lastTs, lastId);
        for (const row of rows) out.push(row);
        if (rows.length < PAGE_SIZE) break;
        const tail = rows[rows.length - 1];
        lastTs = num(tail.completed_at);
        lastId = String(tail.id || '');
      }
      return out;
    } catch (err) {
      state.diagnostics.unavailable = `query failed: ${err.message}`;
      return [];
    }
  }

  function ingestRow(row) {
    const id = String(row.id || '');
    if (!id || state.records[id]) return false;
    const ts = num(row.completed_at);
    if (ts <= 0) return false; // in-flight row (no completion timestamp yet)
    state.records[id] = { day: dayKey(ts), ts, model: String(row.model_id || 'unknown') };
    const usage = normalizeUsage(row);
    const msgs = TITLE_QUERY_SOURCES.has(String(row.query_source || '')) ? 0 : 1;
    record(ts, String(row.model_id || 'unknown'), usage, msgs);
    state.diagnostics.events = num(state.diagnostics.events) + 1;
    return true;
  }

  async function performScan() {
    load();
    try {
      const db = openDb();
      if (!db) return;
      try {
        const rows = readNewRows(db);
        // Session liveness evidence for core.touchSession: fresh model_usage
        // completions (the session produced output within this poll window)
        // plus sessions with a tool still in flight — the authoritative
        // "a tool is really running" signal that covers a single long Bash /
        // subagent dispatch with no model turns in between. Titles come from
        // ZCode's session table in one query.
        const activity = {};
        const touch = (sid, ts, title) => {
          if (!sid) return;
          const cur = activity[sid] || (activity[sid] = { at: 0, title: null });
          if (ts > cur.at) cur.at = ts;
          if (title) cur.title = title;
        };
        for (const row of rows) {
          try { ingestRow(row); } catch {}
          const ts = num(row.completed_at);
          const id = String(row.id || '');
          if (ts > num(state.watermark.ts)
            || (ts === num(state.watermark.ts) && id > String(state.watermark.id || ''))) {
            state.watermark = { ts, id };
          }
          if (ts > 0) touch(String(row.session_id || ''), ts, null);
        }
        for (const tool of zcodeDb.inFlightTools(db, Date.now() - TOOL_LIVE_MS)) {
          touch(tool.sessionId, Date.now(), null);
        }
        // 在飞的模型调用（长思考/流式输出）同样是活：这段窗口里既没有完成行
        // 也没有 hook 事件，不撑住就会在干活中途被误判成摸鱼/空闲。
        for (const call of zcodeDb.inFlightModelCalls(db, Date.now() - TOOL_LIVE_MS)) {
          touch(call.sessionId, Date.now(), null);
        }
        const ids = Object.keys(activity);
        if (ids.length) {
          try {
            const q = db.prepare(`SELECT id, title FROM session WHERE id IN (${ids.map(() => '?').join(',')})`);
            for (const r of q.all(...ids)) {
              if (r && r.title) touch(r.id, activity[r.id] ? activity[r.id].at : 0, r.title);
            }
          } catch {}
        }
        if (ids.length && onSessionActivity) {
          try { onSessionActivity(activity); } catch {}
        }
      } finally {
        try { db.close(); } catch {}
      }
      pruneDaily();
      state.diagnostics.lastScanTs = Date.now();
      scheduleSave();
    } catch {}
  }

  function scan() { return operations.scan(performScan); }

  // Boot backfill: recently-touched sessions with their titles, straight from
  // ZCode's session table. main.js seeds them into core so the pet's session
  // list matches reality before the next hook event fires.
  function readSessions(options = {}) {
    const db = openDb();
    if (!db) return [];
    try { return zcodeDb.readRecentSessions(db, options); }
    finally { try { db.close(); } catch {} }
  }

  function getStats() {
    const todayKey = dayKey(Date.now());
    const today = { ...emptyDay(), ...(state.daily[todayKey] || {}) };
    const byModel = {};
    if (state.byModelByDay[todayKey]) {
      for (const [k, v] of Object.entries(state.byModelByDay[todayKey])) {
        // 面板按 Claude 语义读 cacheRead/cacheWrite5m：把 SQLite 的
        // cache_read/cache_creation 映射过去，让缓存列也有数。
        byModel[k] = {
          ...emptyDay(),
          ...v,
          cacheRead: v.cachedInput || 0,
          cacheWrite5m: v.cacheWrite || 0,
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
      hourlyByModel: state.hourlyByModel[todayKey] || {},
      diagnostics: {
        ...state.diagnostics,
        records: Object.keys(state.records).length,
        pricing: priceInfo(),
      },
    };
  }

  let priceInfoMemo = { fp: '', value: null };
  function priceInfo() {
    // getStats 活跃期被高频调用,128KB 价目缓存按指纹缓存,不变不重读
    const fp = pricingFingerprint();
    if (priceInfoMemo.value && priceInfoMemo.fp === fp) return priceInfoMemo.value;
    let live = false;
    let ts = 0;
    let count = Object.keys(DEFAULT_PRICING).length - 1;
    let source = 'builtin';
    try {
      const c = JSON.parse(fs.readFileSync(PRICING_CACHE_PATH, 'utf8'));
      const tables = ['openaiModels', 'otherModels', 'models'];
      const total = tables.reduce((n, t) => n + Object.keys((c && c[t]) || {}).length, 0);
      if (total > 0) {
        live = true; ts = Number(c.ts) || 0; source = 'models.dev'; count = total;
      }
    } catch {}
    try { fs.accessSync(PRICING_OVERRIDE_PATH); live = true; source = 'override'; } catch {}
    const stale = ts > 0 && Date.now() - ts > 48 * 60 * 60 * 1000;
    const value = { live, count, ts, source, stale, estimate: true };
    priceInfoMemo = { fp, value };
    return value;
  }

  // 价目文件（用户 override + models.dev 缓存）的指纹：变了说明价格改过，
  // 启动时全量重算一次历史账，让旧账跟着新价目走。
  function pricingFingerprint() {
    try {
      return String(fs.statSync(PRICING_OVERRIDE_PATH).mtimeMs)
        + ':' + String(fs.statSync(PRICING_CACHE_PATH).mtimeMs);
    } catch { return 'none'; }
  }

  async function rebuild() {
    return operations.exclusive(async () => {
      load();
      const oldLifetime = { ...state.lifetime };
      reset();
      // Pricing sync can replace pricing-cache.json while the app is running;
      // rebuild must use the fresh table for both new and persisted records.
      pricing = loadPricing();
      await performScan();
      // The SQLite source can be pruned by ZCode's own retention; rebuilding
      // must not erase already observed all-time usage just because old rows
      // are no longer present.
      state.lifetime = mergeLifetime(oldLifetime, state.lifetime);
      state.pricingFp = pricingFingerprint();
      saveNow();
      return getStats();
    });
  }

  function start(intervalMs = 30000) {
    load();
    // 价目文件变过（改了 zcode-pricing.json / models.dev 刚同步）→ 启动时先
    // 全量重算历史账，再进入常规增量扫描。
    if (pricingFingerprint() !== (state.pricingFp || '')) {
      rebuild().catch(() => {});
    } else {
      scan();
    }
    timer = setInterval(scan, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    saveNow();
  }

  return { start, stop, scan, rebuild, getStats, priceInfo, getHourlyHistory: () => hourlyHistory(state.hourlyByDay, state.hourlyCostByDay), readSessions, _state: state, _ingestRow: ingestRow };
}

module.exports = {
  createZcodeMetering, normalizeUsage, usageCost, priceFor, normModelName, DEFAULT_PRICING,
  effectivePrice, isOffpeak, loadPricing,
};
