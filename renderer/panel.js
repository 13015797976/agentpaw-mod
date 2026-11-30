'use strict';

const $ = (id) => document.getElementById(id);
let lastOpKey = null;
const t = (key, vars) => window.AgentPawI18n.t(key, vars);
// 金额一律人民币展示（内部美元口径 ×7.2；详见 shared/money.js）
const fmtCny = (usd, digits) => (window.AgentPawMoney && window.AgentPawMoney.fmtCny)
  ? window.AgentPawMoney.fmtCny(usd, digits)
  : '¥' + ((Number(usd) || 0) * 7.2).toFixed(Number.isFinite(digits) ? digits : 3);
const fmtTraeCny = (points, digits) => (window.AgentPawMoney && window.AgentPawMoney.fmtCnyFromPoints)
  ? window.AgentPawMoney.fmtCnyFromPoints(points, digits)
  : '¥' + ((Number(points) || 0) * 0.025).toFixed(Number.isFinite(digits) ? digits : 2);
const fmtTotalCny = (usdPart, pointsPart, digits) => (window.AgentPawMoney && window.AgentPawMoney.fmtCnyTotal)
  ? window.AgentPawMoney.fmtCnyTotal(usdPart, pointsPart, digits)
  : '¥' + (((Number(usdPart) || 0) * 7.2) + ((Number(pointsPart) || 0) * 0.025)).toFixed(Number.isFinite(digits) ? digits : 2);
const backgroundStatus = (session) => window.AgentPawI18n.backgroundStatus(session);

let hoursSummary = '';
// 柱状图默认「费用」：Trae/WorkBuddy 的消耗是积分，没有 token 台账，Token 视图里
// 它们永远是 0，会让人以为「消耗没画出来」（2026-10-14 用户反馈）。选择记忆在 localStorage。
let usageMetric = localStorage.getItem('agentpaw-usage-metric') === 'tokens' ? 'tokens' : 'cost';
let usageRange = 'today';
let selectedDay = null; // 趋势图上点选的具体某天（YYYY-MM-DD）；null = 跟随区间
let selectedHour = null; // 今日视图点选的小时（0-23）；null = 整天汇总

const THEME = {
  name: 'AgentPaw · AI 桌伴',
  color: '#0071e3',
  barGradient: 'linear-gradient(180deg, #91bdf1, #568fde)',
  nowGradient: 'linear-gradient(180deg, #4c9af0, #0071e3)',
};

function fmt(n) {
  n = n || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}
function timeStr(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}
function shortModel(m) {
  if (!m) return '?';
  const s = String(m);
  if (s.startsWith('gpt') || s.startsWith('o1') || s.startsWith('o3') || s.startsWith('chatgpt')) {
    return s.replace(/^gpt-/, 'GPT-').replace(/^o(\d)/, 'O$1').replace(/^chatgpt-/, 'ChatGPT-');
  }
  return s.replace(/^claude-/, '').replace(/\[1m\]/, '·1M');
}

function contextLabel(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
  return `上下文 ${Math.max(0, Math.min(100, Number(value))).toFixed(0)}%`;
}

let lastStats = null;

function applyAgentTheme() {
  // The stylesheet owns the surface; only populate brand and static copy here.
  $('brand-title').textContent = THEME.name;
  const badge = $('agent-badge');
  if (badge) badge.classList.add('hidden');
  $('main-cost-label').textContent = '今日 API 等价估算（全部工具）';
  $('token-detail-title').textContent = 'Token 明细（今日）';
}

// 合并口径下：cacheRead 已是各工具缓存读取之和（含 Codex/WorkBuddy/TRAE 的
// cachedInput，主进程合并时已折算），cacheWrite5m/1h 为缓存写入之和。
// 总输入用主进程算好的 inputTotal（Claude/opencode 的缓存是独立字段，
// Codex/WorkBuddy/TRAE 的 input 已含缓存子集，直接在面板相加会混口径）。
function calcCacheStats(today) {
  const cacheReadTokens = Math.max(0, Number(today.cacheRead) || Number(today.cachedInput) || 0);
  const cacheWrite5m = Math.max(0, Number(today.cacheWrite5m) || Number(today.cacheWrite) || 0);
  const cacheWrite1h = Math.max(0, Number(today.cacheWrite1h) || 0);
  const cacheWriteTokens = cacheWrite5m + cacheWrite1h;
  const hasInputTotal = today.inputTotal !== undefined && today.inputTotal !== null
    && Number.isFinite(Number(today.inputTotal));
  const totalInputTokens = hasInputTotal
    ? Math.max(0, Number(today.inputTotal))
    : Math.max(0, Number(today.input) || 0) + cacheWriteTokens + cacheReadTokens;

  // 缓存命中率 = 缓存读取 / (缓存读取 + 新鲜输入)，与 ZCode 口径一致：
  // 缓存写入(创建)不计入分母，否则写缓存多的日子命中率会被明显压低。
  const hitBase = Math.max(0, totalInputTokens - cacheWriteTokens);
  const hitRate = hitBase > 0
    ? Math.min(100, (cacheReadTokens / hitBase) * 100)
    : 0;

  return {
    hitRate,
    cacheReadTokens,
    cacheWrite5m,
    cacheWrite1h,
    cacheWriteTokens,
    totalInputTokens,
  };
}

function rangeDays() {
  return usageRange === '30d' ? 30 : usageRange === '7d' ? 7 : 1;
}

function localDayKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function localDateOffset(offset) {
  const d = new Date();
  // Noon avoids a DST boundary moving the date into the neighbouring bucket.
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - offset);
  return d;
}

function dayLabel(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return String(key || '');
  if (key === localDayKey(new Date())) return '今日';
  return `${Number(m[2])}月${Number(m[3])}日`;
}

function periodLabel() {
  if (selectedDay) return dayLabel(selectedDay);
  if (selectedHour != null && usageRange === 'today') return `今日 ${selectedHour} 时`;
  if (usageRange === '7d') return '近 7 天';
  if (usageRange === '30d') return '近 30 天';
  return '今日';
}

function dayUsageRow(s, dayKey) {
  const todayKey = localDayKey(new Date());
  // 今天优先用实时聚合，它包含最近一次扫描；历史走 daily 台账。
  return dayKey === todayKey ? (s.today || {}) : ((s.daily || {})[dayKey] || {});
}

