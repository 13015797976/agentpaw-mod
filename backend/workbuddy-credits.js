'use strict';

// WorkBuddy 自己的积分（credits）账 —— 与 Trae 积分是两个独立账户，绝不混算。
//
// 数据源（本机唯一真账）：
//   C:\Users\<user>\.workbuddy\workbuddy.db
//     session_usage(session_id, used, size, updated_at, credit_json)
//       credit_json = { messageId: 积分 } —— WorkBuddy 自己记录的「每条回复扣了多少积分」。
//       （同表的 used/size 是「当前上下文占用 / 上限」，不是累计 token。）
//     sessions(id, cwd, title, updated_at, ...)  —— 用来把积分归到项目和会话。
//
// session_usage 没有逐条时间戳，所以用会话文件里的 messageId → timestamp 做关联，
// 得到每条积分发生的时间；关联不到的（消息已滚出保留窗口）归到该会话的最后活动日，
// 并计入 unmatched 供界面说明。
//
// 全部只读；node:sqlite / 数据库不可用时整体降级为空结果，绝不抛错。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseTimestamp, dayKey, decodeUtf8TailSafe } = require('./metering-common');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}

const DB_PATH = path.join(os.homedir(), '.workbuddy', 'workbuddy.db');
const PROJECTS_DIR = path.join(os.homedir(), '.workbuddy', 'projects');
const KEEP_DAYS = 40;
const SCAN_TTL_MS = 5 * 60 * 1000;

function openDb() {
  if (!DatabaseSync) return null;
  try { return new DatabaseSync(DB_PATH, { readOnly: true }); } catch { return null; }
}

function readRows(db, sql) {
  try {
    const stmt = db.prepare(sql);
    const out = [];
    for (const row of stmt.all()) out.push(row);
    return out;
  } catch {
    return [];
  }
}

function walkJsonl(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

// traceId -> 时间戳（只扫最近 KEEP_DAYS 天动过的会话文件）
// ★ credit_json 的键是「一次请求」的 traceId（= conversationRequestId），不是 messageId。
//   同一请求可能产出多条 assistant 消息，取最早的那条时间。
//
// 增量化（2026-11-21）：transcripts 40 天窗口实测 104MB，旧版每 5 分钟全量重读会在
// 主线程卡 0.5~1.5s（与 dsh-metering 卡死事故同型）。现在按文件做「签名 + 字节偏移」
// 增量尾读：没变的文件只 stat；追加的只读新字节；traceId→ts 合并结果持久化到
// ~/.agentpaw/wb-credits-timecache.json，重启免全扫。截断/轮转/同尺寸重写自动退化为
// 该文件全量重读；半行 carry 跨扫描续接；合并 Map 按 messageId 去重，重读幂等。
const TIMECACHE_PATH = path.join(os.homedir(), '.agentpaw', 'wb-credits-timecache.json');
function loadTimeCache() {
  try {
    const d = JSON.parse(fs.readFileSync(TIMECACHE_PATH, 'utf8'));
    if (d && d.schema === 1 && d.files && typeof d.files === 'object' && d.merged && typeof d.merged === 'object') return d;
  } catch {}
  return { schema: 1, files: {}, merged: {} };
}
function saveTimeCache(cache) {
  try {
    fs.mkdirSync(path.dirname(TIMECACHE_PATH), { recursive: true });
    const tmp = TIMECACHE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, TIMECACHE_PATH);
  } catch {}
}
function buildMessageTimeMap(now) {
  const cutoff = now - KEEP_DAYS * 86400000;
  const cache = loadTimeCache();
  const merged = cache.merged;
  const present = new Set();
  let changed = false;
  for (const file of walkJsonl(PROJECTS_DIR)) {
    present.add(file);
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    if (st.mtimeMs < cutoff) continue;
    const sig = st.size + ':' + Math.round(st.mtimeMs);
    const fc = cache.files[file];
    if (fc && fc.sig === sig) continue; // 没变：合并结果里已有该文件贡献
    // 追加（变大且 mtime 更新）→ 从上次字节偏移续读；否则（截断/轮转/同尺寸重写）全量重读
    let offset = 0;
    let carry = '';
    if (fc && st.size > fc.size && st.mtimeMs >= fc.mtimeMs && Number.isFinite(fc.offset) && fc.offset <= st.size) {
      offset = fc.offset;
      carry = fc.carry || '';
    }
    let text = '';
    try {
      const fh = fs.openSync(file, 'r');
      try {
        const len = Math.max(0, st.size - offset);
        const buf = Buffer.allocUnsafe(len);
        if (len > 0) fs.readSync(fh, buf, 0, len, offset);
        text = decodeUtf8TailSafe(buf);
      } finally { fs.closeSync(fh); }
    } catch { continue; }
    const lines = (carry + text).split('\n');
    const tail = lines.pop() || ''; // 半行留到下一次续接
    for (const line of lines) {
      if (!line || line.charCodeAt(0) !== 123) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const pd = o && o.providerData;
      if (!pd || typeof pd !== 'object') continue;
      const id = pd.traceId || pd.conversationRequestId;
      if (!id) continue;
      const ts = parseTimestamp(o.timestamp);
      const prev = merged[id];
      if (prev === undefined || ts < prev) merged[id] = ts;
    }
    cache.files[file] = { sig, offset: offset + Buffer.byteLength(text, 'utf8'), carry: tail };
    changed = true;
  }
  for (const key of Object.keys(cache.files)) {
    if (!present.has(key)) { delete cache.files[key]; changed = true; }
  }
  // 太老的 traceId 不再可能命中 40 天窗口的 byDay，剪掉防 merged 无限增长
  const pruneBefore = now - (KEEP_DAYS + 5) * 86400000;
  for (const id of Object.keys(merged)) {
    if (merged[id] < pruneBefore) delete merged[id];
  }
  if (changed) saveTimeCache(cache);
  return new Map(Object.entries(merged));
}

