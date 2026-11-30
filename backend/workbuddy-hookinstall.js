'use strict';

// Merge-safe WorkBuddy hook installer.
//
// Writes lifecycle hooks into ~/.workbuddy/settings.json (same `hooks` shape as
// Claude Code). WorkBuddy does NOT use the blocking PermissionRequest hook — the
// pet just monitors WorkBuddy's activity, it doesn't approve actions for it.
//
// WorkBuddy's hook vocabulary is a SUPERSET of Claude Code's. We subscribe to
// ElicitationResult on top of the shared set because it is WorkBuddy's only
// explicit "the user answered, the wait is over" signal — without it the cat
// keeps asking for a reply until the next tool call happens to land.

const os = require('os');
const path = require('path');
const { createInstaller } = require('./hookinstall-base');
const hookRuntime = require('./hook-runtime');

const SETTINGS_PATH = path.join(os.homedir(), '.workbuddy', 'settings.json');
const HOOK_SCRIPT = hookRuntime.runtimeHookPath('workbuddy-hook.js');
const MARKER = 'workbuddy-hook.js';

// ★ 2026-10-24 本地修改（备份: workbuddy-hookinstall.js.bak-20261024）
// 从事件表里移除了 'PostToolUse'。原因：
//   backend/hook-common.js 中 PreToolUse 与 PostToolUse 都映射到同一个 'working' 状态，
//   且耗时的 pidwalk 只对 FOCUS_EVENTS(含 PreToolUse) 执行 → PostToolUse 纯冗余。
//   而宿主每触发一次 hook 都要现起一个 pwsh（实测 2.3s），一次工具调用因此白等 ~6s。
//   移除后每次工具调用只跑 PreToolUse，状态语义完全不变。
// 注意：hookinstall-base.js 的 hooksCurrent() 会校验 COMMAND_EVENTS 里每个事件都存在，
//   所以只改 settings.json 会被判定"不完整"而全量重装 —— 必须在这里一起改。
const COMMAND_EVENTS = [
  'SessionStart', 'SessionEnd', 'UserPromptSubmit',
  'PreToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure',
  'SubagentStart', 'SubagentStop',
  'PreCompact', 'PostCompact',
  'Notification', 'Elicitation', 'ElicitationResult',
];

module.exports = createInstaller({
  integrationId: 'workbuddy',
  integrationLabel: 'WorkBuddy',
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
