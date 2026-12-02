'use strict';

// Persisted display preferences. Character selections and GIF edits live in
// the separate pet-assets store.
// Stored atomically under ~/.agentpaw/config.json.

const fs = require('fs');
const path = require('path');
const { STATE_DIR } = require('./paths');
const restPreferences = require('../shared/rest-preferences');
const workflowPreferences = require('../shared/workflow-preferences');

const CONFIG_DIR = STATE_DIR;
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const DEFAULT_XIABAN_TIMES = Object.freeze({
  lunch: '10:55',
  evening: '16:55',
});

// 「工作完后提示」：总开关 + 每工具开关（展示名册 4 工具）。
const DEFAULT_DONE_NOTIFY = Object.freeze({
  master: true, workbuddy: true, trae: true, traeework: true, zcode: true,
});

// 免打扰时段：enabled 时 [from, to) 内不弹系统通知（跨零点生效）。
const DEFAULT_QUIET_HOURS = Object.freeze({ enabled: false, from: '22:00', to: '09:00' });

const DEFAULTS = Object.freeze({
  petPosition: null,      // {x,y} | null
  onboardingVersion: 0,  // portable integration summary shown once
  hooksEnabled: true,
  autoUpdateEnabled: true,
  privacyMode: false,
  showCat: true,
  showStatus: true,
  showQuota: true,
  showTokens: false,
  showCost: true,
  autoHideFullscreen: true,
  quietMinutes: 30,
  notifications: workflowPreferences.DEFAULTS,
  shortcuts: Object.freeze(workflowPreferences.shortcuts()),
  restReminders: restPreferences.DEFAULTS,
  petScale: 1,        // 桌宠大小（0.5–2，Ctrl+滚轮或设置页调整）
  xiabanTimes: DEFAULT_XIABAN_TIMES,
  doneNotify: DEFAULT_DONE_NOTIFY,
  quietHours: DEFAULT_QUIET_HOURS,
});

let cache = null;

function isClockTime(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function sanitize(raw) {
  const out = {
    ...DEFAULTS,
    xiabanTimes: { ...DEFAULT_XIABAN_TIMES },
    doneNotify: { ...DEFAULT_DONE_NOTIFY },
    quietHours: { ...DEFAULT_QUIET_HOURS },
  };
  if (!raw || typeof raw !== 'object') return out;
  if (raw.petPosition && Number.isFinite(raw.petPosition.x) && Number.isFinite(raw.petPosition.y)) {
    out.petPosition = { x: Math.round(raw.petPosition.x), y: Math.round(raw.petPosition.y) };
  }
  if (Number.isInteger(raw.onboardingVersion) && raw.onboardingVersion >= 0) {
    out.onboardingVersion = raw.onboardingVersion;
  }
  if (typeof raw.hooksEnabled === 'boolean') out.hooksEnabled = raw.hooksEnabled;
  if (typeof raw.autoUpdateEnabled === 'boolean') out.autoUpdateEnabled = raw.autoUpdateEnabled;
  if (typeof raw.privacyMode === 'boolean') out.privacyMode = raw.privacyMode;
  if (typeof raw.autoHideFullscreen === 'boolean') out.autoHideFullscreen = raw.autoHideFullscreen;
  if (Number.isInteger(raw.quietMinutes) && raw.quietMinutes >= 1 && raw.quietMinutes <= 1440) out.quietMinutes = raw.quietMinutes;
  out.restReminders = restPreferences.sanitizePreferences(raw.restReminders);
  out.notifications = workflowPreferences.notifications(raw.notifications);
  out.shortcuts = workflowPreferences.shortcuts(raw.shortcuts);
  for (const key of ['showCat', 'showStatus', 'showQuota', 'showTokens', 'showCost']) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  if (Number.isFinite(raw.petScale)) out.petScale = Math.min(2, Math.max(0.5, Number(raw.petScale)));
  if (raw.xiabanTimes && isClockTime(raw.xiabanTimes.lunch) && isClockTime(raw.xiabanTimes.evening)) {
    out.xiabanTimes = {
      lunch: raw.xiabanTimes.lunch,
      evening: raw.xiabanTimes.evening,
    };
  }
  if (raw.doneNotify && typeof raw.doneNotify === 'object') {
    for (const key of Object.keys(DEFAULT_DONE_NOTIFY)) {
      if (typeof raw.doneNotify[key] === 'boolean') out.doneNotify[key] = raw.doneNotify[key];
    }
  }
  if (raw.quietHours && typeof raw.quietHours === 'object') {
    if (typeof raw.quietHours.enabled === 'boolean') out.quietHours.enabled = raw.quietHours.enabled;
    if (isClockTime(raw.quietHours.from)) out.quietHours.from = raw.quietHours.from;
    if (isClockTime(raw.quietHours.to)) out.quietHours.to = raw.quietHours.to;
  }
  return out;
}

function readDisk() {
  try {
    const value = sanitize(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
    try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
    return value;
  } catch { return { ...DEFAULTS }; }
}

// 严格读盘：文件不存在 = 全新安装（合法，返回默认值）；文件存在但读不出来或
// 解析失败 = 数据风险，必须抛错。绝不能把它当成默认值再写回去——那会把用户
// 其余设置整份覆盖掉（磁盘满、AV 锁文件、手工改坏 JSON 时都会走到这里）。
function readDiskStrict() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ...DEFAULTS };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const e = new Error(`config.json 解析失败: ${err && err.message}`);
    e.code = 'ECONFIGPARSE';
    throw e;
  }
  const value = sanitize(parsed);
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
  return value;
}

function writeAtomic(value) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = path.join(CONFIG_DIR, `.config.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
}

function load() {
  if (!cache) cache = readDisk();
  return cache;
}

// 写盘并如实汇报结果。调用方（设置页 IPC）必须看 ok，不能看返回值里的字段
// ——内存态永远带着刚提交的补丁，用它判断成功等于永远成功。
function saveChecked(partial) {
  let base;
  try {
    base = readDiskStrict();
  } catch (err) {
    return { ok: false, error: 'read', config: cache || { ...DEFAULTS }, cause: err };
  }
  // Another process can toggle integrations while the app is running. Merge
  // against disk, not the in-process cache, so a later window-position save
  // cannot silently re-enable hooks that the CLI just uninstalled.
  const next = sanitize({ ...base, ...partial });
  try {
    writeAtomic(next);
  } catch (err) {
    cache = next; // 内存里先生效，UI 不至于跳回去；但 ok=false 让设置页能提示
    return { ok: false, error: 'write', config: next, cause: err };
  }
  cache = next;
  return { ok: true, error: null, config: next };
}

function save(partial) {
  return saveChecked(partial).config;
}

function get() { return load(); }
function reload() { cache = readDisk(); return cache; }

module.exports = {
  get, reload, save, saveChecked, sanitize, CONFIG_PATH, DEFAULTS, DEFAULT_XIABAN_TIMES, isClockTime,
};