function normalizeUsageRow(row) {
  row = row || {};
  const cacheRead = Number(row.cacheRead) || Number(row.cachedInput) || 0;
  const cacheWrite5m = Number(row.cacheWrite5m) || Number(row.cacheWrite) || 0;
  const cacheWrite1h = Number(row.cacheWrite1h) || 0;
  const hasInputTotal = row.inputTotal !== undefined && row.inputTotal !== null
    && Number.isFinite(Number(row.inputTotal));
  const inputTotal = hasInputTotal
    ? Number(row.inputTotal)
    : (Number(row.input) || 0) + cacheRead + cacheWrite5m + cacheWrite1h;
  const values = {
    input: Number(row.input) || 0,
    output: Number(row.output) || 0,
    inputTotal: Math.max(0, inputTotal),
    tokens: Number(row.tokens) || 0,
    cost: Number(row.cost) || 0,
    messages: Number(row.messages) || Number(row.msgs) || 0,
    cacheRead: Math.max(0, cacheRead),
    cachedInput: Number(row.cachedInput) || 0,
    cacheWrite5m: Math.max(0, cacheWrite5m),
    cacheWrite1h: Math.max(0, cacheWrite1h),
    cacheWrite: Math.max(0, cacheWrite5m),
    cacheCreate: Math.max(0, cacheWrite5m + cacheWrite1h),
    reasoningOutput: Number(row.reasoningOutput) || 0,
  };
  values.msgs = values.messages;
  return values;
}

// 判断一行用量里是否真有数据。注意：主进程 mergeHourlyByModel 会给 24 个小时
// 都预建 emptyUsage() 空行，所以「数组里有这一项」不等于「这一小时有记录」，
// 光判断 row 是否存在会把有概要、没明细的小时当成 0。
const USAGE_DATA_KEYS = [
  'cost', 'tokens', 'input', 'output', 'inputTotal', 'cacheRead', 'cachedInput',
  'cacheWrite5m', 'cacheWrite1h', 'cacheWrite', 'cacheCreate', 'reasoningOutput',
  'messages', 'msgs',
];
function hasUsageData(row) {
  if (!row) return false;
  return USAGE_DATA_KEYS.some((key) => (Number(row[key]) || 0) > 0);
}

// 今日某小时的用量：优先用主进程合并好的明细行（口径与 daily 一致），
// 明细为空时退回 hourly / hourlyTok 概要；明细缺金额或 token 时用概要补齐。
function hourUsageRow(s, hour) {
  const detail = (s.hourlyDetail || [])[hour];
  const brief = {
    cost: Number((s.hourly || [])[hour]) || 0,
    tokens: Number((s.hourlyTok || [])[hour]) || 0,
  };
  if (!hasUsageData(detail)) return normalizeUsageRow(brief);
  const row = normalizeUsageRow(detail);
  if (!row.cost && brief.cost) row.cost = brief.cost;
  if (!row.tokens && brief.tokens) row.tokens = brief.tokens;
  return row;
}

function rangeUsage(s) {
  if (selectedDay) return normalizeUsageRow(dayUsageRow(s, selectedDay));
  if (selectedHour != null && usageRange === 'today') return hourUsageRow(s, selectedHour);
  if (usageRange === 'today') return { ...(s.today || {}) };
  const out = {
    input: 0, output: 0, inputTotal: 0, tokens: 0, cost: 0, messages: 0, msgs: 0,
    cacheRead: 0, cachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0,
    cacheWrite: 0, cacheCreate: 0, reasoningOutput: 0,
  };
  for (let offset = rangeDays() - 1; offset >= 0; offset--) {
    const values = normalizeUsageRow(dayUsageRow(s, localDayKey(localDateOffset(offset))));
    for (const keyName of Object.keys(values)) out[keyName] = (out[keyName] || 0) + values[keyName];
  }
  out.messages = out.msgs;
  return out;
}

// 缓存与 Token 明细用的区间用量：**按逐源台账重建，排除 WorkBuddy**。
// 原因（用户要求）：WorkBuddy 的本地 usage 只写进了约 8% 的请求，拿它算缓存率会失真。
// 逐源台账里没有小时维度 → 选中某小时时返回 null，调用方回退到原口径。
function rangeUsageNoWorkbuddy(s) {
  const sourceDaily = s && s.sourceDaily;
  if (!sourceDaily) return null;
  const ids = Object.keys(sourceDaily).filter((id) => id !== 'workbuddy');
  if (!ids.length) return null;
  if (selectedHour != null && usageRange === 'today' && !selectedDay) return null;
  const days = [];
  if (selectedDay) days.push(selectedDay);
  else if (usageRange === 'today') days.push(localDayKey(new Date()));
  else for (let offset = rangeDays() - 1; offset >= 0; offset--) days.push(localDayKey(localDateOffset(offset)));
  const row = {
    input: 0, output: 0, inputTotal: 0, tokens: 0, cost: 0, messages: 0, msgs: 0,
    cacheRead: 0, cachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0,
    cacheCreate: 0, reasoningOutput: 0,
  };
  let any = false;
  for (const id of ids) {
    const byDay = sourceDaily[id] || {};
    for (const day of days) {
      const src = byDay[day];
      if (!src) continue;
      any = true;
      row.input += Number(src.input) || 0;
      row.output += Number(src.output) || 0;
      row.inputTotal += Number(src.inputTotal) || 0;
      row.tokens += Number(src.tokens) || 0;
      row.cost += Number(src.cost) || 0;
      row.messages += Number(src.messages || src.msgs) || 0;
      row.cacheRead += Number(src.cacheRead) || 0;
      row.cachedInput += Number(src.cachedInput) || 0;
      row.cacheWrite5m += Number(src.cacheWrite5m) || 0;
      row.cacheWrite1h += Number(src.cacheWrite1h) || 0;
      row.cacheCreate += Number(src.cacheCreate) || 0;
      row.reasoningOutput += Number(src.reasoningOutput) || 0;
    }
  }
  if (!any) return null;
  row.msgs = row.messages;
  row.cacheWrite = row.cacheWrite5m;
  return row;
}

