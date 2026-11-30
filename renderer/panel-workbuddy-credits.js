'use strict';

// ============================================================================
// WorkBuddy 自己的积分（credits）—— 与 Trae 积分是两个独立账户，分开算、分列显示。
//
// 换算口径：显示「分」的同时按 **40 分 = ¥1** 折成人民币（与 Trae 一致，
// 取自 shared/money.js 的 TRAE_POINT_CNY，也是 WorkBuddy 官网套餐价折算出来的比例）。
//
// 展示：整块可折叠（<details>）。收起时只显示「今日/所选区间 X 分 ≈ ¥Y」；
// 点开才列出每个会话消耗了多少积分（列表为累计口径，已注明）。
//
// 数据：stats.workbuddyCredits（backend/workbuddy-credits.js 读 ~/.workbuddy/workbuddy.db）
// 本文件独立于 panel.js，样式自己注入，不改动面板其它任何文件。
// ============================================================================

function wbcEl(id) { return document.getElementById(id); }
function wbcCny(points) {
  if (typeof fmtTraeCny === 'function') return fmtTraeCny(points);
  return '¥' + ((Number(points) || 0) * 0.025).toFixed(2);
}
function wbcNum(points) { return Math.round((Number(points) || 0) * 100) / 100; }
function wbcFmt(n) {
  // 积分场景不复用 token 的 k/M 压缩(94/100/106 三处都展示积分),保两位小数防丢精度
  const v = Number(n) || 0;
  if (typeof fmt === 'function') {
    const s = fmt(v);
    if (!/[kM]$/.test(s)) return s;
  }
  return String(wbcNum(v));
}
function wbcDayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function wbcEsc(text) {
  return String(text == null ? '' : text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function wbcRange() {
  let range = 'today';
  let day = null;
  let hour = null;
  try {
    if (typeof usageRange === 'string' && usageRange) range = usageRange;
    if (typeof selectedDay === 'string' && selectedDay) day = selectedDay;
    // 今日视图点选某小时时，本块也跟着切到该小时（byHour 是今日的小时台账）。
    if (!day && range === 'today' && typeof selectedHour === 'number'
      && selectedHour >= 0 && selectedHour <= 23) hour = selectedHour;
  } catch (e) { /* 面板状态未就绪 */ }
  return { range, day, hour };
}
function wbcDays(range, day) {
  if (day) return [day];
  if (range === 'today') return [wbcDayKey(new Date())];
  const count = range === '30d' ? 30 : 7;
  const base = new Date();
  base.setHours(12, 0, 0, 0);
  const out = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    const date = new Date(base);
    date.setDate(date.getDate() - offset);
    out.push(wbcDayKey(date));
  }
  return out;
}
// 会话标题优先；没有标题就取项目目录名
function wbcLabel(row) {
  const title = String((row && row.title) || '').trim();
  if (title) return title.length > 20 ? title.slice(0, 20) + '…' : title;
  const parts = String((row && row.cwd) || '').split(/[\\/]/).filter(Boolean);
  let last = parts[parts.length - 1] || '(未知)';
  if (/^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(last) && parts.length > 1) last = parts[parts.length - 2];
  return last;
}

let wbcLatest = null;

function renderWorkbuddyCredits(stats) {
  const box = wbcEl('workbuddy-credits');
  const summary = wbcEl('workbuddy-credits-summary');
  const title = wbcEl('workbuddy-credits-title');
  if (!box || !stats) return;
  wbcLatest = stats;
  const data = stats.workbuddyCredits;
  if (!data || !data.ok) {
    const errSig = 'ERR|' + ((data && data.reason) || '未采集');
    if (box.dataset.sig === errSig) return;
    box.dataset.sig = errSig;
    if (title) title.textContent = 'WorkBuddy 积分（另计）';
    if (summary) summary.textContent = '读不到 WorkBuddy 的积分台账';
    box.innerHTML = `<div class="empty">${wbcEsc((data && data.reason) || '未采集')}</div>`;
    return;
  }
  const { range, day, hour } = wbcRange();
  const days = wbcDays(range, day);
  const label = day || (hour != null ? `今日 ${hour} 时`
    : range === 'today' ? '今日' : range === '30d' ? '近 30 天' : '近 7 天');
  const sum = hour != null && Array.isArray(data.byHour)
    ? wbcNum(data.byHour[hour])
    : wbcNum(days.reduce((acc, key) => acc + (Number((data.byDay || {})[key]) || 0), 0));

  const rows = (data.sessions || []).slice(0, 10);
  // 每 4s 推一次快照：label/数值/会话行都没变就不重写（重写 <summary> 会打断
  // 正在进行的文本选择，重写 innerHTML 会重置 <details> 展开后的滚动位置）。
  const sig = [label, sum, data.total, data.entries, data.sessionCount,
    rows.map((r) => `${r.title || r.cwd}:${r.credits}:${r.entries}`).join('|')].join('~');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  if (title) title.textContent = 'WorkBuddy 积分（另计）';
  if (summary) summary.textContent = `${label} ${wbcFmt(sum)} 分 ≈ ${wbcCny(sum)} · 累计 ${wbcFmt(data.total)} 分 ≈ ${wbcCny(data.total)}`;
  const lines = [];
  lines.push(`<div class="row total wbc-row"><span class="wbc-name">${wbcEsc(label)}合计</span>`
    + `<b class="wbc-cny">${wbcCny(sum)}</b>`
    + `<span class="wbc-detail">${wbcFmt(sum)} 分 · 累计 ${wbcFmt(data.entries)} 次请求 / ${wbcFmt(data.sessionCount)} 个会话</span></div>`);
  if (rows.length) {
    lines.push('<div class="row wbc-head"><span class="wbc-name">按会话（累计口径）</span><b class="wbc-cny">≈ 人民币</b><span class="wbc-detail">积分 · 请求数</span></div>');
    for (const row of rows) {
      lines.push(`<div class="row wbc-row"><span class="wbc-name" title="${wbcEsc(row.title || row.cwd)}">${wbcEsc(wbcLabel(row))}</span>`
        + `<b class="wbc-cny">${wbcCny(row.credits)}</b>`
        + `<span class="wbc-detail">${wbcFmt(row.credits)} 分 · ${wbcFmt(row.entries)} 次</span></div>`);
    }
  }
  box.innerHTML = lines.join('');
}

function installWbcStyles() {
  if (document.getElementById('wbc-style')) return;
  const style = document.createElement('style');
  style.id = 'wbc-style';
  style.textContent = [
    '#workbuddy-credits-block > summary { display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; list-style: none; font-size: 14px; font-weight: 600; color: #42454c; }',
    '#workbuddy-credits-block > summary::-webkit-details-marker { display: none; }',
    '#workbuddy-credits-block > summary::after { content: "\\25BE"; color: var(--ui-tertiary, #8a8f98); font-weight: 400; }',
    '#workbuddy-credits-block[open] > summary::after { content: "\\25B4"; }',
    '#workbuddy-credits-block[open] > summary { margin-bottom: 10px; }',
    '#workbuddy-credits-summary { font-size: 12px; font-weight: 400; color: var(--ui-secondary, #6b7280); }',
    '#workbuddy-credits .wbc-row { gap: 10px; }',
    '#workbuddy-credits .wbc-head { color: var(--ui-tertiary, #8a8f98); font-size: 12px; }',
    '#workbuddy-credits .wbc-name { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '#workbuddy-credits .wbc-cny { flex: 0 0 74px; text-align: right; }',
    '#workbuddy-credits .wbc-detail { flex: 0 0 auto; color: var(--ui-tertiary, #8a8f98); font-size: 12px; }',
  ].join('\n');
  document.head.appendChild(style);
}

window.pet.onPanelStats(renderWorkbuddyCredits);
installWbcStyles();

// 点柱子 / 换区间后，本块按新的选择立即重渲染（本脚本独立订阅，接不到 panel.js 的渲染链）。
function wbcRerender() {
  if (!wbcLatest) return;
  setTimeout(() => {
    try { renderWorkbuddyCredits(wbcLatest); } catch (e) { /* 忽略 */ }
  }, 0);
}
const wbcChart = wbcEl('chart');
if (wbcChart) wbcChart.addEventListener('click', wbcRerender);
document.querySelectorAll('.range-tabs .range').forEach((b) => b.addEventListener('click', wbcRerender));

(async () => {
  try {
    const s = await window.pet.getStats();
    if (s) renderWorkbuddyCredits(s);
  } catch (e) { /* 等下一次推送 */ }
})();