function createWorkbuddyCredits(options = {}) {
  const state = {
    ok: false,
    reason: null,
    today: 0,
    todayEntries: 0,
    byDay: {},
    // 今日积分的小时台账（24 长数组，单位分）：credit_json 每条都带时间戳，
    // 可以精确归到小时——面板「今日 24 小时柱」的费用视图靠它把积分画进柱子。
    byHour: [],
    sessions: [],
    total: 0,
    entries: 0,
    sessionCount: 0,
    unmatched: 0,
    updatedAt: 0,
  };
  let timer = null;
  let timeCache = null;
  let timeCacheAt = 0;

  function refresh() {
    const now = Date.now();
    const db = openDb();
    if (!db) { state.ok = false; state.reason = DatabaseSync ? 'db-unavailable' : 'node-sqlite-unavailable'; return; }
    try {
      const usageRows = readRows(db, 'SELECT session_id, updated_at, credit_json FROM session_usage');
      const sessionRows = readRows(db, 'SELECT id, cwd, title, updated_at FROM sessions');
      const byId = new Map();
      for (const row of sessionRows) byId.set(String(row.id), row);

      if (!timeCache || now - timeCacheAt > SCAN_TTL_MS) {
        timeCache = buildMessageTimeMap(now);
        timeCacheAt = now;
      }
      const times = timeCache;

      const byDay = {};
      const byHour = new Array(24).fill(0); // 今天的积分小时台账
      const perSession = new Map();
      let total = 0;
      let entries = 0;
      let unmatched = 0;
      const todayKey = dayKey(now);

      for (const row of usageRows) {
        const sid = String(row.session_id || '');
        if (!sid) continue;
        let credit = null;
        try { credit = JSON.parse(row.credit_json); } catch { credit = null; }
        if (!credit || typeof credit !== 'object') continue;
        const session = byId.get(sid) || {};
        const lastAt = parseTimestamp(session.updated_at || row.updated_at);
        const bucketKey = sid;
        const bucket = perSession.get(bucketKey) || { id: sid, cwd: session.cwd || '', title: session.title || '', credits: 0, entries: 0, lastAt };
        for (const [messageId, value] of Object.entries(credit)) {
          const amount = Number(value);
          if (!Number.isFinite(amount) || amount <= 0) continue;
          entries++;
          total += amount;
          bucket.credits += amount;
          bucket.entries += 1;
          const when = times.get(messageId);
          if (when) byDay[dayKey(when)] = (byDay[dayKey(when)] || 0) + amount;
          else { unmatched++; byDay[dayKey(lastAt)] = (byDay[dayKey(lastAt)] || 0) + amount; }
          // 小时归属：优先消息时间，退化用会话/行更新时间（与 byDay 的兜底同源）
          const whenTs = when || lastAt;
          if (whenTs && dayKey(whenTs) === todayKey) byHour[new Date(whenTs).getHours()] += amount;
        }
        if (bucket.credits > 0) perSession.set(bucketKey, bucket);
      }

      // 只保留最近 KEEP_DAYS 天的逐日
      const cutoffKey = dayKey(now - KEEP_DAYS * 86400000);
      for (const key of Object.keys(byDay)) if (key < cutoffKey) delete byDay[key];

      const round = (n) => Math.round(n * 100) / 100;
      state.ok = true;
      state.reason = null;
      state.byDay = Object.fromEntries(Object.entries(byDay).map(([k, v]) => [k, round(v)]));
      state.byHour = byHour.map((v) => round(v));
      state.today = round(byDay[todayKey] || 0);
      state.todayEntries = 0;
      state.total = round(total);
      state.entries = entries;
      state.sessionCount = perSession.size;
      state.unmatched = unmatched;
      state.sessions = [...perSession.values()]
        .sort((a, b) => b.credits - a.credits || b.lastAt - a.lastAt)
        .slice(0, 20)
        .map((row) => ({ ...row, credits: round(row.credits) }));
      state.updatedAt = now;
    } catch (e) {
      state.ok = false;
      state.reason = 'query-failed';
    } finally {
      try { db.close(); } catch {}
    }
  }

  function start(intervalMs = 60000) {
    refresh();
    const ms = Number(intervalMs) > 0 ? Number(intervalMs) : 60000;
    timer = setInterval(refresh, ms);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { start, stop, refresh, getStats: () => state };
}

module.exports = { createWorkbuddyCredits, DB_PATH };

// ============================================================================
// 「自建 API 模型」的识别与过滤
//
// WorkBuddy 的用量要分两类（用户 2026-10-10 明确要求）：
//   · 官方模型  → 订阅/积分计费，不进 token/金额口径，只以「积分」出现；
//   · 自建模型  → 用户在 models.json 里配的供应商（vendor=Custom 或带 url），
//                 这些是**真实的 API token 消耗**（自己掏钱），必须照常计入按模型/金额。
//
// 识别方式：读 ~/.workbuddy/models.json（用户自配的供应商清单，带 5 分钟缓存）。
// 只提供过滤，不改动上游 meter 的任何结构。
// ============================================================================

const MODELS_PATH = path.join(os.homedir(), '.workbuddy', 'models.json');
let customCache = { at: 0, ids: new Set() };
const CUSTOM_TTL_MS = 5 * 60 * 1000;

// 返回 Set<模型 id/name>（models.json 里用户自己配的供应商）
function customModelIds(now = Date.now()) {
  if (now - customCache.at < CUSTOM_TTL_MS && customCache.at) return customCache.ids;
  const ids = new Set();
  try {
    const list = JSON.parse(fs.readFileSync(MODELS_PATH, 'utf8'));
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || (!item.id && !item.name)) continue;
      if (item.vendor === 'Custom' || item.url) {
        if (item.id) ids.add(String(item.id));
        if (item.name) ids.add(String(item.name));
      }
    }
  } catch { /* 没有自定义供应商就是空集 */ }
  customCache = { at: now, ids };
  return ids;
}