function renderRangeDetails(s) {
  // 缓存与 Token 卡片：排除 WorkBuddy（它的 usage 记录不全），拿不到逐源数据时回退原口径。
  const usage = rangeUsageNoWorkbuddy(s) || rangeUsage(s);
  const cacheStats = calcCacheStats(usage);
  const todayMsgs = usage.msgs || usage.messages || 0;
  const label = periodLabel();

  const hitRateEl = $('cache-hit-rate');
  hitRateEl.textContent = cacheStats.hitRate.toFixed(1) + '%';
  if (cacheStats.hitRate >= 50) hitRateEl.style.color = '#24865b';
  else hitRateEl.style.color = '#242529';

  $('cache-input-total').textContent = `${t('panel.cacheInputTotal')} ${fmt(cacheStats.totalInputTokens)}（不含 WorkBuddy）`;
  $('cache-tokens').textContent = fmt(cacheStats.cacheReadTokens);
  $('cache-detail').textContent = `写入 ${fmt(cacheStats.cacheWriteTokens)} · 占输入 ${cacheStats.hitRate.toFixed(1)}% · 不含 WorkBuddy（其 usage 记录不全）`;
  $('token-detail-title').textContent = `Token 明细（${label} · 不含 WorkBuddy）`;

  const tokenRows = $('token-rows');
  tokenRows.innerHTML = `
    <div class="row"><span>${t('panel.cacheInputTotal')} Tokens</span><b id="t-in">${fmt(cacheStats.totalInputTokens)}</b></div>
    <div class="row"><span>${t('panel.tokOut')} Tokens</span><b id="t-out">${fmt(usage.output || 0)}</b></div>
    ${cacheStats.cacheWrite5m ? `<div class="row"><span>${t('panel.tokCacheWrite5m')}</span><b>${fmt(cacheStats.cacheWrite5m)}</b></div>` : ''}
    ${cacheStats.cacheWrite1h ? `<div class="row"><span>${t('panel.tokCacheWrite1h')}</span><b>${fmt(cacheStats.cacheWrite1h)}</b></div>` : ''}
    ${usage.reasoningOutput ? `<div class="row"><span>推理 Tokens</span><b>${fmt(usage.reasoningOutput)}</b></div>` : ''}
    <div class="row cache-read-row"><span>${t('panel.tokCacheRead')}</span><b id="t-cr">${fmt(cacheStats.cacheReadTokens)}</b></div>
    <div class="row total"><span>${t('panel.msgRounds')}</span><b id="t-msg">${todayMsgs}</b></div>
  `;
}

let lastRenderSig = '';
function render(s) {
  if (!s) return;
  // 内容签名:空闲期每 4s 推一次、活跃期 300ms 防抖,原实现每次全量重建 6 大块
  // ~300 个 DOM 节点;内容没变直接跳过。签名覆盖会话列表/操作流头部/今日数值/
  // 区间选择/积分更新时间这些变化源,漏掉的中间态在下一次真实变化时自愈。
  const sig = [
    s.today && s.today.cost, s.today && s.today.tokens, s.today && s.today.msgs,
    (s.sessions || []).length,
    (s.sessions || [])[0] && s.sessions[0].updatedAt,
    s.lastOps && s.lastOps[0] ? s.lastOps[0].ts + '|' + s.lastOps[0].detail : '',
    usageRange, selectedDay, selectedHour,
    s.traePoints && s.traePoints.updatedAt,
    s.workbuddyCredits && s.workbuddyCredits.updatedAt,
    // 隐私模式开关会掩码 active.project / 会话行 / 操作流详情，这些字段本身
    // 不在签名里，必须把开关状态本身算进签名，否则面板会一直显示未掩码内容。
    s.privacyMode === true,
  ].join('|');
  if (sig === lastRenderSig) return;
  lastRenderSig = sig;
  lastStats = s;

  // 头部信息
  if (s.active && s.active.project) {
    const context = contextLabel(s.context && s.context.percent);
    $('active-sub').textContent = `${s.active.project} · ${shortModel(s.active.model)}${context ? ' · ' + context : ''}`;
  } else {
    $('active-sub').textContent = t('panel.waitingSession');
  }

  // 总览卡片：跟随趋势图点选（点某天/某小时显示该区间），未点选时显示「今日」
  renderSummary(s);

  // Cache and token details follow the selected trend range. The top summary
  // remains explicitly “today” so the panel never mixes periods silently.
  renderRangeDetails(s);

  // 累计统计
  const lt = s.lifetime || {};
  $('lt-cost').textContent = fmtCny(lt.cost || 0, 2);
  $('lt-tokens').textContent = fmt(lt.tokens || 0);
  $('lt-msgs').textContent = lt.msgs || lt.messages || 0;

  // 按模型统计（跟随今日/7天/30天区间；历史总 Token 单独一行，全历史跨工具）
  renderByModel(rangeByModel(s), s.lifetime && s.lifetime.tokens, rangeTraePoints(s), s);

  // 用量趋势图
  renderChart(s);

  // 会话列表
  renderSessList(s.sessions || []);

  // 操作流
  renderOps(s.lastOps || []);

  // 首次渲染时自适应高度一次，之后不再自动调整
  if (!hasAutoFitted) fitOnce();
}

function renderOps(ops) {
  const list = $('ops');
  if (ops.length === 0) {
    list.innerHTML = '<li class="empty">' + escapeHtml(t('panel.waitingOps')) + '</li>';
    return;
  }
  const topKey = ops[0].ts + ops[0].detail;
  const isNew = topKey !== lastOpKey;
  lastOpKey = topKey;
  list.innerHTML = ops
    .slice(0, 30)
    .map(
      (o, i) =>
        `<li class="${i === 0 && isNew ? 'new' : ''}"><span>${escapeHtml(o.icon || '🔧')}</span><span>${escapeHtml(o.detail)}</span><span class="op-proj">${escapeHtml(o.project || '')}</span><span class="op-time">${timeStr(o.ts)}</span></li>`
    )
    .join('');
}

let hasAutoFitted = false;
let fitRaf = 0;

// 只在首次加载时执行一次高度自适应，之后不再自动调整
// （自动调整会在 stats 周期性更新时反复触发 setBounds，导致窗口拉长/拖动失效）
function fitOnce() {
  if (hasAutoFitted) return;
  if (fitRaf) cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(() => {
    fitRaf = 0;
    if (!window.pet || !window.pet.setPanelHeight) return;
    const card = $('card');
    if (!card) return;
    const h = Math.ceil(card.scrollHeight + 14);
    const maxH = Math.floor(window.screen.availHeight * 0.9);
    const finalH = Math.min(Math.max(h, 500), maxH);
    if (finalH > 100) {
      hasAutoFitted = true;
      window.pet.setPanelHeight(finalH);
    }
  });
}


// 面板「按模型」要跟随 今日/7天/30天 区间。各工具只把 today 的 byModel 报上来，
// 历史模型明细在 byModelByDay（按天）里，这里按区间聚合——否则上周用过的模型
// （如 mimo-v2.6-pro）过夜就从榜单消失。
const BY_MODEL_KEYS = [
  'tokens', 'cost', 'msgs', 'input', 'output', 'inputTotal',
  'cacheRead', 'cachedInput', 'cacheWrite5m', 'cacheWrite1h', 'cacheCreate', 'reasoningOutput',
];

function emptyModelAcc() {
  return {
    tokens: 0, cost: 0, msgs: 0, messages: 0, input: 0, output: 0, inputTotal: 0,
    cacheRead: 0, cachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0,
    cacheCreate: 0, reasoningOutput: 0,
  };
}

function addModelDay(out, day) {
  if (!day) return;
  for (const [model, row] of Object.entries(day)) {
    const acc = out[model] || (out[model] = emptyModelAcc());
    for (const key of BY_MODEL_KEYS) acc[key] += Number(row[key]) || 0;
    acc.messages = acc.msgs;
  }
}

