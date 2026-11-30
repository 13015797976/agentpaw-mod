'use strict';

// ============================================================================
// 按工具的缓存命中率（用户要求新增）
//
// 数据：stats.sourceDaily = { [sourceId]: { 'YYYY-MM-DD': 已归一用量行 } }
//       （main.js 装配 → backend/adapter.js 透出）
// 口径与上方「缓存命中率」卡片完全一致：
//       缓存命中率 = 缓存读取 ÷ (输入总量 − 缓存写入) = 缓存读取 ÷ (缓存读取 + 新鲜输入)
// 区间跟随面板自己的状态（usageRange / selectedDay），本文件只读不改，
// 也不改面板其它任何文件（样式自己注入）。
// ============================================================================

const CBT_NAME = { claude: 'Claude', codex: 'Codex', workbuddy: 'WorkBuddy', trae: 'TRAE', zcode: 'ZCode', opencode: 'opencode', dsh: 'DSH' };
const CBT_ORDER = ['claude', 'codex', 'workbuddy', 'trae', 'zcode', 'opencode', 'dsh'];

function cbtNum(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function cbtDayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function cbtFmt(n) {
  if (typeof fmt === 'function') return fmt(n);
  n = Number(n) || 0;
  return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
}
function cbtEsc(text) {
  return String(text == null ? '' : text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// 与 renderer/panel.js 的 calcCacheStats 同一口径
function cbtAggregate(row) {
  const read = Math.max(0, cbtNum(row && row.cacheRead) || cbtNum(row && row.cachedInput));
  const write = Math.max(0, cbtNum(row && row.cacheWrite5m) || cbtNum(row && row.cacheWrite)) + cbtNum(row && row.cacheWrite1h);
  const hasTotal = row && row.inputTotal !== undefined && row.inputTotal !== null && Number.isFinite(Number(row.inputTotal));
  const totalIn = hasTotal ? Math.max(0, Number(row.inputTotal)) : cbtNum(row && row.input) + write + read;
  const fresh = Math.max(0, totalIn - write - read);
  return { read, fresh };
}

function cbtRange() {
  let range = 'today';
  let day = null;
  try {
    if (typeof usageRange === 'string' && usageRange) range = usageRange;
    if (typeof selectedDay === 'string' && selectedDay) day = selectedDay;
  } catch (e) { /* 面板状态还没就绪 */ }
  return { range, day };
}

function cbtDays(range, day) {
  if (day) return [day];
  if (range === 'today') return [cbtDayKey(new Date())];
  const count = range === '30d' ? 30 : 7;
  const base = new Date();
  base.setHours(12, 0, 0, 0);
  const out = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    const date = new Date(base);
    date.setDate(date.getDate() - offset);
    out.push(cbtDayKey(date));
  }
  return out;
}

function renderCacheByTool(stats) {
  const box = document.getElementById('cache-by-tool');
  if (!box || !stats) return;
  const { range, day } = cbtRange();
  const days = cbtDays(range, day);
  const label = day || (range === 'today' ? '今日' : range === '30d' ? '近 30 天' : '近 7 天');
  const title = document.getElementById('cache-by-tool-title');
  if (title) title.textContent = `按工具的缓存命中率 · ${label}`;

  const sourceDaily = stats.sourceDaily || {};
  const rows = [];
  for (const id of CBT_ORDER) {
    const byDay = sourceDaily[id];
    if (!byDay) continue;
    let read = 0;
    let fresh = 0;
    let hits = 0;
    for (const key of days) {
      const row = byDay[key];
      if (!row) continue;
      const agg = cbtAggregate(row);
      read += agg.read;
      fresh += agg.fresh;
      if (agg.read + agg.fresh > 0) hits++;
    }
    if (read + fresh <= 0) continue;
    rows.push({ id, name: CBT_NAME[id] || id, read, fresh, hits, rate: (read / (read + fresh)) * 100 });
  }
  rows.sort((a, b) => (b.read + b.fresh) - (a.read + a.fresh) || a.name.localeCompare(b.name));

  // 空闲期每 4s 推一次快照：区间/数值都没变就跳过重建（panel.js 已有 lastRenderSig，
  // 本文件独立订阅 onPanelStats，自己按内容签名去重）。
  const sig = label + '|' + days.join(',') + '|'
    + (rows.length ? rows.map((r) => `${r.id}:${r.read}:${r.fresh}:${r.hits}`).join('|') : 'EMPTY');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;

  if (!rows.length) {
    box.innerHTML = '<div class="empty">所选范围没有缓存记录</div>';
    return;
  }
  // 口径对齐 panel.js 顶部「缓存命中率」卡:它特意排除 WorkBuddy(其本地 usage 只
  // 采样约 8% 的请求,混入会拉低合计命中率),按工具行保留展示。
  const totalRows = rows.filter((r) => r.id !== 'workbuddy');
  const totalRead = totalRows.reduce((a, r) => a + r.read, 0);
  const totalFresh = totalRows.reduce((a, r) => a + r.fresh, 0);
  const totalRate = (totalRead + totalFresh) > 0
    ? ((totalRead / (totalRead + totalFresh)) * 100).toFixed(1)
    : '--';
  box.innerHTML = rows
    .map((r) => `<div class="row cbt-row"><span class="cbt-name">${cbtEsc(r.name)}</span>`
      + `<b class="cbt-rate">${r.rate.toFixed(1)}%</b>`
      + `<span class="cbt-detail">缓读 ${cbtFmt(r.read)} · 新鲜 ${cbtFmt(r.fresh)} · ${r.hits} 天有记录</span></div>`)
    .join('')
    + `<div class="row total cbt-row"><span class="cbt-name">合计（不含 WorkBuddy）</span>`
    + `<b class="cbt-rate">${totalRate}</b>`
    + `<span class="cbt-detail">缓读 ${cbtFmt(totalRead)} · 新鲜 ${cbtFmt(totalFresh)}${rows.some((r) => r.id === 'workbuddy') ? ' · WB 采样不完整单列' : ''}</span></div>`;
}

function installCbtStyles() {
  if (document.getElementById('cache-by-tool-style')) return;
  const style = document.createElement('style');
  style.id = 'cache-by-tool-style';
  style.textContent = [
    '#cache-by-tool .cbt-row { gap: 10px; }',
    '#cache-by-tool .cbt-name { flex: 0 0 84px; }',
    '#cache-by-tool .cbt-rate { flex: 0 0 56px; text-align: right; }',
    '#cache-by-tool .cbt-detail { flex: 1 1 auto; text-align: right; color: var(--ui-tertiary, #8a8f98); font-size: 12px; }',
    '#cache-by-tool .row.total .cbt-name { font-weight: 500; }',
  ].join('\n');
  document.head.appendChild(style);
}

window.pet.onPanelStats(renderCacheByTool);
installCbtStyles();

(async () => {
  try {
    const s = await window.pet.getStats();
    if (s) renderCacheByTool(s);
  } catch (e) { /* 等下一次推送 */ }
})();
