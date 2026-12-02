'use strict';

// 回归测试（无依赖、不启动 Electron、不碰真实 ~/.agentpaw）。
//
// 覆盖 2026-12-02 那轮修复的关键不变量：
//   A. 待授权请求必须进 actions —— 否则 4 秒快照会把授权卡刷掉，Claude Code 挂到超时
//   B. 隐私模式不能吞掉授权卡（只遮蔽内容）
//   C. 未决授权超时收敛到 3 分钟
//   D. 配置写盘失败要如实汇报，且损坏的配置不能被默认值覆盖
//   E. sharp 不进启动链
//   F. 签到默认关闭，老用户沿用已存设置
//
// 用法：npm test   或   node test/regression.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const APP = path.join(__dirname, '..');
const HOME = path.join(os.tmpdir(), 'agentpaw-regression-home');
fs.rmSync(HOME, { recursive: true, force: true });
fs.mkdirSync(HOME, { recursive: true });
// 把 STATE_DIR 指到临时目录：paths.js 在 require 时按 os.homedir() 算路径。
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, err: (err && err.message) || String(err) }); }
}
const req = (rel) => require(path.join(APP, rel));

// ── A. 授权请求必须进 actions ───────────────────────────────────────────────
const adapter = req('backend/adapter.js');

function snapshot() {
  return {
    ts: Date.now(),
    active: null,
    sessions: [
      { id: 'c1', agentId: 'claude-code', state: 'working', cwd: 'D:/proj/claude-proj', updatedAt: 1, idleMs: 0, headless: false },
      { id: 't1', agentId: 'trae', state: 'working', cwd: 'D:/proj/trae-proj', updatedAt: 2, idleMs: 0, headless: false },
    ],
  };
}
function pending() {
  return [
    { id: 'p-claude', sessionId: 'c1', toolName: 'Bash', toolInput: { command: 'npm test' }, suggestions: [] },
    { id: 'p-trae', sessionId: 't1', toolName: 'Bash', toolInput: { command: 'ls' }, suggestions: [] },
  ];
}

check('A1 Claude 的待授权请求进入 actions', () => {
  const stats = adapter.buildPetStats(snapshot(), pending(), {}, {});
  const ids = stats.actions.map((a) => a.id);
  assert.ok(ids.includes('p-claude'), '缺少 p-claude，实际: ' + JSON.stringify(ids));
  assert.ok(ids.includes('p-trae'), '缺少 p-trae');
  assert.strictEqual(stats.waitingCount, 2, 'waitingCount 应含 Claude 授权');
});

check('A2 Claude 授权卡带出项目名（来自会话 cwd）', () => {
  const stats = adapter.buildPetStats(snapshot(), pending(), {}, {});
  const act = stats.actions.find((a) => a.id === 'p-claude');
  assert.strictEqual(act.choice.project, 'claude-proj');
  assert.strictEqual(act.choice.kind, 'perm');
  assert.ok(act.choice.options.some((o) => o.key === 'allow'));
  assert.ok(act.choice.options.some((o) => o.key === 'deny'));
});

check('A3 会话行仍只显示展示名册（不被 Claude 污染）', () => {
  const stats = adapter.buildPetStats(snapshot(), pending(), {}, {});
  const agents = stats.sessions.map((s) => s.agent);
  assert.deepStrictEqual(agents, ['trae'], '会话行应只有 trae，实际: ' + JSON.stringify(agents));
});

check('A4 无会话档案的授权请求也不丢', () => {
  const stats = adapter.buildPetStats(
    { ts: Date.now(), active: null, sessions: [] },
    [{ id: 'p-orphan', sessionId: 'nope', toolName: 'Edit', toolInput: { file_path: 'a.js' }, suggestions: [] }],
    {}, {});
  assert.ok(stats.actions.some((a) => a.id === 'p-orphan'));
});

// ── B. 隐私模式不能吞掉授权卡 ──────────────────────────────────────────────
const privacy = req('backend/privacy.js');