function rangeByModel(s) {
  if (selectedDay) {
    const out = {};
    const ledger = (s.byModelByDay || {})[selectedDay];
    // 台账里可能还没落当天的条目，今天用实时 byModel 兜底。
    addModelDay(out, ledger || (selectedDay === localDayKey(new Date()) ? s.byModel : null));
    return out;
  }
  if (selectedHour != null && usageRange === 'today') {
    const out = {};
    addModelDay(out, (s.hourlyByModel || [])[selectedHour]);
    return out;
  }
  if (usageRange === 'today') return s.byModel || {};
  const ledger = s.byModelByDay || {};
  const out = {};
  for (let offset = rangeDays() - 1; offset >= 0; offset--) {
    addModelDay(out, ledger[localDayKey(localDateOffset(offset))]);
  }
  return out;
}

// Trae 是积分套餐，拿不到 token 台账（本地日志已换成加密的 alaudalog，数据库也是
// 加密的），只能把积分按兑率折算成金额参与「按模型」对比。折回内部美元口径，
// 这样和模型行共用同一个 fmtCny。
function traeUsdFromPoints(points) {
  const money = window.AgentPawMoney || {};
  const rate = Number(money.TRAE_POINT_CNY) || 0.025;
  const fx = Number(money.CNY_PER_USD) || 7.2;
  return ((Number(points) || 0) * rate) / fx;
}

// 积分池按 product_id 拆开显示：208/209 是同一次「福利积分」活动发的两个 2000 包，208 用满后
// 消耗自然落到 209。摊开来才能一眼看出到底哪个包在动，而不是靠猜。
function traePoolText(tp) {
  const pools = tp && tp.pools ? Object.values(tp.pools) : [];
  if (!pools.length) return '';
  return pools
    .filter((p) => (Number(p.used) || 0) > 0)
    .sort((a, b) => (Number(b.used) || 0) - (Number(a.used) || 0))
    .map((p) => `${p.product} 包 ${Math.round(Number(p.used) || 0)}/${Math.round(Number(p.limit) || 0)}`)
    .join(' · ');
}
function poolSuffix(tp) {
  const text = traePoolText(tp);
  return text ? ` · 已动过的包 ${text}` : '';
}

function rangeTraePoints(s) {
  const tp = s.traePoints;
  if (!tp || !tp.available) return 0;
  if (selectedDay) return Number((tp.byDay || {})[selectedDay]) || 0;
  // Trae 有今日小时台账（hourPoints），选中某小时时按该小时取数。
  if (selectedHour != null && usageRange === 'today') return hourTraePoints(s, selectedHour);
  if (usageRange === 'today') return Number(tp.today) || 0;
  const byDay = tp.byDay || {};
  let sum = 0;
  for (let offset = rangeDays() - 1; offset >= 0; offset--) {
    sum += Number(byDay[localDayKey(localDateOffset(offset))]) || 0;
  }
  return sum;
}

// WorkBuddy 自己的积分（credits）—— 与 Trae 积分是两个独立账户：
// 分开取数、分开显示，但同样按「40 分 = ¥1」（shared/money.js 的 TRAE_POINT_CNY）折成人民币计入总计。
// 数据来自 backend/workbuddy-credits.js（读 WorkBuddy 的 SQLite）。
function workbuddyCreditsForRange(s) {
  const wb = s && s.workbuddyCredits;
  if (!wb || !wb.ok) return 0;
  const byDay = wb.byDay || {};
  if (selectedDay) return Number(byDay[selectedDay]) || 0;
  // WorkBuddy 的 credit_json 带时间戳，有今日小时台账（byHour），按小时取数。
  if (selectedHour != null && usageRange === 'today') return hourWorkbuddyPoints(s, selectedHour);
  if (usageRange === 'today') return Number(byDay[localDayKey(new Date())]) || 0;
  let sum = 0;
  for (let offset = rangeDays() - 1; offset >= 0; offset--) {
    sum += Number(byDay[localDayKey(localDateOffset(offset))]) || 0;
  }
  return sum;
}
function workbuddyCreditsInfo(s) {
  const wb = s && s.workbuddyCredits;
  return wb && wb.ok ? wb : null;
}

// 某天的积分消耗合计（Trae + WorkBuddy，单位：分）。日柱/日读数、按模型与顶部总计
// 都用它（口径同 rangeTraePoints）；小时维度见 pointsForHour。
function pointsForDay(s, day) {
  const tp = s && s.traePoints;
  const trae = tp && tp.available ? (Number((tp.byDay || {})[day]) || 0) : 0;
  const wb = s && s.workbuddyCredits;
  const wbPts = wb && wb.ok ? (Number((wb.byDay || {})[day]) || 0) : 0;
  return trae + wbPts;
}

// 某小时的积分消耗合计（Trae + WorkBuddy，单位：分）。两边都有今日小时台账：
// Trae 来自运行时采样（trae-points 的 hourPoints，升级前采样的小时差额在加载时
// 补到当前小时），WB 来自 credit_json 的时间戳（workbuddy-credits 的 byHour）。
function hourTraePoints(s, hour) {
  const tp = s && s.traePoints;
  if (!tp || !tp.available || !Array.isArray(tp.hourPoints)) return 0;
  return Number(tp.hourPoints[hour]) || 0;
}
function hourWorkbuddyPoints(s, hour) {
  const wb = s && s.workbuddyCredits;
  if (!wb || !wb.ok || !Array.isArray(wb.byHour)) return 0;
  return Number(wb.byHour[hour]) || 0;
}
function pointsForHour(s, hour) {
  return hourTraePoints(s, hour) + hourWorkbuddyPoints(s, hour);
}

// 顶部「API 等价估算」跟随趋势图点选：点某天/某小时显示对应区间，
// 未点选时始终显示「今日」，不随 7天/30天 页签变化（区间合计见下方「按模型」）。
function summaryUsage(s) {
  if (selectedDay) return normalizeUsageRow(dayUsageRow(s, selectedDay));
  if (selectedHour != null && usageRange === 'today') return hourUsageRow(s, selectedHour);
  return normalizeUsageRow(s.today || {});
}

function summaryLabel() {
  if (selectedDay) return dayLabel(selectedDay);
  if (selectedHour != null && usageRange === 'today') return `今日 ${selectedHour} 时`;
  return '今日';
}

function summaryTraePoints(s) {
  const tp = s.traePoints;
  if (!tp || !tp.available) return 0;
  if (selectedDay) return Number((tp.byDay || {})[selectedDay]) || 0;
  if (selectedHour != null && usageRange === 'today') return hourTraePoints(s, selectedHour);
  return Number(tp.today) || 0;
}

