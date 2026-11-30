'use strict';

// Normalize the slightly different token semantics exposed by each provider
// before the main process combines them. Claude, opencode and ZCode report
// cache reads/writes as separate categories; Codex, WorkBuddy and TRAE expose
// an OpenAI-style input total that already contains those cache subsets.

const { SOURCE_IDS: SOURCES } = require('./source-registry');

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    inputTotal: 0,
    tokens: 0,
    cost: 0,
    messages: 0,
    msgs: 0,
    cacheRead: 0,
    cachedInput: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWrite: 0,
    cacheCreate: 0,
    reasoningOutput: 0,
  };
}

function firstNumber(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && Number.isFinite(Number(value))) return num(value);
  }
  return 0;
}

function normalizeSourceRow(source, row = {}) {
  const input = num(row.input);
  const output = num(row.output);
  const isSeparateCache = source === 'claude' || source === 'opencode' || source === 'zcode' || source === 'dsh';
  const cacheRead = source === 'claude'
    ? num(row.cacheRead)
    : firstNumber(row.cacheRead, row.cachedInput);
  const cacheWrite5m = source === 'claude'
    ? firstNumber(row.cacheWrite5m, row.cacheWrite)
    : firstNumber(row.cacheWrite5m, row.cacheWrite);
  const cacheWrite1h = source === 'claude' ? num(row.cacheWrite1h) : 0;
  // Older persisted Claude ledgers exposed only cacheCreate. Preserve that
  // history when the split 5m/1h fields are absent.
  const cacheCreate = cacheWrite5m + cacheWrite1h || num(row.cacheCreate);
  const inputTotal = row.inputTotal !== null && row.inputTotal !== undefined && Number.isFinite(Number(row.inputTotal))
    ? num(row.inputTotal)
    : input + (isSeparateCache ? cacheRead + cacheCreate : 0);
  const tokens = num(row.tokens) || inputTotal + output;
  const messages = firstNumber(row.messages, row.msgs);

  return {
    input,
    output,
    inputTotal,
    tokens,
    cost: num(row.cost),
    messages,
    msgs: messages,
    cacheRead,
    cachedInput: source === 'claude' ? 0 : cacheRead,
    cacheWrite5m,
    cacheWrite1h,
    cacheWrite: source === 'claude' ? 0 : cacheWrite5m,
    cacheCreate,
    reasoningOutput: num(row.reasoningOutput),
  };
}

function addRow(target, source, row) {
  const normalized = normalizeSourceRow(source, row);
  for (const key of [
    'input', 'output', 'inputTotal', 'tokens', 'cost', 'messages', 'msgs',
    'cacheRead', 'cachedInput', 'cacheWrite5m', 'cacheWrite1h', 'cacheWrite',
    'cacheCreate', 'reasoningOutput',
  ]) {
    target[key] = num(target[key]) + num(normalized[key]);
  }
  return target;
}

function mergeUsageRows(rows) {
  const out = emptyUsage();
  for (const [source, row] of rows) addRow(out, source, row || {});
  // Keep both names available because the renderer and older pet consumers
  // use different names for message count.
  out.messages = out.msgs;
  return out;
}

function mergeDaily(sources) {
  const daily = {};
  for (const [source, meter] of sources) {
    for (const [day, row] of Object.entries((meter && meter.daily) || {})) {
      const target = daily[day] || (daily[day] = emptyUsage());
      addRow(target, source, row);
      target.messages = target.msgs;
    }
  }
  return daily;
}

// Per-day per-model ledger, merged across tools. The panel needs this to show
// 「按模型」for the selected 今日/7天/30天 range: each meter only exposes today's
// byModel, so without the day-keyed ledger a model used last week (e.g. mimo)
// would vanish from the breakdown as soon as the day rolls over.
function mergeByModelByDay(sources) {
  const out = {};
  for (const [source, meter] of sources) {
    const ledger = (meter && meter.byModelByDay) || {};
    for (const [day, models] of Object.entries(ledger)) {
      const dayOut = out[day] || (out[day] = {});
      for (const [model, row] of Object.entries(models || {})) {
        const target = dayOut[model] || (dayOut[model] = emptyUsage());
        addRow(target, source, row);
        target.messages = target.msgs;
      }
    }
  }
  return out;
}

// 今日「小时 × 模型」台账，合并跨工具。detail[h] 是该小时所有模型行按源归一
// 后的合计（口径与 mergeDaily 一致，供 Token 明细块使用）；byModel[h] 供按模型
// 块使用。TRAE 没有按小时的模型台账，贡献为零——与 byModelByDay 的历史一致。
function mergeHourlyByModel(sources) {
  const byModel = Array.from({ length: 24 }, () => ({}));
  const detail = Array.from({ length: 24 }, () => emptyUsage());
  for (const [source, meter] of sources) {
    const ledger = (meter && meter.hourlyByModel) || {};
    for (let hour = 0; hour < 24; hour++) {
      for (const [model, row] of Object.entries(ledger[hour] || {})) {
        const target = byModel[hour][model] || (byModel[hour][model] = emptyUsage());
        addRow(target, source, row);
        target.messages = target.msgs;
        addRow(detail[hour], source, row);
      }
    }
  }
  for (const row of detail) row.messages = row.msgs;
  return { byModel, detail };
}

module.exports = {
  SOURCES,
  emptyUsage,
  normalizeSourceRow,
  mergeUsageRows,
  mergeDaily,
  mergeByModelByDay,
  mergeHourlyByModel,
};
