'use strict';

// Single source of truth for the AI-coding tools PET can monitor.
//
// Each tool produces sessions in core with a stable `agentId` (the value the
// hook/server stamps on every event). The renderer, tray menu, and event
// routing talk in SHORT KEYS (claude / codex / trae / workbuddy). This module
// is the ONLY place that maps between the two, so adding a tool = adding one
// row here + a hook script + an installer.
//
// `label` is the human tool name; `short` is the compact label used in the
// panel/session row. The product now has one shared pet, so per-agent display
// names do not belong in this table.
//
// UMD-ish: module.exports for Node, window.AgentPawAgents for the renderer (<script>).

// 产品决定（2026-08-07）：对外只有一只「打工伙伴」，不再按工具分出独立桌宠。
const AGENTS = {
  claude: {
    id: 'claude-code',          // session agentId stamped by agentpaw-hook.js
    label: 'Claude Code',
    short: 'Claude',
  },
  codex: {
    id: 'codex',                // session agentId stamped by codex-watch.js
    label: 'Codex',
    short: 'Codex',
  },
  trae: {
    id: 'trae',                 // session agentId stamped by trae-hook.js
    label: 'TRAE',
    short: 'TRAE',
    badge: 'T',
  },
  traework: {
    id: 'traework',             // session agentId stamped by trae-watch (TRAE SOLO CN 根)
    label: 'TraeWork',
    short: 'TraeWork',
    badge: 'TW',
  },
  workbuddy: {
    id: 'workbuddy',            // session agentId stamped by workbuddy-hook.js
    label: 'WorkBuddy',
    short: 'WorkBuddy',
    badge: 'WB',
  },
  workbuddyai: {
    id: 'workbuddy-ai',         // session agentId stamped by workbuddy-ai-hook.js（国际版 WorkBuddy AI）
    label: 'WorkBuddy AI',
    short: 'WorkBuddy AI',
    badge: 'WA',
  },
  opencode: {
    id: 'opencode',             // session agentId stamped by opencode-plugin.js
    label: 'opencode',
    short: 'opencode',
  },
  zcode: {
    id: 'zcode',                // session agentId stamped by zcode-hook.js
    label: 'ZCode',
    short: 'ZCode',
    badge: 'Z',
  },
  // DSH (DeepSeek Harness)：只读扫描它的会话日志（dsh-metering.js），
  // 不走 hook；会话由扫描器播种，状态默认 idle。
  dsh: {
    id: 'dsh',
    label: 'DSH',
    short: 'DSH',
    badge: 'D',
  },
};

// 展示名册（用户选定，2026-09-24）：桌宠的状态展示/完成提示只覆盖这 4 个工具，
// 其余来源（claude / codex / opencode）继续上报但不出现在桌宠任何界面里。
// 2026-10-19 加入 DSH（用户要求接入）。
// 2026-12-24：加入 workbuddyai（WorkBuddy 国际版）。traework 保留在后端名册里
// 以便完成提醒/事件过滤继续生效；桌宠标签行的合并（trae + traework）与按需显隐
// 由 renderer/pet.js 的展示层负责。
const DISPLAY_TOOLS = ['workbuddy', 'workbuddyai', 'traework', 'trae', 'zcode', 'dsh'];

const SHORT_KEYS = Object.keys(AGENTS);

// session agentId (e.g. 'claude-code') → short key (e.g. 'claude').
// Unknown / legacy values fall back to 'claude' for backward compatibility.
function shortKey(agentId) {
  if (!agentId) return 'claude';
  for (const k of SHORT_KEYS) {
    if (AGENTS[k].id === agentId) return k;
  }
  return 'claude';
}

// short key → full session agentId.
function agentId(key) {
  return AGENTS[key] ? AGENTS[key].id : 'claude-code';
}

function isKnownAgentId(id) {
  if (!id) return false;
  return SHORT_KEYS.some((k) => AGENTS[k].id === id);
}

function isKnownKey(key) {
  return Object.prototype.hasOwnProperty.call(AGENTS, key);
}

function label(key) {
  return AGENTS[key] ? AGENTS[key].label : (key || 'Claude');
}

function shortLabel(key) {
  return AGENTS[key] ? AGENTS[key].short : (key || 'Claude');
}

// 工具徽标（[WB][TW][T][Z]），没配的回落 short。
function badgeLabel(key) {
  return AGENTS[key] ? (AGENTS[key].badge || AGENTS[key].short) : (key || '');
}

function isDisplayTool(key) {
  return DISPLAY_TOOLS.indexOf(key) !== -1;
}

const agentRegistry = {
  AGENTS,
  SHORT_KEYS,
  DISPLAY_TOOLS,
  shortKey,
  agentId,
  isKnownAgentId,
  isKnownKey,
  label,
  shortLabel,
  badgeLabel,
  isDisplayTool,
};

if (typeof module !== 'undefined' && module.exports) module.exports = agentRegistry;
if (typeof window !== 'undefined') window.AgentPawAgents = agentRegistry;
