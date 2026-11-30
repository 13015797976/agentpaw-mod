'use strict';

// 金额显示统一人民币（2026-09-24 用户决定）。
// 账本内部保持美元/百万 tokens 口径（models.dev 与各 DEFAULT_PRICING 都是 USD），
// 仅在【显示层】用 fmtCny() 换算成人民币；zcode-pricing.json 允许直接写人民币
// （文件声明 "currency": "CNY"，加载时按同一汇率折回内部口径），改汇率只改这里。
//
// UMD：module.exports 给 Node（backend），window.AgentPawMoney 给渲染端 <script>。

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) { root.AgentPawMoney = api; root.WorkMeowMoney = api; } // 两个名字都注册，兼容旧引用
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  const CNY_PER_USD = 7.2;
  // Trae 积分 → 人民币兑率：40 积分 ≈ ¥1（用户口径 2026-09-24），即 1 积分 = ¥0.025。
  // 兑率变化只改这一处。
  const TRAE_POINT_CNY = 0.025;

  function cny(usd) {
    return (Number(usd) || 0) * CNY_PER_USD;
  }

  // '¥2.672'；digits 默认 3 位小数（与原 $ 展示精度一致）。
  function fmtCny(usd, digits) {
    const d = Number.isFinite(digits) ? digits : 3;
    return '¥' + cny(usd).toFixed(d);
  }

  // Trae 积分数 → 人民币显示（chip 的「今日」用）。
  function fmtCnyFromPoints(points, digits) {
    const d = Number.isFinite(digits) ? digits : 2;
    return '¥' + ((Number(points) || 0) * TRAE_POINT_CNY).toFixed(d);
  }

  // 「今日」总人民币 = API 用量（内部美元口径）+ Trae 积分消耗（按兑率）。
  function fmtCnyTotal(usdPart, pointsPart, digits) {
    const d = Number.isFinite(digits) ? digits : 2;
    const total = cny(usdPart) + (Number(pointsPart) || 0) * TRAE_POINT_CNY;
    return '¥' + total.toFixed(d);
  }

  return { CNY_PER_USD, TRAE_POINT_CNY, cny, fmtCny, fmtCnyFromPoints, fmtCnyTotal };
});