check('B1 隐私模式下 perm 卡仍可作答，但内容被遮蔽', () => {
  const stats = adapter.buildPetStats(snapshot(), pending(), {}, {});
  const masked = privacy.protectStats(stats, true);
  const act = masked.actions.find((a) => a.id === 'p-claude');
  assert.ok(act, '隐私模式下 action 消失了');
  assert.ok(act.choice, 'choice 被清空 → 卡片永远弹不出来');
  assert.ok(act.choice.options.some((o) => o.key === 'allow'), '允许按钮丢了');
  assert.ok(act.choice.options.some((o) => o.key === 'deny'), '拒绝按钮丢了');
  assert.strictEqual(act.choice.project, '私密任务');
  assert.ok(!String(act.choice.question).includes('npm test'), '命令内容没被遮蔽: ' + act.choice.question);
});

check('B2 隐私模式下 ask 卡保留问题文本（否则答非所问）', () => {
  const stats = adapter.buildPetStats(
    snapshot(),
    [{ id: 'p-ask', sessionId: 'c1', toolName: 'AskUserQuestion', isElicitation: true,
      questions: [{ header: 'H', question: '用哪个方案?', options: [{ label: 'A', description: '' }], multiSelect: false }],
      toolInput: { questions: [{ question: '用哪个方案?', options: [{ label: 'A' }] }] }, suggestions: [] }],
    {}, {});
  const masked = privacy.protectStats(stats, true);
  const act = masked.actions.find((a) => a.id === 'p-ask');
  assert.ok(act && act.choice, 'ask 卡被清空');
  assert.strictEqual(act.choice.project, '私密任务');
  assert.ok(Array.isArray(act.choice.questions) && act.choice.questions.length === 1, '问题文本必须保留');
  assert.strictEqual(act.choice.questions[0].question, '用哪个方案?');
});

check('B3 隐私模式关闭时不改动 choice', () => {
  const stats = adapter.buildPetStats(snapshot(), pending(), {}, {});
  const kept = privacy.protectStats(stats, false);
  const act = kept.actions.find((a) => a.id === 'p-claude');
  assert.strictEqual(act.choice.project, 'claude-proj');
  assert.ok(String(act.choice.question).length > 0);
});

check('B4 隐私模式下 continue（模型输出）仍然整张隐藏', () => {
  const stats = adapter.buildPetStats({
    ts: Date.now(), active: null,
    sessions: [{ id: 't1', agentId: 'trae', state: 'notification', cwd: 'D:/proj/trae-proj',
      updatedAt: 3, idleMs: 0, headless: false, assistantLastOutput: '这是模型输出的正文' }],
  }, [], {}, {});
  const masked = privacy.protectStats(stats, true);
  assert.ok(masked.actions.length > 0, '测试数据没造出 continue 卡');
  for (const a of masked.actions) assert.strictEqual(a.choice, null, 'continue 卡没被隐藏');
  for (const s of masked.sessions) assert.strictEqual(s.choice, null, '会话行上的 continue 没被隐藏');
});

// ── C. 授权超时收敛 ────────────────────────────────────────────────────────
check('C1 AUTO_CLOSE_MS = 3 分钟', () => {
  const src = fs.readFileSync(path.join(APP, 'backend/permission.js'), 'utf8');
  assert.ok(/AUTO_CLOSE_MS\s*=\s*3\s*\*\s*60\s*\*\s*1000/.test(src), '未改成 3 分钟');
});

// ── D. 配置写盘失败要如实汇报 ──────────────────────────────────────────────
const config = req('backend/config.js');

check('D1 正常保存返回 ok 且落盘', () => {
  const r = config.saveChecked({ privacyMode: true });
  assert.strictEqual(r.ok, true, 'ok=' + r.ok + ' err=' + r.error);
  const disk = JSON.parse(fs.readFileSync(config.CONFIG_PATH, 'utf8'));
  assert.strictEqual(disk.privacyMode, true);
});