function renderSummary(s) {
  const traePts = s.traePoints && s.traePoints.available ? s.traePoints : null;
  const usage = summaryUsage(s);
  const label = summaryLabel();
  const points = traePts ? summaryTraePoints(s) : 0;
  const pointsText = Math.round(points * 100) / 100;
  // WorkBuddy 自己的积分（与 Trae 分开记账，但同样折成人民币计入总计）
  const wbPoints = workbuddyCreditsForRange(s);
  const wbInfo = workbuddyCreditsInfo(s);

  $('main-cost-label').textContent = `${label} API 等价估算（全部工具）`;
  $('today-cost').textContent = fmtTotalCny(usage.cost || 0, points + wbPoints);
  $('today-foot').textContent = `${fmt(usage.tokens || 0)} tokens · ${usage.msgs || usage.messages || 0} 轮`
    + ` · 其中 API ${fmtCny(usage.cost || 0)} + 积分 ${fmtTraeCny(points + wbPoints)}`;

  const wbEl = $('workbuddy-points');
  if (wbEl) {
    if (wbInfo) {
      wbEl.hidden = false;
      wbEl.textContent = `WorkBuddy 积分（另计）：${label} ${Math.round(wbPoints * 100) / 100} 分（≈ ${fmtTraeCny(wbPoints)}）`
        + ` · 累计 ${Math.round(Number(wbInfo.total) || 0)} 分（≈ ${fmtTraeCny(wbInfo.total)}）· ${Number(wbInfo.entries) || 0} 次请求`;
    } else {
      wbEl.hidden = true;
      wbEl.textContent = '';
    }
  }

  const usageWarning = $('usage-warning');
  usageWarning.textContent = (s.usageWarnings || []).join(' ');
  usageWarning.hidden = !usageWarning.textContent;

  const tpEl = $('trae-points');
  if (tpEl) {
    const tpInfo = s.traePoints || null;
    const tpErr = tpInfo && !tpInfo.available ? (tpInfo.error || 'unknown') : '';
    if (traePts) {
      tpEl.hidden = false;
      // 带上账号名：换过 Trae 账号后，一眼能看出现在统计的是哪个号
      const who = traePts.account ? `【${traePts.account}】` : '';
      tpEl.textContent = `Trae 积分（另计）${who}：${label} ${pointsText} 积分（≈ ${fmtTraeCny(points)}）· 余额 ${traePts.balance} 积分（≈ ${fmtTraeCny(traePts.balance)}）· 本账期已消耗 ${traePts.consumed} 积分${poolSuffix(traePts)}`;
    } else if (tpErr) {
      // 采集断线时也要给出原因，否则整行消失，看起来像功能被删了。
      tpEl.hidden = false;
      tpEl.textContent = `Trae 积分（另计）：暂不可用（${tpErr}）`;
    } else {
      tpEl.hidden = true;
      tpEl.textContent = '';
    }
  }
}

function renderByModel(byModel, lifetimeTokens, traePoints, stats) {
  const titleEl = $('by-model-title');
  if (titleEl) titleEl.textContent = `${t('panel.byModel')} · ${periodLabel()}`;
  const bm = $('by-model');
  const entries = Object.entries(byModel).sort((a, b) =>
    ((b[1].cost || 0) - (a[1].cost || 0)) || ((b[1].tokens || 0) - (a[1].tokens || 0))
  );
  // Trae 没有 token 台账，只能把积分折算成金额并进合计，这样「合计」能和顶部
  // 「今日 API 等价估算」对上。
  const traeUsd = traeUsdFromPoints(traePoints);
  const traeInfo = stats && stats.traePoints && stats.traePoints.available ? stats.traePoints : null;
  // WorkBuddy 自己的积分（credits）：与 Trae 分开记账，但同样折成金额并进合计，
  // 这样「按模型合计」和顶部总计才对得上。
  const wbPoints = workbuddyCreditsForRange(stats);
  const wbUsd = traeUsdFromPoints(wbPoints);
  const wbInfo = workbuddyCreditsInfo(stats);
  if (!entries.length && !traeUsd && !traeInfo && !wbUsd && !wbInfo) { bm.innerHTML = '<div class="empty">' + escapeHtml(t('panel.noData')) + '</div>'; return; }
  const totCost = entries.reduce((s, [, v]) => s + (v.cost || 0), 0) + traeUsd + wbUsd;
  const totTok = entries.reduce((s, [, v]) => s + (v.tokens || 0), 0);
  // Some providers intentionally report zero cost when no matching price is
  // available. Keep the model comparison useful by falling back to tokens.
  const useCostShare = totCost > 0;
  const base = useCostShare ? totCost : (totTok || 1);
  let html = '';
  for (const [model, v] of entries) {
    const share = useCostShare ? (v.cost || 0) : (v.tokens || 0);
    const pct = Math.round((share / base) * 100);
    const cacheRead = v.cacheRead || v.cachedInput || 0;
    const hasDetail = (v.input || v.output || cacheRead || v.cacheWrite5m || v.cacheWrite1h || v.reasoningOutput);
    let detail = '';
    if (hasDetail) {
      detail = `<div class="m-detail">入 ${fmt(v.inputTotal || v.input)} · 出 ${fmt(v.output)} · 缓读 ${fmt(cacheRead)}${v.cacheWrite5m ? ` · 写 ${fmt(v.cacheWrite5m)}` : ''}${v.reasoningOutput ? ` · 推理 ${fmt(v.reasoningOutput)}` : ''}${v.msgs ? ` · ${v.msgs}轮` : ''}</div>`;
    }
    html += `<div class="m-item">`
      + `<div class="m-head"><span class="mc">${escapeHtml(shortModel(model))}</span>`
      + `<span class="m-bar"><i style="width:${pct}%;background:${THEME.color}"></i></span>`
      + `<b class="m-cost">${fmtCny(v.cost || 0)}</b>`
      + `<span class="m-tok">${fmt(v.tokens)} · ${pct}%</span></div>`
      + detail + `</div>`;
  }
  // Trae 积分没有 token 台账，且主积分包用满后区间消耗会长期为 0。只要采集可用就
  // 保留这一行（否则整行消失，看起来像功能没了），并把余额/本账期已消耗一并显示。
  if (traeUsd || traeInfo) {
    const pct = base > 0 ? Math.max(0, Math.min(100, Math.round((traeUsd / base) * 100))) : 0;
    const traeDetail = traeInfo
      ? `余额 ${traeInfo.balance} 积分 · 本账期已消耗 ${traeInfo.consumed} 积分 · 积分套餐无 token 明细${poolSuffix(traeInfo)}`
      : '积分套餐 · 无 token 明细';
    html += `<div class="m-item"><div class="m-head"><span class="mc">Trae 积分（折算）</span>`
      + `<span class="m-bar"><i style="width:${pct}%;background:${THEME.color}"></i></span>`
      + `<b class="m-cost">${fmtCny(traeUsd)}</b>`
      + `<span class="m-tok">${fmt(traePoints)} 积分 · ${pct}%</span></div>`
      + `<div class="m-detail">${traeDetail}</div></div>`;
  }
  // WorkBuddy 积分（折算）行：与 Trae 分列，但同样进「合计」
  if (wbUsd || wbInfo) {
    const pct = base > 0 ? Math.max(0, Math.min(100, Math.round((wbUsd / base) * 100))) : 0;
    const wbDetail = wbInfo
      ? `WorkBuddy 自己记的账 · 累计 ${Math.round(Number(wbInfo.total) || 0)} 分 · ${Number(wbInfo.entries) || 0} 次请求`
      : 'WorkBuddy 积分';
    html += `<div class="m-item"><div class="m-head"><span class="mc">WorkBuddy 积分（折算）</span>`
      + `<span class="m-bar"><i style="width:${pct}%;background:${THEME.color}"></i></span>`
      + `<b class="m-cost">${fmtCny(wbUsd)}</b>`
      + `<span class="m-tok">${Math.round(wbPoints * 100) / 100} 分 · ${pct}%</span></div>`
      + `<div class="m-detail">${wbDetail}</div></div>`;
  }
  html += `<div class="m-item m-total"><div class="m-head"><span class="mc">合计（${escapeHtml(periodLabel())}）</span>`
    + `<span class="m-bar"></span><b class="m-cost">${fmtCny(totCost)}</b>`
    + `<span class="m-tok">${fmt(totTok)}</span></div></div>`;
  html += `<div class="m-item"><div class="m-head"><span class="mc">历史总 Token</span>`
    + `<span class="m-bar"></span><span class="m-tok">${fmt(lifetimeTokens || 0)}</span></div></div>`;
  bm.innerHTML = html;
}

