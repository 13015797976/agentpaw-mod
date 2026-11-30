'use strict';

// Pure primitives shared by every provider ledger. Provider-specific usage
// shapes, pricing policies, parsers and persistence stay in their own modules.
function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function dayKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// 固定字节窗口的读经常结束在多字节 UTF-8 序列中间，toString('utf8') 会把
// 尾部变成 U+FFFD：轻则标题/情绪文案偶发乱码，重则半字符混进 carry 后该行
// JSON 永远解析失败。裁掉末尾不完整序列，剩余字节由调用方下轮续读。
function decodeUtf8TailSafe(buf) {
  if (!buf || !buf.length) return '';
  let end = buf.length;
  let i = end - 1;
  let cont = 0;
  while (i >= 0 && cont < 4 && (buf[i] & 0xC0) === 0x80) { cont++; i--; }
  if (cont > 0 && i >= 0) {
    const lead = buf[i];
    // lead 的合法续字节数：4 字节 F0-F4 / 3 字节 E0-EF / 2 字节 C2-DF
    const need = lead >= 0xF0 ? 4 : lead >= 0xE0 ? 3 : lead >= 0xC2 ? 2 : 0;
    if (need > 0 && cont < need - 1) end = i;
  }
  return buf.subarray(0, end).toString('utf8');
}

// Return a detached, numeric-only view; callers must not be able to mutate
// ledger state through a historical model snapshot.
function modelHistory(history = {}) {
  return Object.fromEntries(Object.entries(history).map(([day, models]) => [day,
    Object.fromEntries(Object.entries(models || {}).map(([name, row]) => [name, {
      tokens: num(row?.tokens), cost: num(row?.cost),
    }])),
  ]));
}

// Provider transcripts use both ISO strings and Unix timestamps.  Date.parse
// does not accept numeric Unix milliseconds, so normalise the value before it
// reaches dayKey()/new Date(); otherwise an old record can fall back to the
// scan time and be incorrectly reported as today's usage.
function parseTimestamp(value, fallback = Date.now()) {
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const numeric = Number(text);
      if (Number.isFinite(numeric)) return numeric > 0 && numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

// A rebuild is allowed to reprice a complete retained ledger, but it must
// never turn a source outage/partial transcript into a lower all-time total.
// These are the usage fields shared by the provider ledgers (unknown fields
// are intentionally ignored so old state files remain forward-compatible).
const MONOTONIC_USAGE_FIELDS = Object.freeze([
  'tokens', 'input', 'output', 'inputTotal', 'cachedInput', 'cacheRead', 'cacheWrite',
  'cacheWrite5m', 'cacheWrite1h', 'cacheCreate', 'reasoningOutput', 'msgs',
  'messages',
]);

function mergeUsageMax(previous, current) {
  const before = previous && typeof previous === 'object' ? previous : {};
  const out = { ...(current && typeof current === 'object' ? current : {}) };
  for (const key of MONOTONIC_USAGE_FIELDS) {
    const a = Number(before[key]);
    const b = Number(out[key]);
    if (Number.isFinite(a) && a > 0 && (!Number.isFinite(b) || b < a)) out[key] = a;
  }
  return out;
}

function usageHasLoss(previous, current) {
  const before = previous && typeof previous === 'object' ? previous : {};
  const after = current && typeof current === 'object' ? current : {};
  return MONOTONIC_USAGE_FIELDS.some((key) => {
    const a = Number(before[key]);
    const b = Number(after[key]);
    return Number.isFinite(a) && a > 0 && (!Number.isFinite(b) || b < a);
  });
}

function mergeLifetime(previous, current) {
  const out = mergeUsageMax(previous, current);
  // Pricing can legitimately move down during a refresh. Preserve cost only
  // when the source itself lost rows; otherwise use the newly repriced value.
  if (usageHasLoss(previous, current)) {
    const before = Number(previous && previous.cost);
    const after = Number(out.cost);
    if (Number.isFinite(before) && before > after) out.cost = before;
  }
  return out;
}

// Detached 24-hour token/cost arrays per day for the detail panel. Only the
// panel reads this, so it is not part of the frequent getStats() payload.
function hourlyHistory(tokensByDay = {}, costByDay = {}) {
  const hours = values => Array.from({ length: 24 }, (_, hour) => num(Array.isArray(values) ? values[hour] : 0));
  const days = new Set([...Object.keys(tokensByDay || {}), ...Object.keys(costByDay || {})]);
  return Object.fromEntries([...days].map(day => [day, {
    tokens: hours(tokensByDay && tokensByDay[day]), cost: hours(costByDay && costByDay[day]),
  }]));
}

module.exports = {
  num,
  dayKey,
  decodeUtf8TailSafe,
  modelHistory,
  hourlyHistory,
  parseTimestamp,
  MONOTONIC_USAGE_FIELDS,
  usageHasLoss,
  mergeUsageMax,
  mergeLifetime,
};
