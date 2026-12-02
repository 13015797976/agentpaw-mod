'use strict';

// Privacy mode is a presentation boundary. Core state, metering, permissions,
// and local persistence keep working normally; only renderer-bound snapshots
// and events are stripped of content that is unsafe on a shared screen.

const { t } = require('../shared/i18n');

function privateProject() {
  return t('privacy.project');
}

// 授权/提问卡不能跟着隐私模式一起消失：桌宠常常是 Claude Code 唯一的作答入口，
// 卡一旦被清空，hook 会一直挂到超时才回落终端（表现为「点了工具没反应」）。
// 所以只遮蔽「内容」，保留决策结构（options / permId / allowInput）。
// kind='ask'（AskUserQuestion）例外：答案要按原问题文本回填（permission.js
// buildElicitationUpdatedInput 按 question 匹配），遮掉问题就等于答非所问，
// 因此只替换项目名。
function maskChoice(choice) {
  if (!choice || typeof choice !== 'object') return null;
  // 只有「不答就会卡住调用方」的卡片才保留：perm / plan / ask。
  // continue（模型输出预览 + 去回复）没有决策语义，隐私模式下照旧整张隐藏，
  // 否则等于把模型正文直接摊在共享屏幕上。
  if (choice.kind !== 'perm' && choice.kind !== 'plan' && choice.kind !== 'ask') return null;
  const base = { ...choice, project: privateProject() };
  if (choice.kind === 'ask') return base;
  if (choice.kind === 'plan') return { ...base, question: t('privacy.pendingPlan') };
  return { ...base, question: t('privacy.pendingPerm') };
}

function protectStats(stats, enabled) {
  if (!stats || typeof stats !== 'object') return stats;
  const privacyMode = enabled === true;
  if (!privacyMode) return { ...stats, privacyMode: false };

  const sessions = Array.isArray(stats.sessions)
    ? stats.sessions.map((session) => ({
      ...session,
      project: privateProject(),
      alias: '',
      op: null,
      choice: maskChoice(session.choice),
    }))
    : [];
  const actions = Array.isArray(stats.actions)
    ? stats.actions.map((action) => ({ ...action, choice: maskChoice(action.choice) }))
    : [];
  const lastOps = Array.isArray(stats.lastOps)
    ? stats.lastOps.map((op) => ({
      ...op,
      detail: t('privacy.hiddenDetail'),
      file: '',
      project: privateProject(),
    }))
    : [];

  return {
    ...stats,
    privacyMode: true,
    active: stats.active ? { ...stats.active, project: privateProject() } : stats.active,
    sessions,
    actions,
    recent: Array.isArray(stats.recent) ? stats.recent.map(row => ({ ...row, project: privateProject(), alias: '' })) : [],
    lastOps,
    // Diagnostics are not currently rendered, but may contain local source
    // paths. Keep them out of the renderer contract while privacy mode is on.
    diagnostics: null,
  };
}

function protectEvent(event, enabled) {
  if (!event || typeof event !== 'object' || enabled !== true) return event;
  const safe = {
    ...event,
    project: privateProject(),
    choice: maskChoice(event.choice),
  };

  if (event.kind === 'operation') {
    safe.detail = t('privacy.hiddenDetail');
    safe.file = '';
  } else if (event.kind === 'say') {
    safe.text = t('privacy.newMessage');
    safe.emotion = null;
  } else if (event.kind === 'user-turn') {
    safe.emotion = null;
  } else if (event.kind === 'error') {
    safe.text = t('err.default');
    safe.errorType = null;
  }
  return safe;
}

module.exports = { protectStats, protectEvent };