const STATE_META = {
  working: { key: 'state.working', cls: 'st-working' },
  juggling: { key: 'state.juggling', cls: 'st-working' },
  sweeping: { key: 'state.sweeping', cls: 'st-working' },
  thinking: { key: 'state.thinking', cls: 'st-thinking' },
  loafing: { key: 'state.loafing', cls: 'st-idle' },
  waiting: { key: 'state.waiting', cls: 'st-waiting' },
  needsinput: { key: 'state.needsinput', cls: 'st-needsinput' },
  error: { key: 'state.error', cls: 'st-error' },
  done: { key: 'state.done', cls: 'st-done' },
  idle: { key: 'state.idle', cls: 'st-idle' },
  sleeping: { key: 'state.sleeping', cls: 'st-sleeping' },
  greet: { key: 'state.greet', cls: 'st-greet' },
  talking: { key: 'state.talking', cls: 'st-talking' },
};

const AGENT_ICON = {
  claude: '<svg viewBox="0 0 24 24" fill="#d97757"><path d="M12 1l2.2 6.3L20.5 5l-4 5.4 6.5 1.6-6.5 1.6 4 5.4-6.3-2.3L12 23l-2.2-6.3L3.5 19l4-5.4L1 12l6.5-1.6-4-5.4 6.3 2.3z"/></svg>',
  codex: '<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#3b82f6"/><path d="M7 8l4 4-4 4" stroke="#fff" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 16.5h4.5" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/></svg>',
  trae: '<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#16b8a6"/><path d="M7 17L17 7M17 7H9M17 7V15" stroke="#fff" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  workbuddy: '<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#6d5efc"/><path d="M12 6l1.35 3.65L17 11l-3.65 1.35L12 16l-1.35-3.65L7 11l3.65-1.35z" fill="#fff"/></svg>',
  opencode: '<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#17181c"/><path d="M8.5 6.5v11L17.5 12z" fill="#ff5f1f"/></svg>',
  zcode: '<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#e11d48"/><path d="M7.5 8h9M16.5 8l-9 8M7.5 16h9" stroke="#fff" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  dsh: '<svg viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#4d6bfe"/><path d="M8 6.6h3.6a5.4 5.4 0 0 1 0 10.8H8z" fill="#fff"/><path d="M10.6 9.2h1.1a2.8 2.8 0 0 1 0 5.6h-1.1z" fill="#4d6bfe"/></svg>',
};
const AGENT_NAME = { claude: 'Claude', codex: 'Codex', trae: 'TRAE', workbuddy: 'WorkBuddy', opencode: 'opencode', zcode: 'ZCode', dsh: 'DSH' };

function renderSessList(sessions) {
  const el = $('sess-list');
  const activeStates = new Set(['waiting', 'needsinput', 'error', 'working', 'juggling', 'sweeping', 'thinking', 'loafing']);
  const priority = { waiting: 0, needsinput: 1, error: 2, sweeping: 3, juggling: 4, working: 5, thinking: 6, loafing: 7 };
  const filtered = (sessions || [])
    .filter((s) => s && !s.headless && (activeStates.has(s.state) || s.badge === 'done' || s.badge === 'interrupted'))
    .sort((a, b) => {
      const ae = a.badge === 'interrupted' ? 'error' : a.badge === 'done' ? 'done' : a.state;
      const be = b.badge === 'interrupted' ? 'error' : b.badge === 'done' ? 'done' : b.state;
      const ap = ae === 'done' ? 8 : (priority[ae] == null ? 9 : priority[ae]);
      const bp = be === 'done' ? 8 : (priority[be] == null ? 9 : priority[be]);
      return ap - bp || Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    });
  if (!filtered.length) {
    el.innerHTML = '<div class="empty">' + escapeHtml(t('panel.noActiveSession')) + '</div>';
    return;
  }
  el.innerHTML = filtered
    .slice(0, 8)
    .map((s) => {
      const effState = s.state === 'idle' && s.badge === 'done' ? 'done'
        : s.state === 'idle' && s.badge === 'interrupted' ? 'error'
        : s.state;
      const m = STATE_META[effState] || STATE_META.idle;
      const background = backgroundStatus(s);
      const showBackground = background
        && (effState === 'working' || effState === 'juggling' || effState === 'sweeping' || effState === 'thinking');
      const detail =
        effState === 'waiting' ? escapeHtml(s.reason ? t('wait.' + s.reason) : t('wait.default'))
        : effState === 'needsinput' ? escapeHtml((s.choice && s.choice.question) || t('state.needsinput'))
        : showBackground ? escapeHtml(background)
        : (effState === 'working' || effState === 'juggling' || effState === 'sweeping' || effState === 'thinking') && s.op ? escapeHtml(s.op)
        : escapeHtml(t(m.key));
      const context = contextLabel(s.contextPercent);
      const contextSuffix = context ? ` · ${context}` : '';
      const icon = AGENT_ICON[s.agent] || AGENT_ICON.claude;
      const who = AGENT_NAME[s.agent] || 'Claude';
      const proj = escapeHtml(s.alias || s.project || '');
      const detailTitle = `${detail}${contextSuffix}`;
      return `<div class="row sess"><span class="badge ${m.cls}">${escapeHtml(t(m.key))}</span><span class="sess-agent" title="${who}">${icon}</span><span class="sess-proj" title="${proj}">${proj}</span><span class="sess-op" title="${detailTitle}">${detail}${escapeHtml(contextSuffix)}</span></div>`;
    })
    .join('');
}