// 把一个数据源的 meter 过滤成「只含指定模型」的视图；没有命中就返回 null。
// 逐日总量只能从 byModelByDay 重新聚合（meter 的 daily 没有模型维度）。
function customOnlyView(usage, ids) {
  if (!usage || !ids || !ids.size) return null;
  const usageStats = require('./usage-stats');
  const { emptyUsage, normalizeSourceRow, mergeUsageRows } = usageStats;
  const byModelByDay = {};
  let any = false;
  for (const [day, models] of Object.entries(usage.byModelByDay || {})) {
    const dayModels = {};
    for (const [model, row] of Object.entries(models || {})) {
      if (!ids.has(model)) continue;
      dayModels[model] = normalizeSourceRow('workbuddy', row);
    }
    if (Object.keys(dayModels).length) {
      byModelByDay[day] = dayModels;
      any = true;
    }
  }
  if (!any) return null;
  const rowsOf = (models) => mergeUsageRows(
    Object.entries(models).map(([model, row]) => ['workbuddy', row]),
  );
  const d = new Date();
  const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const daily = {};
  for (const [day, models] of Object.entries(byModelByDay)) daily[day] = rowsOf(models);
  const allRows = Object.values(byModelByDay).flatMap((models) => Object.entries(models).map(([model, row]) => ['workbuddy', row]));
  return {
    today: daily[todayKey] || emptyUsage(),
    daily,
    lifetime: mergeUsageRows(allRows),
    byModel: byModelByDay[todayKey] || {},
    byModelByDay,
    // 按小时维度没有模型区分，置零（趋势图的今日视图不含自建模型调用）
    hourly: new Array(24).fill(0),
    hourlyTok: new Array(24).fill(0),
    hourlyByModel: [],
    hourlyDetail: [],
  };
}

module.exports.customModelIds = customModelIds;
module.exports.customOnlyView = customOnlyView;