check('D2 配置文件损坏时不覆盖、返回 ok:false', () => {
  const before = '{"privacyMode": true, "petScale": 1.25,';
  fs.writeFileSync(config.CONFIG_PATH, before, 'utf8');
  const r = config.saveChecked({ privacyMode: false });
  assert.strictEqual(r.ok, false, '坏配置居然报成功');
  assert.strictEqual(r.error, 'read');
  assert.strictEqual(fs.readFileSync(config.CONFIG_PATH, 'utf8'), before, '原文件被覆盖了');
});

check('D3 写入失败返回 ok:false 且带 error', () => {
  fs.rmSync(path.join(HOME, '.agentpaw'), { recursive: true, force: true });
  fs.mkdirSync(path.join(HOME, '.agentpaw'), { recursive: true });
  fs.mkdirSync(config.CONFIG_PATH, { recursive: true }); // 让 rename 目标变成目录
  const r = config.saveChecked({ privacyMode: true });
  assert.strictEqual(r.ok, false, '写失败居然报成功');
  assert.ok(['read', 'write'].includes(r.error), 'error=' + r.error);
  fs.rmSync(config.CONFIG_PATH, { recursive: true, force: true });
});

check('D4 save() 仍返回配置对象（兼容旧调用）', () => {
  const c = config.save({ privacyMode: false });
  assert.ok(c && typeof c === 'object' && 'privacyMode' in c, 'save 返回值变了');
});

// ── E. sharp 不进启动链 ────────────────────────────────────────────────────
check('E1 require gif-normalizer 不加载 sharp', () => {
  const before = Object.keys(require.cache).filter((k) => k.includes('sharp'));
  req('backend/gif-normalizer.js');
  const after = Object.keys(require.cache).filter((k) => k.includes('sharp'));
  assert.strictEqual(after.length, before.length, 'sharp 仍被顶层 require: ' + after.join(','));
});

// ── F. 签到默认关闭（老用户不受影响） ──────────────────────────────────────
check('F1 全新安装默认 enabled=false', () => {
  const { createCheckin } = req('backend/checkin.js');
  const st = createCheckin({}).status();
  assert.strictEqual(st.settings.enabled, false, '默认仍是开启: ' + JSON.stringify(st.settings));
});

check('F2 已存在 state 的老用户沿用 enabled=true', () => {
  const statePath = path.join(HOME, '.agentpaw', 'checkin-state.json');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ schema: 1, settings: { enabled: true, hour: 9, minute: 30 },
    today: { date: '2026-12-02', trae: null, workbuddy: null }, attemptsToday: 0, history: [] }), 'utf8');
  const { createCheckin } = req('backend/checkin.js');
  assert.strictEqual(createCheckin({}).status().settings.enabled, true, '老用户的开关被重置了');
});

// ── G. 依赖链仍能加载 ──────────────────────────────────────────────────────
check('G1 主进程依赖链可加载（hooks / server / pet-characters / task-center）', () => {
  for (const rel of ['backend/pet-characters.js', 'backend/hooks.js', 'backend/server.js',
    'backend/task-center.js', 'backend/core.js', 'backend/hook-runtime.js']) {
    try { req(rel); } catch (err) { throw new Error(rel + ' → ' + err.message); }
  }
});

check('G2 加载整条链后 sharp 仍未被拉进内存', () => {
  const loaded = Object.keys(require.cache).filter((k) => k.includes('sharp'));
  assert.strictEqual(loaded.length, 0, 'sharp 被加载: ' + loaded.join(','));
});

// ── 输出 ───────────────────────────────────────────────────────────────────
let fail = 0;
for (const r of results) {
  if (!r.ok) fail++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  → ' + r.err}`);
}
console.log(`\n${results.length - fail}/${results.length} passed`);
process.exit(fail ? 1 : 0);