function todayHourRow(s, hour) {
  // 今日视图每根柱可同时报金额和 token（两个口径来自主进程合并后的 24 长数组）。
  // 与顶部估算卡共用 hourUsageRow，避免「柱子有数、卡片是 0」。
  return hourUsageRow(s, hour);
}

function buildChartPoints(s) {
  if (usageRange === 'today') {
    const values = usageMetric === 'cost' ? (s.hourly || []) : (s.hourlyTok || []);
    const hours = values.length === 24 ? values : new Array(24).fill(0);
    return hours.map((value, hour) => {
      const api = Number(value) || 0;
      // 费用视图把当日积分的小时台账画进柱子（Trae + WorkBuddy）；
      // Token 视图保持 API token——积分不是 token，不造假数。
      const v = usageMetric === 'cost' ? api + traeUsdFromPoints(pointsForHour(s, hour)) : api;
      return {
        value: v,
        label: `${hour}:00`,
        axis: [0, 6, 12, 18, 23].includes(hour) ? `${hour}${t('panel.hourUnit')}` : '',
        isNow: hour === new Date().getHours(),
        hour, // 今日柱带小时标记，供点选
        key: null,
      };
    });
  }

  const daily = s.daily || {};
  const todayKey = localDayKey(new Date());
  const points = [];
  for (let offset = rangeDays() - 1; offset >= 0; offset--) {
    const date = localDateOffset(offset);
    const key = localDayKey(date);
    const row = key === todayKey ? (s.today || {}) : (daily[key] || {});
    // 费用口径与「按模型合计/顶部总计」一致：API 成本 + 当日积分折算（Trae + WorkBuddy）。
    // Token 口径保持 API token——积分不是 token，不造假数。
    const value = usageMetric === 'cost'
      ? (Number(row.cost) || 0) + traeUsdFromPoints(pointsForDay(s, key))
      : Number(row.tokens) || 0;
    const label = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const tick = rangeDays() === 7
      ? [0, 2, 4, 6].includes(points.length)
      : [0, 6, 12, 18, 24, 29].includes(points.length);
    points.push({ value, label, axis: tick ? label : '', isNow: key === todayKey, key });
  }
  return points;
}

function renderChart(s) {
  const el = $('chart');
  const axis = $('chart-axis');
  if (!el || !axis) return;
  const points = buildChartPoints(s);
  const max = Math.max(0.000001, ...points.map((point) => point.value));
  let total = 0;
  let peakIndex = -1;
  let peakValue = 0;
  const count = points.length || 1;
  el.style.setProperty('--bar-count', count);
  axis.style.setProperty('--bar-count', count);
  el.innerHTML = points.map((point, index) => {
    const value = point.value;
    total += value;
    if (value > peakValue) { peakValue = value; peakIndex = index; }
    const pct = Math.max(4, Math.round((value / max) * 100));
    let cls = value <= 0 ? 'bar empty' : point.isNow ? 'bar now' : 'bar';
    if (point.key && point.key === selectedDay) cls += ' selected';
    if (point.hour != null && selectedHour === point.hour) cls += ' selected';
    const display = usageMetric === 'cost' ? fmtCny(value) : fmt(value) + ' tokens';
    const barBg = point.isNow ? THEME.nowGradient : THEME.barGradient;
    const hourAttr = point.hour != null ? ` data-hour="${point.hour}"` : '';
    return `<div class="${cls}" data-label="${escapeHtml(point.label)}" data-v="${escapeHtml(display)}" data-day="${escapeHtml(point.key || '')}"${hourAttr} style="height:${pct}%;background:${value <= 0 ? '' : barBg}" title="${escapeHtml(point.label)} · ${escapeHtml(display)}"></div>`;
  }).join('');
  axis.innerHTML = points.map((point) => `<span>${escapeHtml(point.axis)}</span>`).join('');

  const peak = peakIndex >= 0 ? points[peakIndex] : null;
  const range = periodLabel();
  // 当日积分折算（Trae + WorkBuddy）。日柱/日读数含它；今日 24 小时柱没有小时台账，
  // 柱子保持 API 口径，读数里单独注明，避免「图和合计对不上」。
  const dayPointsUsd = (day) => traeUsdFromPoints(pointsForDay(s, day));
  if (selectedDay) {
    const day = normalizeUsageRow(dayUsageRow(s, selectedDay));
    hoursSummary = `${range}合计 ${fmtCny(day.cost + dayPointsUsd(selectedDay))} · ${fmt(day.tokens)} tokens · ${day.msgs} 轮（再点一次取消）`;
  } else if (selectedHour != null && usageRange === 'today') {
    const row = todayHourRow(s, selectedHour);
    const detail = (s.hourlyDetail || [])[selectedHour];
    const msgs = hasUsageData(detail) ? (detail.msgs || detail.messages || 0) : null;
    hoursSummary = `${range}合计 ${fmtCny(row.cost + traeUsdFromPoints(pointsForHour(s, selectedHour)))} · ${fmt(row.tokens)} tokens${msgs == null ? '' : ` · ${msgs} 轮`}（再点一次取消）`;
  } else {
    // 费用视图的柱子（今日小时柱 + 日柱）都已包含积分折算，读数不再重复提示；
    // Token 视图的柱子只有 API token（积分不是 token），积分单独注明。
    let rangePoints = 0;
    if (usageRange === 'today') rangePoints = pointsForDay(s, localDayKey(new Date()));
    else for (let offset = rangeDays() - 1; offset >= 0; offset--) rangePoints += pointsForDay(s, localDayKey(localDateOffset(offset)));
    const note = usageMetric !== 'cost' && rangePoints > 0
      ? ` · 积分另计 ${fmtCny(traeUsdFromPoints(rangePoints))}` : '';
    hoursSummary = usageMetric === 'cost'
      ? `${range}总计 ${fmtCny(total)} · 峰值 ${peak ? `${peak.label} ${fmtCny(peakValue)}` : '—'}`
      : `${range}总计 ${fmt(total)} tokens · 峰值 ${peak ? `${peak.label} ${fmt(peakValue)}` : '—'}${note}`;
  }
  const ro = $('hours-readout');
  if (ro) ro.innerHTML = hoursSummary;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// 事件监听
window.pet.onPanelStats(render);
window.pet.onPrice((m) => {
  const el = $('price-src');
  if (!el || !m) return;
  const sources = Array.isArray(m.sources) ? m.sources : [];
  const names = sources.map((source) => source.name).filter(Boolean).join('、');
  const scope = names ? `${names} · ${m.count || 0} 个模型` : `${m.count || 0} 个模型`;
  const sync = m.sync && typeof m.sync === 'object' ? m.sync : {};
  let syncText = '';
  if (sync.phase === 'scheduled') syncText = ' · 等待同步';
  if (sync.phase === 'syncing') syncText = ' · 正在同步…';
  if (sync.phase === 'error') {
    const retryMs = Math.max(0, Number(sync.nextAttemptTs) - Date.now());
    const retryMin = Math.max(1, Math.ceil(retryMs / 60000));
    syncText = ` · 同步失败，约 ${retryMin} 分钟后重试`;
  }
  if (m.live) {
    const when = m.ts ? new Date(m.ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '缓存';
    el.textContent = `价目表: 在线（${scope}，${when} 更新）${m.stale ? ' · 缓存已过期' : ''}${syncText}`;
  } else if (m.mixed) {
    el.textContent = `价目表: 部分在线、部分内置（${scope}）${m.stale ? ' · 缓存已过期' : ''}${syncText}`;
  } else {
    el.textContent = `价目表: 内置价格（${scope}）${syncText}`;
  }
  const pricingHint = m.estimate ? '部分数据源在未匹配到精确价格时会采用估算；WorkBuddy 未匹配模型不计费。' : '所有数据源均使用精确价格或用户覆盖。';
  el.title = sync.phase === 'error' && sync.error
    ? `${pricingHint} 最近一次同步失败：${sync.error}`
    : pricingHint;
});

function applyStaticI18n() {
  document.documentElement.lang = 'zh-CN';
  document.title = 'AgentPaw · AI 桌伴 · 详情';
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
}

$('close').addEventListener('click', () => window.pet.closePanel());

// 详情面板是独立窗口，ESC 直接收起它，不需要把鼠标移到右上角。
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  window.pet.closePanel();
});

