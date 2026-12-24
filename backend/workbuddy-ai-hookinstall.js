'use strict';

// Merge-safe hook installer for WorkBuddy AI（国际版）.
// 写入 ~/.workbuddy-ai/settings.json，与国内版 ~/.workbuddy/settings.json 完全隔离。
// marker 用独立脚本名 workbuddy-ai-hook.js（与国内版 workbuddy-hook.js 互不包含），
// 这样两套安装器的 isOurCommand / 卸载清理只动自己的 hook，互不误删。

const os = require('os');
const path = require('path');
const { createInstaller } = require('./hookinstall-base');
const hookRuntime = require('./hook-runtime');

const SETTINGS_PATH = path.join(os.homedir(), '.workbuddy-ai', 'settings.json');
const HOOK_SCRIPT = hookRuntime.runtimeHookPath('workbuddy-ai-hook.js');
const MARKER = 'workbuddy-ai-hook.js';

// 与国内版保持一致：去掉冗余的 PostToolUse（避免每次工具调用多起一次进程）。
const COMMAND_EVENTS = [
  'SessionStart', 'SessionEnd', 'UserPromptSubmit',
  'PreToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure',
  'SubagentStart', 'SubagentStop',
  'PreCompact', 'PostCompact',
  'Notification', 'Elicitation', 'ElicitationResult',
];

module.exports = createInstaller({
  integrationId: 'workbuddyai',
  integrationLabel: 'WorkBuddy AI',
  detectPath: path.dirname(SETTINGS_PATH),
  settingsPath: SETTINGS_PATH,
  hookScript: HOOK_SCRIPT,
  marker: MARKER,
  events: COMMAND_EVENTS,
  withPermission: false,
});

if (require.main === module) {
  const { readRuntimeConfig } = require('./transport');
  if (process.argv.includes('--uninstall')) {
    console.log(module.exports.unregisterHooks({ backup: true }));
  } else {
    hookRuntime.stageHookRuntime();
    const runtime = readRuntimeConfig();
    console.log(module.exports.registerHooks(runtime && runtime.port, runtime && runtime.token));
  }
}
