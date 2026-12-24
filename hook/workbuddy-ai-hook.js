#!/usr/bin/env node
'use strict';

// 打工伙伴 AgentPaw hook for WorkBuddy AI（国际版）—— 薄封装，复用共享 hook 逻辑。
// 国际版配置在 ~/.workbuddy-ai/settings.json，数据在 ~/.workbuddy-ai/projects 与
// workbuddy.db，事件格式与国内版一致（session_id + transcript_path）。
// 与国内版的区别只有上报的 agentId 为 'workbuddy-ai'，避免两版会话互相串台。
// Install via backend/workbuddy-ai-hookinstall.js.

const hook = require('../backend/hook-common');

if (require.main === module) {
  hook.runHook(process.argv[2], 'workbuddy-ai');
}

module.exports = { runHook: hook.runHook, EVENT_STATE: hook.EVENT_STATE };