function animateChartChange() {
  const chart = $('view-hours');
  if (typeof chart.animate !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  chart.getAnimations().forEach((animation) => animation.cancel());
  chart.animate([{ opacity: .3, transform: 'translateY(4px)' }, { opacity: 1, transform: 'translateY(0)' }],
    { duration: 300, easing: 'cubic-bezier(.22, 1, .36, 1)' });
}

document.querySelectorAll('.metric-tabs .mt').forEach((b) =>
  b.addEventListener('click', () => {
    usageMetric = b.dataset.metric === 'cost' ? 'cost' : 'tokens';
    try { localStorage.setItem('agentpaw-usage-metric', usageMetric); } catch {}
    document.querySelectorAll('.metric-tabs .mt').forEach((x) => {
      x.classList.toggle('active', x === b);
      x.setAttribute('aria-pressed', String(x === b));
    });
    if (lastStats) {
      renderChart(lastStats);
      animateChartChange();
    }
  })
);
// 启动时把高亮同步到记忆的视图（HTML 里写死的 active 可能和默认值不一致）。
document.querySelectorAll('.metric-tabs .mt').forEach((x) => {
  const on = (x.dataset.metric === 'cost') === (usageMetric === 'cost');
  x.classList.toggle('active', on);
  x.setAttribute('aria-pressed', String(on));
});

document.querySelectorAll('.range-tabs .range').forEach((b) =>
  b.addEventListener('click', () => {
    usageRange = ['today', '7d', '30d'].includes(b.dataset.range) ? b.dataset.range : 'today';
    selectedDay = null; // 换区间后回到区间视图，避免停留在某一天
    selectedHour = null; // 小时点选只在今日视图存在
    document.querySelectorAll('.range-tabs .range').forEach((x) => {
      x.classList.toggle('active', x === b);
      x.setAttribute('aria-pressed', String(x === b));
    });
    if (lastStats) {
      renderSummary(lastStats);
      renderRangeDetails(lastStats);
      renderByModel(rangeByModel(lastStats), lastStats.lifetime && lastStats.lifetime.tokens, rangeTraePoints(lastStats), lastStats);
      renderChart(lastStats);
      animateChartChange();
    }
  })
);

// 点趋势图里的某一天 → 面板各块都切到那天的消耗；再点一次取消。
// 今日视图点某小时 → 「Token 明细」「按模型」同样切到该小时的用量；再点一次取消。
$('chart').addEventListener('click', (e) => {
  const bar = e.target.closest('.bar');
  if (!bar) return;
  if (bar.dataset.hour !== undefined) {
    const hour = Number(bar.dataset.hour);
    selectedHour = selectedHour === hour ? null : hour;
    if (lastStats) {
      renderSummary(lastStats); // 顶部估算卡跟随点选的小时
      renderRangeDetails(lastStats);
      renderByModel(rangeByModel(lastStats), lastStats.lifetime && lastStats.lifetime.tokens, rangeTraePoints(lastStats), lastStats);
      renderChart(lastStats);
    }
    return;
  }
  const day = bar.dataset.day;
  if (!day) return;
  selectedDay = selectedDay === day ? null : day;
  if (lastStats) {
    renderSummary(lastStats); // 顶部估算卡跟随点选的这一天
    renderRangeDetails(lastStats);
    renderByModel(rangeByModel(lastStats), lastStats.lifetime && lastStats.lifetime.tokens, rangeTraePoints(lastStats), lastStats);
    renderChart(lastStats);
  }
});

// 悬停查看具体数值（同一根柱子悬停移动时不重复重写 innerHTML）
let lastHoverBar = null;
$('chart').addEventListener('mouseover', (e) => {
  const bar = e.target.closest('.bar');
  if (!bar || bar === lastHoverBar) return;
  lastHoverBar = bar;
  $('hours-readout').innerHTML = `${escapeHtml(bar.dataset.label)} · <b>${escapeHtml(bar.dataset.v)}</b>`;
});
$('chart').addEventListener('mouseleave', () => {
  lastHoverBar = null;
  $('hours-readout').innerHTML = hoursSummary;
});

// 初始化
(async () => {
  applyStaticI18n();
  applyAgentTheme();
  const s = await window.pet.getStats();
  if (s) render(s);
  // 首次数据渲染后，延迟一次确保内容完全渲染，再做自适应高度
  setTimeout(fitOnce, 300);
})();
