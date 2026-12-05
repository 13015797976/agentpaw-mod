'use strict';

// 打工伙伴 AgentPaw — Electron main process.
//
// Boot order: core (session state) → metering (cost) → permissions → HTTP
// server → install Claude Code hooks (using the bound port) → start watcher.
// Wiring: core/permission activity → adapter → pet:event / pet:stats pushed to
// the renderer over the preload IPC contract.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen, dialog, shell, protocol, net, powerMonitor, globalShortcut, Notification } = require('electron');
const BRAND = require('./shared/brand');
const { IPC } = require('./shared/ipc-channels');
const Agents = require('./shared/agents');
const { PetAssetStore, isAssetId } = require('./backend/pet-assets');
const { PetCharacterStore } = require('./backend/pet-characters');
const { GifImportError } = require('./backend/gif-normalizer');
const yierIntegration = require('./backend/yier-integration');

const PET_ASSET_SCHEME = 'agentpaw-asset';
protocol.registerSchemesAsPrivileged([{
  scheme: PET_ASSET_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true },
}]);

// Give the dev app the public AgentPaw identity so it isn't shown as a generic
// "Electron" window or confused with an older legacy build.
try { app.setName(BRAND.name); } catch {}
try { app.setAppUserModelId(BRAND.appId); } catch {}

const config = require('./backend/config');
const { createCore } = require('./backend/core');
const { createMetering } = require('./backend/metering');
const { createPricingSync } = require('./backend/pricing-sync');
const { createPermissions } = require('./backend/permission');
const { createServer } = require('./backend/server');
const adapter = require('./backend/adapter');
const hooks = require('./backend/hooks');
const { focusSession } = require('./backend/focus');
const { createCodexWatch } = require('./backend/codex-watch');
const { createTraeWatch } = require('./backend/trae-watch');
const { createCodexMetering } = require('./backend/codex-metering');
const { createCodexRateLimits, unavailableState: unavailableCodexQuota } = require('./backend/codex-rate-limits');
const { createWeeklyQuotaEstimator } = require('./backend/codex-quota-estimate');
const weeklyQuotaEstimator = createWeeklyQuotaEstimator({
  statePath: require('./backend/paths').statePath('codex-quota-calibration.json'),
});
const { createQuotaForecaster } = require('./backend/codex-quota-forecast');
const quotaForecaster = createQuotaForecaster();
const codexQuotaTray = require('./backend/codex-quota-tray');
const { createWorkbuddyMetering } = require('./backend/workbuddy-metering');
const { createTraeMetering } = require('./backend/trae-metering');
const { createTraePoints } = require('./backend/trae-points');
const { createCheckin } = require('./backend/checkin');
// WorkBuddy 自己的积分账（只读它的 SQLite）。★ 与 Trae 积分是两个独立账户，绝不混算。
const { createWorkbuddyCredits, customModelIds, customOnlyView } = require('./backend/workbuddy-credits');
const { createOpenCodeMetering } = require('./backend/opencode-metering');
const { createZcodeMetering } = require('./backend/zcode-metering');
const { createDshMetering } = require('./backend/dsh-metering');
const { emptyUsage, normalizeSourceRow, mergeUsageRows, mergeDaily, mergeByModelByDay, mergeHourlyByModel } = require('./backend/usage-stats');
const { buildPanelUsage } = require('./backend/panel-stats');
const { buildIntegrationHealth } = require('./backend/integration-health');
const { withValues: withSourceValues } = require('./backend/source-registry');
const transport = require('./backend/transport');
const env = require('./backend/env');
const { migrateLegacyState } = require('./backend/paths');
const i18n = require('./shared/i18n');
const { createUpdateService } = require('./backend/updater');
const privacy = require('./backend/privacy');
const { createRestReminderController } = require('./backend/rest-reminders');
const { createPetVisibilityController } = require('./backend/pet-visibility');
const { createDesktopPresenceMonitor } = require('./backend/desktop-presence');
const workflowPreferences = require('./shared/workflow-preferences');
const { createTaskCenter, projectKey } = require('./backend/task-center');
const { createTaskNotifications } = require('./backend/task-notifications');
const { createWorkflowShortcuts, nextAttention } = require('./backend/workflow-shortcuts');

const t = i18n.t;
const petAssetStore = new PetCharacterStore();

// Windows 下由 `npm start` 的 detached 启动器（start-detached.js）
// 让 GUI 进程脱离启动它的控制台，关闭终端后桌宠仍继续运行。

const PRELOAD = path.join(__dirname, 'preload.js');
const WINDOW_ICON_PATH = path.join(__dirname, 'assets', 'agentpaw-icon.ico');
const WINDOW_ICON_PNG_PATH = path.join(__dirname, 'assets', 'agentpaw-icon.png');
const WINDOW_ICON_FILE = nativeImage.createFromPath(WINDOW_ICON_PATH);
const WINDOW_ICON = WINDOW_ICON_FILE.isEmpty()
  ? nativeImage.createFromPath(WINDOW_ICON_PNG_PATH)
  : WINDOW_ICON_FILE;
const BASE_W = 520, BASE_H = 680;

function applyWindowBranding(win) {
  if (!win || win.isDestroyed()) return;
  try { win.setIcon(WINDOW_ICON); } catch {}
  if (process.platform === 'win32' && typeof win.setAppDetails === 'function') {
    try {
      win.setAppDetails({
        appId: BRAND.appId,
        appIconPath: WINDOW_ICON_PATH,
        appIconIndex: 0,
      });
    } catch {}
  }
}

// 单宠模型（2026-08-07 起）：
//   只有一只「打工伙伴」(mergedWin, agent='all')，统一展示和统计所有 AI 工具；
//   所有后端只通过这一只伙伴展示和统计。
// petWin 仅作兼容别名（被旧引用使用）。
let mergedWin = null;
let petWin = null;
let panelWin = null; // 详情面板（唯一，汇总所有工具）
let settingsWin = null; // 设置面板（唯一）
let panelHeight = 0; // 当前自适应高度（防抖用）
let tray = null;
let core = null;
let metering = null;
let pricingSync = null;
let permissions = null;
let server = null;
let stopWatcher = null;
let codexWatch = null;  // Codex rollout 只读监听器
let traeWatch = null;   // TRAE SOLO CN 日志只读监听器
let codexMetering = null; // Codex rollout 累计 token 台账（与状态 watcher 解耦）
let codexRateLimits = null; // Codex App Server 订阅额度（独立于 rollout token 台账）
let codexQuotaState = unavailableCodexQuota('idle');
let workbuddyMetering = null; // WorkBuddy 转录 token 台账（只读，从 ~/.workbuddy/projects 扫描）
let traeMetering = null; // TRAE agent 日志 token 台账（只读，从 Trae CN logs 扫描）
let traePoints = null; // Trae 积分余额采集（只读，checkin_credits/status）
let checkin = null; // 每日自动签到（Trae + WorkBuddy 每日积分领取）
let workbuddyCredits = null; // WorkBuddy 自己的积分（读它的 workbuddy.db，只读）
let opencodeMetering = null; // opencode 用量台账（只读，tail ~/.agentpaw/opencode-usage.jsonl）
let zcodeMetering = null; // ZCode 用量台账（只读轮询 ~/.zcode/cli/db/db.sqlite 的 model_usage 表）
let dshMetering = null; // DSH 用量台账（只读扫描 ~/.dsh-beta/sessions 的 zstd 会话日志）
let updateService = null;
let restReminders = null;
let petVisibility = null;
let desktopPresence = null;
let companionTimer = null;
let petPointerTimer = null;
let desktopPaused = false;
let desktopLocked = false;
let desktopPresenceReady = false;
let companionQuitting = false;
let restRuntimeCache = '';
const restRuntimePath = require('./backend/paths').statePath('rest-reminders.json');

// 宠物窗口的交互状态（单宠，但保留 Map 结构以便安全处理渲染进程生命周期）。
const petState = new Map(); // id → { agent, win, customSize, mouseIgnoring, dragId, dragSeq, lastEndedDragId }
const petStates = () => [...petState.values()].filter((s) => s.win && !s.win.isDestroyed());
const stateOfSender = (sender) => petState.get(sender.id) || null;
const primaryPetState = () => (petWin && !petWin.isDestroyed() ? petState.get(petWin.webContents.id) : null);

let lastStats = null;   // 全量快照（面板与桌宠共用）
let statsTimer = null;
let emitDebounce = null;
let taskCenter = null;
let taskNotifications = null;
let workflowShortcuts = null;
let lastAttentionSessionId = '';
const recentOps = []; // ring for the panel "操作流"; newest first, capped
const pendingQuotaAlerts = new Map();
let quotaAlertTimer = null;

// ── window geometry ───────────────────────────────────────────────────────────
  // customSize is set by the renderer for either an intrinsic-width resting
  // capsule or an open popup, so neither state leaves an unnecessarily large
  // transparent window.
function targetSize(st) {
  const cs = st && st.customSize;
  if (cs) {
    return { w: Math.min(900, Math.max(BASE_W, cs.w)), h: Math.max(BASE_H, cs.h) };
  }
  return { w: BASE_W, h: BASE_H };
}

function validPetAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') return null;
  const numeric = ['screenX', 'screenY', 'width', 'height', 'xOffset', 'yOffset'];
  if (!numeric.every((key) => Number.isFinite(anchor[key]))) return null;
  if (!(anchor.width > 0) || !(anchor.height > 0)) return null;
  if (!['left', 'center', 'right'].includes(anchor.xAlign)) return null;
  if (!['top', 'bottom'].includes(anchor.yAlign)) return null;
  return anchor;
}

function anchoredPetOrigin(anchor, width, height) {
  let localX;
  if (anchor.xAlign === 'left') localX = anchor.xOffset;
  else if (anchor.xAlign === 'right') localX = width - anchor.xOffset - anchor.width;
  else localX = width / 2 + anchor.xOffset - anchor.width / 2;

  const localY = anchor.yAlign === 'top'
    ? anchor.yOffset
    : height - anchor.yOffset - anchor.height;
  return {
    x: Math.round(anchor.screenX - localX),
    y: Math.round(anchor.screenY - localY),
  };
}

function applyPetSize(st, requestedAnchor) {
  if (!st || !st.win || st.win.isDestroyed()) return;
  const win = st.win;
  const { w } = targetSize(st);
  let { h } = targetSize(st);
  const b = win.getBounds();
  // Cap the window to the screen's work area so a tall popup can NEVER push the
  // pet / footer buttons off-screen — the popup scrolls internally instead.
  try {
    const wa = screen.getDisplayMatching(b).workArea;
    const width = Math.min(w, wa.width);
    h = Math.min(h, wa.height);
    const anchor = validPetAnchor(requestedAnchor);
    const anchored = anchor ? anchoredPetOrigin(anchor, width, h) : null;
    const cx = b.x + b.width / 2;
    const bottom = b.y + b.height;
    let x = anchored ? anchored.x : Math.round(cx - width / 2);
    let y = anchored ? anchored.y : Math.round(bottom - h);
    x = Math.min(Math.max(x, wa.x), wa.x + wa.width - width);
    y = Math.min(Math.max(y, wa.y), wa.y + wa.height - h);
    win.setBounds({ x, y, width, height: h });
  } catch {
    const anchor = validPetAnchor(requestedAnchor);
    const anchored = anchor ? anchoredPetOrigin(anchor, w, h) : null;
    const bottom = b.y + b.height;
    win.setBounds({ x: anchored ? anchored.x : b.x, y: anchored ? anchored.y : Math.round(bottom - h), width: w, height: h });
  }
}

// 单宠：永远只有一只合并宠盯全部后端。
function createPetWindows() {
  reconcilePets();
}

function persistPos(b) {
  config.save({ petPosition: { x: b.x, y: b.y } });
}

// 历史坐标可能来自已拔掉的外接屏、改过的分辨率或缩放。直接拿来建窗，宠物会
// 落在屏幕外，用户只能手改 config.json 才找得回来。校验一次可见性：
// 窗口中心落在哪个显示器的工作区，就夹到那个工作区；一个都不落 → 返回 null，
// 由调用方回落到默认位置。
function clampPetOrigin(pos) {
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null;
  let displays = [];
  try { displays = screen.getAllDisplays(); } catch { return null; }
  if (!Array.isArray(displays) || !displays.length) return null;
  const cx = pos.x + BASE_W / 2;
  const cy = pos.y + BASE_H / 2;
  const host = displays.find((d) => {
    const wa = d && d.workArea;
    return !!wa && cx >= wa.x && cx < wa.x + wa.width && cy >= wa.y && cy < wa.y + wa.height;
  });
  if (!host) return null;
  const wa = host.workArea;
  const maxX = Math.max(wa.x, wa.x + wa.width - BASE_W);
  const maxY = Math.max(wa.y, wa.y + wa.height - BASE_H);
  return {
    x: Math.min(Math.max(Math.round(pos.x), wa.x), maxX),
    y: Math.min(Math.max(Math.round(pos.y), wa.y), maxY),
  };
}

function makePetWindow(agent) {
  agent = 'all'; // 单宠：忽略入参，恒为合并宠
  const c = config.get();
  const saved = c.petPosition;
  let origin = clampPetOrigin(saved);
  const positionWasOffscreen = !!saved && !origin;
  if (!origin) {
    try {
      const wa = screen.getPrimaryDisplay().workArea;
      origin = { x: wa.x + wa.width - BASE_W - 24, y: wa.y + wa.height - BASE_H - 24 };
    } catch { origin = { x: 0, y: 0 }; }
  }
  const x = origin.x;
  const y = origin.y;

  const win = new BrowserWindow({
    icon: WINDOW_ICON,
    width: BASE_W,
    height: BASE_H,
    x, y,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    fullscreenable: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  applyWindowBranding(win);
  win.setAlwaysOnTop(true, 'floating');
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
  // Keep the native hit-test state in sync with the renderer's initial state.
  try { win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
  hardenWindow(win, path.join(__dirname, 'renderer', 'pet.html'));
  // ?agent= 仅保留兼容参数；单宠模式始终由统一的 all 形象渲染。
  win.loadFile(path.join(__dirname, 'renderer', 'pet.html'), { query: { agent } });

  // mouseIgnoring=true：透明窗启动即穿透，renderer 命中测试后再接管（pet.js 同款默认）
  const st = {
    agent, win, customSize: null, mouseIgnoring: true,
    dragId: null, dragSeq: -1, lastEndedDragId: null,
  };
  // 'closed' 之后绝不能再碰 win.webContents（抛 "Object has been destroyed"，主进程
  // 未捕获直接崩）——id 在创建时取好。
  const wcId = win.webContents.id;
  petState.set(wcId, st);
  // 一二布布集成：全局键鼠事件只发给 pet 窗口。
  yierIntegration.setPetTarget(win.webContents);
  let moveSaveTimer = null;
  win.on('closed', () => {
    if (moveSaveTimer) { clearTimeout(moveSaveTimer); moveSaveTimer = null; }
    petState.delete(wcId);
    if (petWin === win) petWin = null;
    if (mergedWin === win) mergedWin = null;
  });

  // 拖动会连续触发 moved；config.save 是同步 readFileSync+writeFileSync+rename，
  // 每帧都写会卡住主线程。停手 500ms 再落一次即可（弹层模式只记停靠位置）。
  win.on('moved', () => {
    if (st.customSize && st.customSize.mode === 'popup') return; // only persist the resting position
    if (win.isDestroyed()) return;
    if (moveSaveTimer) clearTimeout(moveSaveTimer);
    moveSaveTimer = setTimeout(() => {
      moveSaveTimer = null;
      if (win.isDestroyed()) return;
      persistPos(win.getBounds());
    }, 500);
    if (moveSaveTimer.unref) moveSaveTimer.unref();
  });
  win.webContents.on('did-finish-load', () => {
    // 上次的位置在屏幕外（拔了外接屏 / 改了分辨率）→ 把回夹后的位置写回去，
    // 免得下次启动又要重算一遍。
    if (positionWasOffscreen && !win.isDestroyed()) persistPos(win.getBounds());
    sendWin(win, IPC.XIABAN_SCHEDULE, getXiabanSchedule());
    if (core) sendWin(win, IPC.PET_STATS, buildStats(st.agent));
    deliverQuotaAlerts(win);
    applyPetVisibility();
    publishCompanionState();
  });
  return win;
}

// 详情面板：唯一一个，汇总所有 AI 工具的用量（agent 参数保留仅为兼容旧调用）。
function openPanel(agent, originWin) {
  if (panelWin && !panelWin.isDestroyed()) {
    panelWin.show(); panelWin.focus();
    return;
  }
  panelHeight = 0;
  // 居中打开：优先取发起方（桌宠）所在的屏幕工作区，托盘/快捷方式则跟随鼠标。
  let wa = null;
  try {
    const ob = originWin && !originWin.isDestroyed() ? originWin.getBounds() : null;
    const pt = ob
      ? { x: ob.x + ob.width / 2, y: ob.y + ob.height / 2 }
      : screen.getCursorScreenPoint();
    wa = screen.getDisplayNearestPoint(pt).workArea;
  } catch {}
  if (!wa) wa = screen.getPrimaryDisplay().workArea;
  const x = Math.round(wa.x + Math.max(0, (wa.width - 580) / 2));
  const y = Math.round(wa.y + Math.max(0, (wa.height - 850) / 2));
  const win = new BrowserWindow({
    icon: WINDOW_ICON,
    x,
    y,
    width: 580,
    height: 850,
    minHeight: 500,
    frame: false,
    transparent: false,
    resizable: true,
    skipTaskbar: false,
    show: false,
    backgroundColor: '#eef4fc', // 与面板淡蓝配色一致，避免加载白闪
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  applyWindowBranding(win);
  hardenWindow(win, path.join(__dirname, 'renderer', 'panel.html'));
  panelWin = win;
  win.loadFile(path.join(__dirname, 'renderer', 'panel.html'), { query: { agent: 'all' } });
  win.webContents.on('did-finish-load', () => {
    sendWin(win, IPC.PANEL_PRICE, combinedPriceInfo());
    setTimeout(() => {
      try {
        if (!win.isDestroyed()) win.show();
      } catch {}
    }, 120);
  });
  win.on('closed', () => { if (panelWin === win) panelWin = null; panelHeight = 0; });
}

function closePanel() {
  if (panelWin && !panelWin.isDestroyed()) panelWin.close();
  panelWin = null;
  panelHeight = 0;
}

// 设置面板：沿用详情面板的无边框玻璃卡片风格，集中放置用户偏好。
function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show(); settingsWin.focus();
    return;
  }
  const win = new BrowserWindow({
    icon: WINDOW_ICON,
    width: 840,
    height: 760,
    minWidth: 720,
    minHeight: 620,
    frame: false,
    transparent: false,
    resizable: true,
    minimizable: false,
    maximizable: false,
    skipTaskbar: false,
    show: false,
    center: true,
    backgroundColor: '#eef4fc',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  applyWindowBranding(win);
  hardenWindow(win, path.join(__dirname, 'renderer', 'settings.html'));
  settingsWin = win;
  // Release bindings while editing settings so recording an existing shortcut
  // reaches the input instead of switching windows or hiding the pet.
  win.on('focus', () => { if (workflowShortcuts) workflowShortcuts.setSuspended(true); });
  const resumeShortcuts = () => {
    if (workflowShortcuts && !companionQuitting) {
      workflowShortcuts.setSuspended(false);
      sendWin(settingsWin, IPC.WORKFLOW_PREFERENCES, workflowSettings());
    }
  };
  win.on('blur', resumeShortcuts);
  win.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  win.webContents.on('did-finish-load', () => {
    setTimeout(() => {
      try {
        if (!win.isDestroyed()) win.show();
      } catch {}
    }, 80);
  });
  win.on('closed', () => { if (settingsWin === win) settingsWin = null; resumeShortcuts(); });
}

function closeSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
  settingsWin = null;
}

function watcherHealth(watcher) {
  const available = !!watcher && typeof watcher.start === 'function';
  let running = false;
  if (available) {
    try {
      running = typeof watcher.isRunning === 'function' ? watcher.isRunning() : true;
    } catch {}
  }
  return { available, running };
}

function codexDetected() {
  const configured = env.value('CODEX_DIR');
  try {
    return configured ? fs.existsSync(configured) : fs.existsSync(path.join(os.homedir(), '.codex'));
  } catch { return false; }
}

// DSH 是否装过：会话目录存在即视为已检测（只读扫描，无需装 hook）。
function dshDetected() {
  const configured = env.value('DSH_SESSIONS');
  if (configured) { try { return fs.existsSync(configured); } catch { return false; } }
  try {
    return fs.existsSync(path.join(os.homedir(), '.dsh-beta', 'sessions'))
      || fs.existsSync(path.join(os.homedir(), '.dsh', 'sessions'));
  } catch { return false; }
}

function currentIntegrationHealth() {
  const port = server && server.getPort();
  const token = server && server.getToken();
  return buildIntegrationHealth({
    hookIntegrations: hooks.integrationStatus(port, token),
    hooksEnabled: config.reload().hooksEnabled !== false,
    codexDetected: codexDetected(),
    detected: { dsh: dshDetected() },
    watchers: {
      codex: watcherHealth(codexWatch),
      trae: watcherHealth(traeWatch),
      dsh: watcherHealth(dshMetering),
    },
    snapshot: core ? core.buildSnapshot() : null,
  });
}

function repairIntegrationHealth() {
  if (env.flag('NO_HOOKS')) {
    return { ...currentIntegrationHealth(), ok: false, error: 'disabled-by-environment' };
  }
  if (!server || !server.getPort() || !server.getToken()) {
    return { ...currentIntegrationHealth(), ok: false, error: 'service-unavailable' };
  }

  const before = currentIntegrationHealth();
  const managedRepairNeeded = before.integrations.some((row) =>
    row.repairable && (row.mode === 'hook' || row.mode === 'plugin'));
  try {
    if (managedRepairNeeded) {
      hooks.install(server.getPort(), server.getToken());
      if (!stopWatcher) {
        stopWatcher = hooks.startWatcher(() => ({ port: server.getPort(), token: server.getToken() }));
      }
    }
    for (const watcher of [codexWatch, traeWatch]) {
      if (watcher && typeof watcher.start === 'function') watcher.start();
    }
  } catch {
    return { ...currentIntegrationHealth(), ok: false, error: 'repair-failed' };
  }
  const health = currentIntegrationHealth();
  return {
    ...health,
    ok: health.summary.needsRepair === 0,
    error: health.summary.needsRepair === 0 ? null : 'partial',
  };
}

function uninstallIntegrationHealth() {
  try {
    if (stopWatcher) {
      stopWatcher();
      stopWatcher = null;
    }
  } catch {}

  let results = null;
  try { results = hooks.uninstall(); } catch {}
  const health = currentIntegrationHealth();
  const ok = Array.isArray(results) && results.every((result) => result !== null);
  return { ...health, ok, error: ok ? null : 'partial', uninstallRetryable: !ok };
}

// 显示/藏起打工伙伴（单宠：只有一个开关）。
function showPet() {
  if (!mergedWin || mergedWin.isDestroyed()) reconcilePets();
  if (petVisibility) { petVisibility.show(); applyPetVisibility(); raisePetWindow(); return; }
  if (mergedWin && !mergedWin.isDestroyed()) {
    mergedWin.show();
    raisePetWindow();
    deliverQuotaAlerts(mergedWin);
  }
  refreshTrayMenu();
}
function hidePet() {
  if (petVisibility) { petVisibility.hide(); applyPetVisibility(); return; }
  if (mergedWin && !mergedWin.isDestroyed()) mergedWin.hide();
  refreshTrayMenu();
}

function companionState() {
  return {
    quietMinutes: config.get().quietMinutes,
    rest: restReminders ? restReminders.getState() : { preferences: config.get().restReminders, pending: null },
    visibility: { ...(petVisibility ? petVisibility.snapshot() : { visible: true, autoHideFullscreen: config.get().autoHideFullscreen, quietUntil: 0 }),
      ...((desktopLocked || desktopPaused) ? { visible: false } : {}) },
  };
}

function publishCompanionState() {
  const value = companionState();
  sendPet(IPC.COMPANION_STATE, value);
  sendWin(settingsWin, IPC.COMPANION_STATE, value);
}

function persistRestRuntime() {
  if (!restReminders) return;
  const json = JSON.stringify(restReminders.serialize());
  if (json === restRuntimeCache) return;
  try {
    fs.mkdirSync(path.dirname(restRuntimePath), { recursive: true });
    const tmp = restRuntimePath + '.tmp';
    fs.writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, restRuntimePath);
    restRuntimeCache = json;
  } catch {}
}

function raisePetWindow() {
  const win = firstAlivePetWin();
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  // Windows may reorder topmost windows as another app becomes foreground.
  // Reassert the pet's z-order without activating it or taking keyboard focus.
  try { win.setAlwaysOnTop(true, 'floating'); } catch {}
  try { win.moveTop(); } catch {}
}

function samplePetPointer() {
  const win = firstAlivePetWin();
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  const st = primaryPetState();
  if (!st) return;
  try {
    const point = screen.getCursorScreenPoint();
    const bounds = win.getBounds();
    const x = point.x - bounds.x;
    const y = point.y - bounds.y;
    const inside = x >= 0 && y >= 0 && x < bounds.width && y < bounds.height;
    if (inside || !st.mouseIgnoring) sendWin(win, IPC.PET_POINTER_CHECK, { x, y });
  } catch {}
}

function applyPetVisibility() {
  if (companionQuitting) return;
  const visible = (!petVisibility || petVisibility.snapshot().visible) && !desktopLocked && !desktopPaused
    && (desktopPresenceReady || config.get().autoHideFullscreen === false);
  const win = firstAlivePetWin();
  if (win && !win.isDestroyed()) {
    if (visible && !win.isVisible()) {
      win.showInactive();
      raisePetWindow();
      deliverQuotaAlerts(win);
    } else if (!visible && win.isVisible()) win.hide();
  }
  publishCompanionState();
  refreshTrayMenu();
}

function setFullscreenPreference(enabled) {
  config.save({ autoHideFullscreen: enabled === true });
  if (petVisibility) petVisibility.setAutoHideFullscreen(enabled === true);
  applyPetVisibility();
}

function hideMenuItems() {
  const visibility = companionState().visibility;
  return [
    { label: '藏起，直到我再次打开', click: hidePet },
    { type: 'separator' },
    ...[...new Set([config.get().quietMinutes, 15, 30, 60])].map((minutes) => ({
      label: `安静 ${minutes} 分钟${minutes === config.get().quietMinutes ? ' · 我的时长' : ''}`,
      click: () => { if (petVisibility) petVisibility.snooze(minutes); applyPetVisibility(); },
    })),
    { type: 'separator' },
    { label: '全屏时自动藏起', type: 'checkbox', checked: visibility.autoHideFullscreen !== false,
      click: (item) => setFullscreenPreference(item.checked) },
  ];
}

function startCompanionServices() {
  let runtime = null;
  try { runtime = JSON.parse(fs.readFileSync(restRuntimePath, 'utf8')); } catch {}
  restReminders = createRestReminderController({
    preferences: config.get().restReminders, runtime,
    onChange: () => { persistRestRuntime(); publishCompanionState(); },
  });
  petVisibility = createPetVisibilityController({
    autoHideFullscreen: config.get().autoHideFullscreen !== false,
    onChange: applyPetVisibility,
  });
  desktopPresence = createDesktopPresenceMonitor({
    onChange: (value) => {
      desktopPresenceReady = true;
      petVisibility.setFullscreen(value.fullscreen);
      applyPetVisibility();
    },
    onForegroundChange: () => raisePetWindow(),
  });
  desktopPresence.start();
  const tickRest = () => {
    let idleSeconds = 0;
    try { idleSeconds = powerMonitor.getSystemIdleTime(); } catch {}
    restReminders.tick({ idleSeconds, paused: desktopPaused || desktopLocked });
  };
  powerMonitor.on('suspend', () => { desktopPaused = true; tickRest(); applyPetVisibility(); });
  powerMonitor.on('resume', () => { desktopPaused = false; tickRest(); applyPetVisibility(); });
  powerMonitor.on('lock-screen', () => { desktopLocked = true; tickRest(); applyPetVisibility(); });
  powerMonitor.on('unlock-screen', () => { desktopLocked = false; tickRest(); applyPetVisibility(); });
  tickRest();
  let restTickAt = Date.now();
  companionTimer = setInterval(() => {
    petVisibility.tick();
    if (Date.now() - restTickAt >= 15000 || Date.now() < restTickAt) {
      restTickAt = Date.now();
      tickRest();
    }
  }, 1000);
  companionTimer.unref();
  petPointerTimer = setInterval(samplePetPointer, 125);
  petPointerTimer.unref();
}


// Block any navigation / new-window to external content (hardening).
function hardenWindow(win, allowedFile = null) {
  const allowedPath = allowedFile ? path.resolve(allowedFile) : null;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    try {
      const next = new URL(url);
      const nextPath = next.protocol === 'file:' ? path.resolve(fileURLToPath(next)) : null;
      if (next.protocol !== 'file:' || (allowedPath && nextPath !== allowedPath)) e.preventDefault();
    } catch { e.preventDefault(); }
  });
  win.webContents.on('will-redirect', (e) => e.preventDefault());
}

// ── push helpers ──────────────────────────────────────────────────────────────
function sendWin(win, channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function firstAlivePetWin() {
  return mergedWin && !mergedWin.isDestroyed() ? mergedWin : null;
}
function sendPet(channel, payload) { sendWin(firstAlivePetWin(), channel, payload); }
function sendPanel(channel, payload) { sendWin(panelWin, channel, payload); }

function publishPetAssets(catalog = petAssetStore.catalog()) {
  sendPet(IPC.PET_ASSETS, catalog);
  sendWin(settingsWin, IPC.PET_ASSETS, catalog);
  return catalog;
}

function publishUpdateState(state) {
  sendWin(settingsWin, IPC.UPDATE_STATE, state);
  return state;
}

function publishPrivacyState(enabled = config.get().privacyMode === true) {
  const state = { enabled: enabled === true };
  sendWin(settingsWin, IPC.WORKFLOW_PREFERENCES, workflowSettings());
  sendWin(settingsWin, IPC.PRIVACY_STATE, state);
  return state;
}

function promptDownloadedUpdate(state) {
  const owner = settingsWin && !settingsWin.isDestroyed()
    ? settingsWin
    : (petWin && !petWin.isDestroyed() ? petWin : null);
  const options = {
    type: 'info',
    title: t('update.readyTitle'),
    message: t('update.readyMessage', { version: state.latestVersion || '' }),
    detail: t('update.readyDetail'),
    buttons: [t('update.restartNow'), t('update.later')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const prompt = owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
  prompt.then(({ response }) => { if (response === 0 && updateService) updateService.install(); }).catch(() => {});
}

function initUpdateService() {
  updateService = createUpdateService({
    app,
    config,
    shell,
    onState: publishUpdateState,
    onDownloaded: promptDownloadedUpdate,
  });
  updateService.start(true);
}

function registerPetAssetProtocol() {
  protocol.handle(PET_ASSET_SCHEME, (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'asset') return new Response('Not found', { status: 404 });
      const match = decodeURIComponent(url.pathname).match(/^\/([^/]+)\.gif$/i);
      const file = match && isAssetId(match[1]) ? petAssetStore.assetPath(match[1]) : null;
      if (!file) return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    } catch {
      return new Response('Bad request', { status: 400 });
    }
  });
}

function meterInstances() {
  return {
    claude: metering,
    codex: codexMetering,
    workbuddy: workbuddyMetering,
    trae: traeMetering,
    opencode: opencodeMetering,
    zcode: zcodeMetering,
    dsh: dshMetering,
  };
}

function meterStats() {
  return Object.fromEntries(withSourceValues(meterInstances()).map(({ id, value }) => [
    id,
    value && typeof value.getStats === 'function' ? value.getStats() : null,
  ]));
}

// The detail panel shows a merged ledger, so its price badge must describe the
// merged sources too. Reporting Claude alone made the badge look online even
// when another provider was still using a stale or built-in table.
function combinedPriceInfo() {
  const items = withSourceValues(meterInstances()).flatMap(({ id, label, value: meter }) => {
    if (!meter || typeof meter.priceInfo !== 'function') return [];
    try { return [{ id, name: label, ...meter.priceInfo() }]; } catch { return []; }
  });
  const liveCount = items.filter((item) => item.live).length;
  const live = items.length > 0 && liveCount === items.length;
  const ts = items.reduce((max, item) => Math.max(max, Number(item.ts) || 0), 0);
  const count = items.reduce((max, item) => Math.max(max, Number(item.count) || 0), 0);
  return {
    live,
    mixed: liveCount > 0 && liveCount < items.length,
    count,
    ts,
    source: [...new Set(items.map((item) => item.source).filter(Boolean))].join(' + ') || 'builtin',
    stale: items.some((item) => item.stale),
    estimate: items.some((item) => item.estimate),
    sources: items,
    sync: pricingSync && typeof pricingSync.getStatus === 'function'
      ? pricingSync.getStatus()
      : null,
  };
}

// 单宠：所有事件都发给这唯一的一只打工伙伴。
function sendPetEvent(ev) {
  sendPet(IPC.PET_EVENT, privacy.protectEvent(ev, config.get().privacyMode === true));
}

function quotaAlertEvent(alert) {
  const remaining = codexQuotaTray.percentText(alert);
  const reset = codexQuotaTray.resetText(alert, alert.kind);
  const key = alert.kind === 'weekly' ? 'quota.alertWeekly' : 'quota.alertFiveHour';
  return {
    kind: 'quota-alert',
    text: t(key, { remaining, reset }),
    agent: 'codex',
    ts: Date.now(),
  };
}

function deliverQuotaAlerts(targetWin = null) {
  if (quotaAlertTimer) clearTimeout(quotaAlertTimer);
  quotaAlertTimer = null;
  const alerts = [...pendingQuotaAlerts.values()];
  if (!alerts.length) return;
  const events = alerts.map(quotaAlertEvent);
  const event = privacy.protectEvent({
    ...events[0],
    text: events.map((item) => item.text).join('\n'),
    quotaAlerts: events.map((item, index) => ({ id: alerts[index].alertId, text: item.text })),
  }, config.get().privacyMode === true);
  const win = targetWin || firstAlivePetWin();
  const loading = win && win.webContents && typeof win.webContents.isLoadingMainFrame === 'function'
    ? win.webContents.isLoadingMainFrame()
    : !win;
  if (win && !loading) sendWin(win, IPC.PET_EVENT, event);
}

// ── 工作完成提示（1C）：桌宠气泡之外再弹一条 Windows 系统通知 ──────────────
// 合并：5s 窗口内多个工具收工 → 一条通知列全（「TRAE、WorkBuddy 都干完了」）。
// 免打扰时段（quietHours，跨零点）内不弹；总开关 + 每工具开关见设置页。
const DONE_NOTIFY_MERGE_MS = 5000;
const doneNotifyBuffer = [];
let doneNotifyTimer = null;

function inQuietHours() {
  const q = config.get().quietHours;
  if (!q || q.enabled !== true) return false;
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const parse = (v) => {
    const [h, m] = String(v || '').split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const from = parse(q.from);
  const to = parse(q.to);
  if (from === to) return false;
  return from < to ? (mins >= from && mins < to) : (mins >= from || mins < to);
}

function notifyDone(agent, project) {
  if (!Agents.isDisplayTool(agent)) return;
  const dn = config.get().doneNotify || {};
  if (dn.master === false || dn[agent] === false) return;
  if (inQuietHours()) return;
  const priv = config.get().privacyMode === true;
  doneNotifyBuffer.push({ agent, project: priv ? '' : (project || '') });
  if (doneNotifyTimer) return;
  doneNotifyTimer = setTimeout(flushDoneNotify, DONE_NOTIFY_MERGE_MS);
  if (doneNotifyTimer.unref) doneNotifyTimer.unref();
}

function flushDoneNotify() {
  doneNotifyTimer = null;
  const items = doneNotifyBuffer.splice(0, doneNotifyBuffer.length);
  if (!items.length || !Notification.isSupported()) return;
  const names = [];
  for (const it of items) {
    const name = Agents.shortLabel(it.agent);
    if (name && names.indexOf(name) === -1) names.push(name);
  }
  const body = names.length > 1
    ? t('notify.doneMulti', { tools: names.join('、') })
    : t('notify.doneBody', { tool: names[0], project: items[0].project ? ' · ' + items[0].project : '' });
  try {
    const note = new Notification({
      title: t('notify.doneTitle'),
      body,
      icon: path.join(__dirname, 'assets', 'salary-cat.png'),
    });
    note.on('click', () => {
      const w = firstAlivePetWin();
      if (w && !w.isDestroyed()) { if (!w.isVisible()) w.show(); w.focus(); }
    });
    note.show();
  } catch {}
}

function showQuotaAlert(alert) {
  if (!alert || typeof alert.alertId !== 'string' || !alert.alertId) return;
  pendingQuotaAlerts.set(alert.alertId, alert);
  if (quotaAlertTimer) return;
  quotaAlertTimer = setTimeout(deliverQuotaAlerts, 80);
  if (quotaAlertTimer.unref) quotaAlertTimer.unref();
}

// ── 每日签到：推送 / 托盘 / 系统通知 ──────────────────────────────────────────
function publishCheckinEvent(payload) {
  if (!payload) return;
  sendWin(settingsWin, IPC.CHECKIN_EVENT, payload);
  sendWin(panelWin, IPC.CHECKIN_EVENT, payload);
  if (payload.type === 'finished') {
    try { refreshTrayMenu(); } catch {}
    notifyCheckinResult(payload);
  }
}

function notifyCheckinResult(payload) {
  if (!Notification.isSupported()) return;
  const tr = payload.trae;
  const wb = payload.workbuddy;
  const parts = [];
  if (tr) parts.push('Trae: ' + (tr.message || (tr.ok ? '成功' : '失败')));
  if (wb) parts.push('WorkBuddy: ' + (wb.message || (wb.ok ? '成功' : '失败')));
  if (!parts.length) return;
  const anyFail = (tr && !tr.ok) || (wb && !wb.ok);
  try {
    const note = new Notification({
      title: anyFail ? '每日签到 · 部分失败' : '每日签到完成',
      body: parts.join('\n'),
      icon: path.join(__dirname, 'assets', 'salary-cat.png'),
    });
    note.on('click', () => { try { openSettings(); } catch {} });
    note.show();
  } catch {}
}

function checkinTrayRows() {
  if (!checkin) return [];
  let ck = null;
  try { ck = checkin.status(); } catch { return []; }
  if (!ck || ck.unavailable) return [];
  const mark = (r) => (!r ? '待签' : (r.ok ? (r.action === 'already' ? '已签 ✓' : '已领 ✓') : '✗ 失败'));
  const time = ck.settings.enabled
    ? String(ck.settings.hour).padStart(2, '0') + ':' + String(ck.settings.minute).padStart(2, '0')
    : '已关闭';
  return [
    { type: 'separator' },
    { label: `每日签到　Trae ${mark(ck.today.trae)} · WorkBuddy ${mark(ck.today.workbuddy)}　(${time})`, enabled: false },
    { label: '立即签到', click: () => { try { checkin.runNow(); } catch {} } },
  ];
}

// 没有计量数据源的工具（未来工具）用的空台账
function emptyMeter() {
  return {
    today: emptyUsage(),
    lifetime: emptyUsage(),
    byModel: {}, hourly: new Array(24).fill(0), hourlyTok: new Array(24).fill(0), daily: {}, diagnostics: null,
    hourlyByModel: [], hourlyDetail: [],
  };
}

// 统一统计（2026-08-07 起）：不分工具，所有数据源合并成一份台账对外展示。
// agent 参数保留仅为兼容旧调用，取值不影响结果。
function buildStats(agent = 'all', snapshot = null, cachedMeter = null) {
  const snap = snapshot || core.buildSnapshot();
  // 使用缓存的 metering 数据避免重复调用 getStats()
  const sourceRows = withSourceValues(cachedMeter || meterStats()).map(({ id, value }) => [id, value]);
  const usageBySource = Object.fromEntries(sourceRows);
  const claudeMeter = usageBySource.claude;
  const codexUsage = usageBySource.codex;
  const workbuddyUsage = usageBySource.workbuddy;
  const traeUsage = usageBySource.trae;

  // 合并所有已接入的数据源；来源顺序由 source-registry 统一维护。
  // ★ WorkBuddy 分两类处理（用户 2026-10-10 要求）：
  //   · 官方模型：订阅/积分计费，不进 token/金额口径（且本地 usage 只写进约 8% 的请求），只以「积分」出现；
  //   · 自建模型（models.json 里 vendor=Custom/带 url 的）：真实 API token、自己掏钱，**必须照常计入**。
  //   做法：把 WorkBuddy 的 meter 换成「只含自建模型」的视图，其余聚合逻辑完全不动。
  const sourceMeters = sourceRows
    .map(([id, usage]) => (id === 'workbuddy'
      ? [id, customOnlyView(usage, customModelIds())]
      : [id, usage]))
    .filter(([, usage]) => usage);
  const meter = claudeMeter ? { ...claudeMeter } : emptyMeter();
  meter.today = mergeUsageRows(sourceMeters.map(([source, usage]) => [source, usage && usage.today]));
  meter.lifetime = mergeUsageRows(sourceMeters.map(([source, usage]) => [source, usage && usage.lifetime]));
  // Each metering source already keeps a retained daily ledger. Expose the
  // merged ledger so the panel can switch between today/7d/30d without
  // silently dropping Codex, WorkBuddy, TRAE or opencode history.
  meter.daily = mergeDaily(sourceMeters);
  // 小时口径与 token/金额口径一致：走过滤后的 sourceMeters（WorkBuddy 官方模型
  // 只以「积分」出现，不进 token/金额，见上面的 customOnlyView）。
  const mergeHourly = (key) => Array.from({ length: 24 }, (_, i) => sourceMeters.reduce(
    (sum, [, usage]) => sum + ((usage && usage[key] && usage[key][i]) || 0), 0,
  ));
  meter.hourly = mergeHourly('hourly');
  meter.hourlyTok = mergeHourly('hourlyTok');
  // 按模型合并：同名模型（如各工具都跑 glm-5）聚合成一行。
  // ★ 同样走过滤后的 sourceMeters：WorkBuddy 官方模型（deepseek/glm 等）的消耗
  //   已由「WorkBuddy 积分（折算）」行覆盖，token 行再出现一次就是双算，
  //   还会让「按模型合计」与趋势图/顶部总计对不上（2026-10-14 用户反馈）。
  const byModel = {};
  for (const [source, usage] of sourceMeters) {
    const src = usage && usage.byModel;
    if (!src) continue;
    for (const [model, row] of Object.entries(src)) {
      const normalized = normalizeSourceRow(source, row);
      const acc = (byModel[model] = byModel[model] || {
        tokens: 0, cost: 0, msgs: 0, messages: 0, input: 0, output: 0,
        inputTotal: 0, cachedInput: 0, cacheRead: 0, cacheWrite5m: 0,
        cacheWrite1h: 0, cacheCreate: 0, reasoningOutput: 0,
      });
      acc.tokens += normalized.tokens;
      acc.cost += normalized.cost;
      acc.msgs += normalized.msgs;
      acc.messages = acc.msgs;
      acc.input += normalized.input;
      acc.output += normalized.output;
      acc.inputTotal += normalized.inputTotal;
      // cacheRead is the single normalized cache-read field. Do not add
      // opencode's cachedInput and its mapped cacheRead twice.
      acc.cacheRead += normalized.cacheRead;
      acc.cacheWrite5m += normalized.cacheWrite5m;
      acc.cacheWrite1h += normalized.cacheWrite1h;
      acc.cacheCreate += normalized.cacheCreate;
      acc.reasoningOutput += normalized.reasoningOutput;
    }
  }
  meter.byModel = byModel;
  // 按天×模型的合并台账：面板「按模型」要跟随今日/7天/30天区间，
  // 只靠各源 today 的 byModel 会让上周用过的模型（如 mimo）过夜即消失。
  meter.byModelByDay = mergeByModelByDay(sourceMeters);
  // 今日小时×模型的合并台账（byModel）+ 按小时合计行（detail，口径同 mergeDaily）：
  // 面板点选今日某小时后，「按模型」「Token 明细」切换到该小时的用量。
  const hourlyModel = mergeHourlyByModel(sourceMeters);
  meter.hourlyByModel = hourlyModel.byModel;
  meter.hourlyDetail = hourlyModel.detail;
  // 逐工具逐日的已归一用量行，供面板「按工具的缓存命中率」分列显示（保留约 40 天）。
  // 必须逐源归一：Codex/WorkBuddy/TRAE 报的 input 已含缓存子集，Claude 的不含
  // （usage-stats.normalizeSourceRow 的 isSeparateCache 就是区分这件事）。
  const sourceCut = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  const sourceCutoff = `${sourceCut.getFullYear()}-${String(sourceCut.getMonth() + 1).padStart(2, '0')}-${String(sourceCut.getDate()).padStart(2, '0')}`;
  const sourceDaily = {};
  for (const [id, m] of sourceMeters) {
    const days = (m && m.daily) || {};
    const kept = {};
    for (const [day, row] of Object.entries(days)) {
      if (day >= sourceCutoff) kept[day] = normalizeSourceRow(id, row);
    }
    sourceDaily[id] = kept;
  }
  meter.sourceDaily = sourceDaily;
  // WorkBuddy 自己的积分账（与 Trae 积分无关，分开算）
  meter.workbuddyCredits = workbuddyCredits ? workbuddyCredits.getStats() : null;

  const pending = permissions.getPending();
  const ops = recentOps.slice(0, 30);
  const stats = adapter.buildPetStats(snap, pending, meter, {
    lastOps: ops,
    codexUsage: codexUsage ? { ...codexUsage, byModelByDay: undefined } : null,
    usageProvider: 'all',
  });
  stats.chipDisplay = getChipDisplay();
  for (const row of stats.sessions) row.projectKey = projectKey(core.getSession(row.sessionId) || { id: row.sessionId });
  stats.usageWarnings = traeUsage && traeUsage.diagnostics
    && traeUsage.diagnostics.unavailable === 'compressed_logs'
    ? ['TRAE Solo 用量暂不可获取；统计仅包含已采集的数据，缺失用量不代表零消耗。'] : [];
  const quotaWindows = codexQuotaState.windows || {};
  const quotaAccount = codexQuotaState.account && typeof codexQuotaState.account === 'object'
    ? {
      type: codexQuotaState.account.type || null,
      planType: codexQuotaState.account.planType || null,
    }
    : null;
  const quotaHistory = codexMetering ? codexMetering.getQuotaHistory() : [];
  stats.codexQuota = {
    windows: quotaWindows,
    status: codexQuotaState.status,
    statusText: quotaStatusLabel(codexQuotaState),
    updatedAt: codexQuotaState.updatedAt,
    account: quotaAccount,
    estimate: weeklyQuotaEstimator.observe({ quotaHistory }, codexQuotaState),
    forecast: quotaForecaster.observe(codexQuotaState, quotaHistory),
  };
  stats.traePoints = traePoints ? traePoints.displayRows() : null;
  const decorated = taskCenter ? taskCenter.sync(stats, config.get().notifications) : stats;
  return privacy.protectStats(decorated, config.get().privacyMode === true);
}


function recordOp(ev) {
  if (ev.kind === 'operation') {
    recentOps.unshift({ tool: ev.tool, icon: ev.icon, detail: ev.detail, file: ev.file || '', project: ev.project || '', agent: ev.agent || 'claude', ts: ev.ts });
  } else if (ev.kind === 'say') {
    recentOps.unshift({ tool: 'say', icon: '💬', detail: ev.text, file: '', project: ev.project || '', agent: ev.agent || 'claude', ts: ev.ts });
  } else return;
  if (recentOps.length > 50) recentOps.length = 50;
}

// 桌宠通道瘦身:黑名单剥离面板专用重字段(pet.js 与 pet-insights 对它们零引用,
// 渲染层审查已验证)。sourceDaily(40天×7源)/daily(95天)/byModelByDay/hourlyByModel/
// hourlyDetail/lifetime/hourlyTok/hourly/byModel 只随 PANEL_STATS 走,每次推送少 clone 几百 KB。
function petPayload(s) {
  if (!s) return s;
  const { sourceDaily, daily, byModelByDay, hourlyByModel, hourlyDetail, lifetime, hourlyTok, hourly, byModel, usage, ...rest } = s;
  return rest;
}

// 桌宠窗口都隐藏且面板关闭时没人消费 stats：整条构建管线（快照 + 全量台账
// 归一化 + 克隆）直接跳过，只标脏，等窗口重新出现 / GET_STATS 时再重建。
let statsDirty = false;
const statsConsumersActive = () => petStates().some((st) => st.win && st.win.isVisible())
  || !!(panelWin && !panelWin.isDestroyed() && panelWin.isVisible());

function refreshStatsCache() {
  const snapshot = core.buildSnapshot();
  // 一次性获取 metering 数据，避免多次调用 getStats()
  const cachedMeter = meterStats();
  lastStats = buildStats('all', snapshot, cachedMeter);
  if (taskNotifications) taskNotifications.reconcile(lastStats.sessions);
}

function emitStats() {
  if (!core) return;
  if (!statsConsumersActive()) { statsDirty = true; return; }
  statsDirty = false;
  refreshStatsCache();
  const petStats = petPayload(lastStats);
  for (const st of petStates()) sendWin(st.win, IPC.PET_STATS, petStats);
  // Historical model matrices belong to the details window. Keep them off
  // the pet's frequent stats channel and skip their projection when closed.
  if (panelWin && !panelWin.isDestroyed()) sendPanel(IPC.PANEL_STATS, panelStats(lastStats));
}

function meterHourly() {
  // 供将来面板接上游 1.9.12 usage 页签时使用;当前面板(1.9.9 自研版)无消费者,
  // panelStats 已停算,免得每次推送白做 95 天×7 源归一化(渲染层审查 H1)。
  return Object.fromEntries(withSourceValues(meterInstances()).map(({ id, value }) => [
    id,
    value && typeof value.getHourlyHistory === 'function' ? value.getHourlyHistory() : null,
  ]));
}

function panelStats(stats) {
  // 上游 1.9.12 的 usage 投影在本 fork 无消费者(面板保持 1.9.9 自研版),构建一次要
  // 归一化 95 天×7 源并 clone 大对象,面板打开期每 4s/150ms 白跑一轮。面板将来接
  // usage 页签时改回:
  //   return { ...stats, usage: buildPanelUsage(Object.entries(meters), Date.now(), meterHourly()) };
  // 注意：别把 meterStats() 放回默认参数——GET_STATS 每次省参调用都会白跑一遍全量计量。
  return { ...stats, usage: null };
}

function scheduleEmit() {
  if (emitDebounce) return;
  emitDebounce = setTimeout(() => { emitDebounce = null; emitStats(); }, 300);
}

function routeTaskEvent(event) {
  const session = core && core.getSession(event.sessionId);
  taskNotifications.push({ ...event, projectKey: projectKey(session || { id: event.sessionId }) });
}

function workflowSettings() {
  const value = config.get();
  return { notifications: { ...value.notifications, mutedProjects: value.notifications.mutedProjects.map(row => ({
    ...row, label: value.privacyMode ? t('privacy.project') : row.label,
  })) }, shortcuts: value.shortcuts, shortcutErrors: workflowShortcuts ? workflowShortcuts.errors() : {}, privacyMode: value.privacyMode };
}

function publishWorkflowSettings() {
  sendWin(settingsWin, IPC.WORKFLOW_PREFERENCES, workflowSettings());
  emitStats();
}

function showWorkflowSurface(surface) {
  showPet();
  sendPet(IPC.WORKFLOW_COMMAND, surface);
}

function startWorkflowShortcuts() {
  let navigating = false;
  workflowShortcuts = createWorkflowShortcuts(globalShortcut, {
    peek: () => showWorkflowSurface('peek'),
    next: async () => {
      if (navigating) return;
      const item = nextAttention((lastStats || {}).sessions, lastAttentionSessionId);
      if (!item) { showWorkflowSurface('actions'); return; }
      navigating = true;
      try {
        lastAttentionSessionId = item.sessionId;
        const ok = await focusSession(core.getSession(item.sessionId), { openExternal: url => shell.openExternal(url) });
        if (!ok) showWorkflowSurface('actions');
      } finally { navigating = false; }
    },
    toggle: () => {
      const win = firstAlivePetWin();
      if (win && win.isVisible()) { petVisibility.hide(); applyPetVisibility(); refreshTrayMenu(); }
      else showPet();
    },
  });
  workflowShortcuts.configure(config.get().shortcuts, false);
  if (settingsWin && settingsWin.isFocused()) workflowShortcuts.setSuspended(true);
}

function registerWorkflowIpc() {
  const fromSettings = e => !!(settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents);
  const fromPet = e => !!stateOfSender(e.sender);
  ipcMain.handle(IPC.GET_WORKFLOW_PREFERENCES, e => fromSettings(e) ? workflowSettings() : null);
  ipcMain.handle(IPC.SET_WORKFLOW_PREFERENCES, (e, value) => {
    if (!fromSettings(e) || !value || typeof value !== 'object') return { ok: false };
    if (value.shortcuts) {
      const result = workflowShortcuts.configure(value.shortcuts);
      if (!result.ok) return result;
    }
    const previous = config.get().notifications;
    const notifications = workflowPreferences.notifications({ ...previous, ...value.notifications,
      // Labels originate in observed sessions, including while privacy mode is on.
      mutedProjects: value.unmuteProject ? previous.mutedProjects.filter(row => row.key !== value.unmuteProject) : previous.mutedProjects,
    });
    const saved = config.saveChecked({ notifications, ...(value.shortcuts ? { shortcuts: workflowPreferences.shortcuts(value.shortcuts) } : {}) });
    publishWorkflowSettings();
    if (!saved.ok) return { ok: false, error: saved.error, ...workflowSettings() };
    return { ok: true, ...workflowSettings() };
  });
  ipcMain.handle(IPC.UPDATE_SESSION_PREFERENCES, (e, id, value) => {
    if (!fromPet(e) || !taskCenter || !value || typeof value !== 'object') return { ok: false };
    const source = taskCenter.lookup(id);
    if (source && value.muted === true && config.get().notifications.mutedProjects.length >= 100
      && !config.get().notifications.mutedProjects.some(row => row.key === source.projectKey)) {
      return { ok: false, message: '最多静音 100 个项目，请先在设置中移除不再使用的项目' };
    }
    const result = taskCenter.update(id, config.get().privacyMode && source ? { ...value, alias: source.alias || '' } : value);
    if (!result.ok) return result;
    if (typeof value.muted === 'boolean' && source) {
      const preferences = config.get().notifications;
      const mutedProjects = preferences.mutedProjects.filter(row => row.key !== source.projectKey);
      if (value.muted) mutedProjects.push({ key: source.projectKey, label: source.project });
      config.save({ notifications: workflowPreferences.notifications({ ...preferences, mutedProjects }) });
    }
    publishWorkflowSettings();
    return { ok: true };
  });
  ipcMain.handle(IPC.MARK_RECENT_READ, (e, ids) => {
    if (!fromPet(e) || !taskCenter) return { ok: false };
    const ok = taskCenter.markRead(ids);
    emitStats();
    return { ok };
  });
  ipcMain.handle(IPC.CLEAR_RECENT, e => {
    if (!fromPet(e) || !taskCenter) return { ok: false };
    const ok = taskCenter.clear();
    emitStats();
    return { ok };
  });
  ipcMain.handle(IPC.FOCUS_RECENT, async (e, id) => {
    if (!fromPet(e) || !taskCenter) return false;
    const entry = taskCenter.recentEntry(id);
    if (!entry) return false;
    const session = core.getSession(entry.sessionId) || (entry.agent === 'codex' ? { id: entry.sessionId, agentId: 'codex' } : null);
    const ok = await focusSession(session, { openExternal: url => shell.openExternal(url) });
    if (ok) { taskCenter.markRead([id]); emitStats(); }
    return ok;
  });
}

function bootBackend() {
  taskCenter = createTaskCenter({ file: require('./backend/paths').statePath('task-center.json') });
  taskNotifications = createTaskNotifications({
    getPreferences: () => config.get().notifications,
    deliver: (ev) => sendPetEvent({ ...ev, project: taskCenter.lookup(ev.sessionId)?.alias || ev.project }),
    record: (ev) => { const added = taskCenter.record(ev); if (added) scheduleEmit(); return added; },
  });
  const codexDir = env.value('CODEX_DIR') || undefined;
  core = createCore({
    onActivity: (act) => {
      for (const ev of adapter.activityToEvents(act)) { recordOp(ev); routeTaskEvent(ev); }
    },

    onDirty: scheduleEmit,
  });
  core.startStaleCleanup();
  if (!env.flag('NO_CODEX')) {
    codexMetering = createCodexMetering({
      sessionsDir: codexDir,
    });
    codexMetering.start(10000);
    codexWatch = createCodexWatch({
      core,
      // 开发/E2E 可用 AGENTPAW_CODEX_DIR 指到假目录，不碰真实 ~/.codex
      sessionsDir: codexDir,
    });
    codexWatch.start();

    if (!env.flag('NO_NET')) {
      // One official, long-lived App Server owns Codex authentication and emits
      // rate-limit updates. No auth.json or ChatGPT web endpoint is read here.
      codexRateLimits = createCodexRateLimits({
        version: require('./package.json').version,
        onUpdate: (next) => {
          codexQuotaState = next;
          refreshTrayMenu();
          // Pair a fresh local ledger with the quota observation. Suppress
          // older async completions if a newer account/quota update arrives.
          codexMetering.scan().then(() => {
            if (codexQuotaState !== next) return;
            emitStats();
          }).catch(() => {
            if (codexQuotaState !== next) return;
            emitStats();
          });
        },
        onAlert: showQuotaAlert,
      });
      codexRateLimits.start();
    }
  }

  metering = createMetering();
  metering.start(30000); // 会话即时性由 hooks 负责,计量扫描回到上游默认 30s

  // WorkBuddy token ledger: scans ~/.workbuddy/projects transcripts read-only.
  // Same gating as Codex (AGENTPAW_NO_CODEX disables that; no equivalent flag yet
  // for WorkBuddy, but it's cheap and isolated).
  workbuddyMetering = createWorkbuddyMetering({
    projectsDir: env.value('WORKBUDDY_DIR') || undefined,
  });
  workbuddyMetering.start(30000); // 增量游标扫描,30s 足够新鲜

  // TRAE token ledger: scans Trae CN ai-agent stdout logs read-only
  // (token usage: TokenUsageEvent lines). Pricing uses the models.dev cache.
  traeMetering = createTraeMetering({
    logsRoot: env.value('TRAE_DIR') || undefined,
  });
  traeMetering.start(30000); // 会话即时性由 trae-watch(2s) 负责

  // WorkBuddy 自己的积分账：读 ~/.workbuddy/workbuddy.db 的 session_usage，
  // 按 traceId 关联会话文件里的时间 → 逐日/逐会话的真实积分消耗。
  // 与 Trae 积分（trae-points.js）是两个独立账户，分开显示、不做任何换算。
  workbuddyCredits = createWorkbuddyCredits({});
  workbuddyCredits.start(60000);

  // Trae 积分余额采集（只读，需访问 api.trae.cn；失败则保持上次数据并显示 --）
  if (!env.flag('NO_NET')) {
    traePoints = createTraePoints({
      onUpdate: () => {
        try { refreshTrayMenu(); } catch {}
      },
    });
    traePoints.start(60000); // 余额展示不需要 10s 一轮外网请求(原来每账号每天 ~8600 次)
  }

  // 每日签到（Trae + WorkBuddy）：核心领取逻辑移植自独立 TraeCheckin 工具，
  // 领取「每日积分」到账，与 trae-points（余额监控）/ workbuddy-credits（消耗账）互补。
  if (!env.flag('NO_NET')) {
    checkin = createCheckin({ onUpdate: publishCheckinEvent });
    checkin.start();
  }

  // opencode 用量台账：tail ~/.agentpaw/opencode-usage.jsonl（插件写入），
  // 只读，与状态推送（插件直接 POST /state）解耦。AGENTPAW_NO_OPENCODE=1 跳过。
  if (!env.flag('NO_OPENCODE')) {
    opencodeMetering = createOpenCodeMetering({
      usageFile: env.value('OPENCODE_USAGE') || undefined,
    });
    opencodeMetering.start(30000); // 状态事件由插件直接 POST /state,即时性不靠扫描
  }

  // ZCode 用量台账：只读轮询 ~/.zcode/cli/db/db.sqlite 的 model_usage 表，
  // 无需向 ZCode 安装任何东西（状态事件由 zcode hook 推送，hooks.js 负责）。
  // 同一趟扫描顺带产出「会话活性心跳」：该会话有新的模型产出、或在飞工具
  // 仍在执行时触摸 core（touchSession）——ZCode 没有持久 transcript，长任务
  // 在事件间隙靠它免于 5 分钟无事件就被误判卡死、猫进入「休息中」。
  // AGENTPAW_NO_ZCODE=1 跳过；AGENTPAW_ZCODE_DB 可指向其他数据库路径。
  if (!env.flag('NO_ZCODE')) {
    zcodeMetering = createZcodeMetering({
      dbPath: env.value('ZCODE_DB') || undefined,
      onSessionActivity: (activity) => {
        if (!core) return;
        for (const sid of Object.keys(activity)) {
          const a = activity[sid];
          try { core.touchSession(sid, a && a.at, a && a.title); } catch {}
        }
      },
    });
    // 启动回填：把近期活跃的 ZCode 会话（含标题）摆进会话列表，不等下次
    // hook 才出现——口径同 core 的 backfillFromTranscripts（30 分钟窗口）。
    try {
      for (const row of zcodeMetering.readSessions({ cutoffMs: 30 * 60 * 1000, limit: 15 })) {
        if (!core.getSession(row.id)) {
          core.seedSession({
            id: row.id, agentId: 'zcode', state: 'idle', recentEvents: [],
            createdAt: row.updatedAt, updatedAt: row.updatedAt,
            cwd: row.cwd, sessionTitle: row.title || null,
            sourcePid: null, headless: false,
          });
        }
      }
    } catch {}
    zcodeMetering.start(10000);
  }

  // DSH（DeepSeek Harness）用量台账：只读扫描 ~/.dsh-beta/sessions 下的 zstd
  // 会话日志（assistant/message.data.usage）。DSH 没有装 hook，扫描器顺带：
  //   · 把最近 30 分钟有活动的会话播种进 core，并按日志推断 working/needsinput/idle；
  //   · 新回合（user/message）→ user-turn 气泡；completed 的 turn/end → turn-done + 系统通知，
  //     走与 hooks/Trae watcher 同一条链路。
  // AGENTPAW_NO_DSH=1 跳过；AGENTPAW_DSH_SESSIONS 可指向其他 sessions 目录。
  if (!env.flag('NO_DSH')) {
    const seedDshSession = (row) => {
      if (!core || !row || !row.id) return;
      const state = row.runtimeState || 'idle';
      const existing = core.getSession(row.id);
      if (existing) {
        core.setSessionRuntimeState(row.id, state, {
          model: row.model || null,
          sessionTitle: row.title || '',
          at: row.updatedAt,
        });
        return;
      }
      core.seedSession({
        id: row.id, agentId: 'dsh', state, recentEvents: [],
        createdAt: row.createdAt || row.updatedAt, updatedAt: row.updatedAt,
        cwd: row.cwd, model: row.model || null, sessionTitle: row.title || null,
        sourcePid: null, headless: false,
      });
    };
    dshMetering = createDshMetering({
      sessionsDir: env.value('DSH_SESSIONS') || undefined,
      onSessionActivity: (rows) => {
        for (const row of rows || []) {
          try { seedDshSession(row); } catch {}
        }
      },
      onTurnEvent: (events) => {
        for (const ev of events || []) {
          const project = ev.project || '';
          try {
            if (ev.kind === 'start') {
              sendPetEvent({ kind: 'user-turn', project, agent: 'dsh', ts: Date.now() });
            } else if (ev.kind === 'done') {
              sendPetEvent({ kind: 'turn-done', project, agent: 'dsh', ts: Date.now() });
              notifyDone('dsh', project);
            }
          } catch {}
        }
      },
    });
    dshMetering.start(15000);
  }

  // TRAE 状态监听：TRAE SOLO CN 的内置 agent 不支持 Claude hooks，唯一可靠
  // 的活动信号源是 ai-agent stdout 日志。读日志增量 tail 把工具生命周期
  // (hook=PreToolUse/PostToolUse) 翻译成 core 状态流。
  if (!env.flag('NO_TRAE')) {
    traeWatch = createTraeWatch({
      core,
      // 日志路径没有 Stop 事件；trae-watch 判定「日志停 + DB 静」后回调这里，
      // 补发一个 turn-done 走与 hooks 同一条庆祝/通知链路。
      onComplete: (info) => {
        const agent = info && info.agent;
        const project = (info && info.project) || '';
        if (!Agents.isDisplayTool(agent)) return;
        sendPetEvent({ kind: 'turn-done', project, ops: 0, agent, ts: Date.now() });
        notifyDone(agent, project);
      },
    });
    traeWatch.start();
  }

  // Pricing sync: fetches models.dev's open pricing JSON once on boot + every 24h.
  // metering.loadPricing() now reads ~/.agentpaw/pricing-cache.json beneath the
  // user override. Public-data only — no credentials, no API calls.
  // On a fresh sync: reload the in-memory price table (so new prices apply this
  // run, not next restart) and push the updated source line to the panel.
  // AGENTPAW_NO_NET=1 keeps AgentPaw fully offline: pricing uses the built-in
  // table and the Codex quota rows remain unavailable (`--`).
  if (!env.flag('NO_NET')) {
    pricingSync = createPricingSync({
      onStatus: () => {
        sendPanel(IPC.PANEL_PRICE, combinedPriceInfo());
      },
      onUpdate: async () => {
        const rebuilds = [];
        if (metering) {
          try {
            const result = metering.reloadPricing();
            if (result && typeof result.then === 'function') rebuilds.push(result);
          } catch {}
        }
        for (const { id, value: meter } of withSourceValues(meterInstances())) {
          if (id === 'claude') continue;
          if (!meter) continue;
          try {
            const result = id === 'workbuddy' && typeof meter.reloadPricing === 'function'
              ? meter.reloadPricing()
              : typeof meter.rebuild === 'function' ? meter.rebuild() : null;
            if (result && typeof result.then === 'function') rebuilds.push(result);
          } catch {}
        }
        await Promise.allSettled(rebuilds);
        sendPanel(IPC.PANEL_PRICE, combinedPriceInfo());
        scheduleEmit();
      },
    });
    pricingSync.start();
  }

  permissions = createPermissions({
    onAdded: (entry) => {
      const session = core.getSession(entry.sessionId);
      const lite = session ? {
        id: session.id,
        cwd: session.cwd,
        sessionTitle: session.sessionTitle,
        agentId: session.agentId,
      } : null;
      let choice, kind, reason;
      if (entry.isElicitation) {
        choice = adapter.buildElicitationChoice(
          { id: entry.id, sessionId: entry.sessionId, questions: entry.questions }, lite);
        kind = 'needsinput'; reason = 'reply';
      } else if (entry.toolName === 'ExitPlanMode') {
        choice = adapter.buildPlanChoice(
          { id: entry.id, sessionId: entry.sessionId, toolInput: entry.toolInput }, lite);
        kind = 'needsinput'; reason = 'plan';
      } else {
        choice = adapter.buildPermChoice(
          {
            id: entry.id,
            sessionId: entry.sessionId,
            toolName: entry.toolName,
            toolInput: entry.toolInput,
            suggestions: entry.suggestions,
          },
          lite,
        );
        kind = 'waiting'; reason = 'perm';
      }
      // Respect manual hiding, fullscreen and quiet time. The request remains
      // available in the owning Agent and is reconciled when the companion returns.
      routeTaskEvent({ kind, project: choice.project, reason, sessionId: entry.sessionId, choice, agent: 'claude', ts: Date.now() });
      scheduleEmit();
    },
    onChange: scheduleEmit,
  });

  server = createServer({ core, permissions });
  server.start();

  // Install hooks once the server has a port (defer so listen wins the race).
  // AGENTPAW_NO_HOOKS=1 skips touching ~/.claude/settings.json +
  // ~/.trae-cn/hooks.json + ~/.workbuddy/settings.json +
  // ~/.config/opencode/plugins/opencode-plugin.js +
  // ~/.zcode/cli/config.json (dev/verify mode).
  //
  // listen() 是异步的：慢机器、杀毒软件延迟、端口被占后换端口，都可能让
  // 400ms 时 getPort() 还是 0。以前只试一次、失败连日志都没有，结果是整轮
  // 没有任何 hook 接入，用户只看到「桌宠没反应」。改成轮询等端口就绪。
  const HOOK_PORT_WAIT_MS = 10000;
  const HOOK_PORT_POLL_MS = 250;
  const hookWaitStart = Date.now();
  const installHooksWhenReady = () => {
    try {
      if (env.flag('NO_HOOKS') || config.get().hooksEnabled === false) {
        return;
      }
      const port = server.getPort();
      if (!port) {
        if (Date.now() - hookWaitStart < HOOK_PORT_WAIT_MS) {
          const retry = setTimeout(installHooksWhenReady, HOOK_PORT_POLL_MS);
          if (retry.unref) retry.unref();
        } else {
          console.error('[hooks] 端口在 ' + (HOOK_PORT_WAIT_MS / 1000) + 's 内未就绪，本轮跳过接入安装');
        }
        return;
      }
      hooks.install(port, server.getToken());
      stopWatcher = hooks.startWatcher(() => ({ port: server.getPort(), token: server.getToken() }));
      if (config.get().onboardingVersion < 1) {
        config.save({ onboardingVersion: 1 });
        showIntegrationStatus();
      }
    } catch (err) {
      // 部分更新/杀毒隔离可能让 staged hook 文件缺失（hookRuntime 会 throw）；
      // 这里不捕获就是启动后 400ms 的主进程未捕获异常。
      console.error('[hooks] install failed:', err && (err.stack || err));
    }
  };
  setTimeout(installHooksWhenReady, 400);

  // Periodic refresh so idle→sleeping transitions + cost updates reach the UI.
  statsTimer = setInterval(emitStats, 4000);
  if (statsTimer.unref) statsTimer.unref();
}

// minimal entry shape for adapter.projectName()
function registerIpc() {
  const senderPetWin = (e) => {
    const st = stateOfSender(e.sender);
    if (st && st.win && !st.win.isDestroyed()) return st.win;
    return petWin && !petWin.isDestroyed() ? petWin : null;
  };

  ipcMain.handle(IPC.GET_STATS, (event) => {
    // 上一轮 emitStats 因无消费者被跳过时，这里负责补一次重建
    if (statsDirty || !lastStats) { statsDirty = false; try { refreshStatsCache(); } catch {} }
    const stats = lastStats || buildStats();
    if (panelWin && event.sender === panelWin.webContents) return panelStats(stats);
    // 桌宠只消费会话/动作/当日口径，历史台账（95 天日报、分源日报、按模型矩阵）
    // 全是详情面板的东西。以前这里直接回完整 stats，每次重载要跨 IPC 传几百 KB
    // 到几 MB；emitStats 已经走 petPayload，这条补建路径也得瘦身。
    return petPayload(stats);
  });
  const companionSender = (e) => !!stateOfSender(e.sender)
    || !!(settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents);
  ipcMain.handle(IPC.GET_COMPANION_STATE, (e) => companionSender(e) ? companionState() : null);
  ipcMain.handle(IPC.SET_COMPANION_PREFS, (e, value) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents || !value || typeof value !== 'object') return { ok: false };
    let writeOk = true;
    let writeError = null;
    if (value.restReminders && typeof value.restReminders === 'object') {
      const saved = config.saveChecked({ restReminders: { ...config.get().restReminders, ...value.restReminders } });
      if (!saved.ok) { writeOk = false; writeError = saved.error; }
      if (restReminders) restReminders.setPreferences(saved.config.restReminders);
    }
    if (typeof value.autoHideFullscreen === 'boolean') setFullscreenPreference(value.autoHideFullscreen);
    if (Number.isInteger(value.quietMinutes) && value.quietMinutes >= 1 && value.quietMinutes <= 1440) {
      const saved = config.saveChecked({ quietMinutes: value.quietMinutes });
      if (!saved.ok) { writeOk = false; writeError = saved.error; }
      refreshTrayMenu();
    }
    publishCompanionState();
    return writeOk ? { ok: true, ...companionState() } : { ok: false, error: writeError, ...companionState() };
  });
  ipcMain.handle(IPC.REST_ACTION, (e, value) => {
    if (!companionSender(e) || !restReminders || !value || typeof value !== 'object'
      || typeof value.id !== 'string' || !['done', 'snooze', 'skip-today'].includes(value.action)) return { ok: false };
    const result = restReminders.act(value);
    persistRestRuntime();
    publishCompanionState();
    return { ok: result === true || !!(result && result.ok), ...companionState() };
  });
  ipcMain.on(IPC.OPEN_HIDE_MENU, (e) => {
    if (!companionSender(e)) return;
    const win = settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents ? settingsWin : senderPetWin(e);
    Menu.buildFromTemplate(hideMenuItems()).popup({ window: win });
  });
  ipcMain.handle(IPC.GET_WIN_POS, (e) => {
    const win = senderPetWin(e);
    if (!win) return [0, 0];
    const b = win.getBounds();
    return [b.x, b.y];
  });
  ipcMain.handle(IPC.GET_WINDOW_METRICS, (e) => {
    const win = senderPetWin(e);
    if (!win) return null;
    const windowBounds = win.getBounds();
    let workArea = null;
    try { workArea = screen.getDisplayMatching(windowBounds).workArea; } catch {}
    return { window: windowBounds, workArea };
  });

  ipcMain.on(IPC.SET_WIN_POS, (e, x, y, dragOffset) => {
    const st = stateOfSender(e.sender);
    const win = st && st.win && !st.win.isDestroyed() ? st.win : null;
    if (win && Number.isFinite(x) && Number.isFinite(y)) {
      const b = win.getBounds();
      let targetX = x;
      let targetY = y;
      const hasDragOffset = !!dragOffset && typeof dragOffset === 'object';
      const offsetX = hasDragOffset ? Number(dragOffset.x) : NaN;
      const offsetY = hasDragOffset ? Number(dragOffset.y) : NaN;
      const dragId = hasDragOffset && typeof dragOffset.id === 'string' ? dragOffset.id : '';
      const dragSeq = hasDragOffset ? Number(dragOffset.seq) : NaN;
      const validDragOffset = hasDragOffset && Number.isFinite(offsetX) && Number.isFinite(offsetY)
        && offsetX >= 0 && offsetX <= b.width && offsetY >= 0 && offsetY <= b.height;
      if (validDragOffset) {
        // A released gesture is terminal. This also makes a queued animation
        // frame harmless if it reaches main after pointerup/pointercancel.
        if (dragId && st.lastEndedDragId === dragId) return;
        if (dragId) {
          if (st.dragId !== dragId) {
            st.dragId = dragId;
            st.dragSeq = -1;
          }
          if (Number.isFinite(dragSeq) && dragSeq <= st.dragSeq) return;
          if (Number.isFinite(dragSeq)) st.dragSeq = dragSeq;
        }
        // Moving this transparent BrowserWindow can itself enqueue pointer
        // events with stale relative coordinates. Resolve every drag frame from
        // the OS cursor so a stationary hand can never feed movement back in.
        const cursor = screen.getCursorScreenPoint();
        targetX = cursor.x - offsetX;
        targetY = cursor.y - offsetY;
      }
      const nextX = Math.round(targetX);
      const nextY = Math.round(targetY);
      // setBounds can cause another pointermove even when Chromium reports the
      // same physical cursor. Do not create a self-sustaining move -> event ->
      // move loop when the window has already reached the requested pixel.
      if (nextX === b.x && nextY === b.y) return;
      win.setBounds({ x: nextX, y: nextY, width: b.width, height: b.height });
    }
  });

  ipcMain.on(IPC.END_WIN_DRAG, (e, dragId) => {
    const st = stateOfSender(e.sender);
    if (!st || typeof dragId !== 'string' || !dragId) return;
    if (st.dragId === dragId) {
      st.dragId = null;
      st.dragSeq = -1;
    }
    st.lastEndedDragId = dragId;
  });

  ipcMain.on(IPC.OPEN_PANEL, (e, agent) => openPanel(agent || 'all', BrowserWindow.fromId(e.sender.id)));
  ipcMain.on(IPC.CLOSE_PANEL, closePanel);
  ipcMain.handle(IPC.GET_AUTO_LAUNCH, () => getAutoLaunchStatus());
  ipcMain.handle(IPC.GET_CHIP_DISPLAY, () => getChipDisplay());
  ipcMain.handle(IPC.GET_DONE_NOTIFY, () => {
    const cfg = config.get();
    return { ok: true, doneNotify: cfg.doneNotify, quietHours: cfg.quietHours };
  });
  ipcMain.handle(IPC.GET_CURSOR_POS, () => {
    try {
      const p = screen.getCursorScreenPoint();
      return [p.x, p.y];
    } catch { return null; }
  });
  ipcMain.handle(IPC.SET_DONE_NOTIFY, (e, value) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents) return { ok: false };
    const cur = config.get();
    const patch = value && typeof value === 'object' ? value : {};
    const doneNotify = { ...cur.doneNotify };
    if (patch.doneNotify && typeof patch.doneNotify === 'object') {
      for (const key of Object.keys(doneNotify)) {
        if (typeof patch.doneNotify[key] === 'boolean') doneNotify[key] = patch.doneNotify[key];
      }
    }
    const quietHours = { ...cur.quietHours };
    if (patch.quietHours && typeof patch.quietHours === 'object') {
      if (typeof patch.quietHours.enabled === 'boolean') quietHours.enabled = patch.quietHours.enabled;
      if (config.isClockTime(patch.quietHours.from)) quietHours.from = patch.quietHours.from;
      if (config.isClockTime(patch.quietHours.to)) quietHours.to = patch.quietHours.to;
    }
    const saved = config.saveChecked({ doneNotify, quietHours });
    return { ok: saved.ok, error: saved.error, doneNotify: saved.config.doneNotify, quietHours: saved.config.quietHours };
  });
  ipcMain.handle(IPC.SET_CHIP_DISPLAY, (e, value) => {
    const fromSettings = settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;
    if (!fromSettings && !stateOfSender(e.sender)) return { ok: false };
    const patch = {};
    for (const key of ['showCat', 'showStatus', 'showQuota', 'showTokens', 'showCost']) {
      if (value && typeof value[key] === 'boolean') patch[key] = value[key];
    }
    // 桌宠大小：设置页滑杆和桌宠上的 Ctrl+滚轮都从这里持久化
    if (value && Number.isFinite(Number(value.petScale))) {
      patch.petScale = Math.min(2, Math.max(0.5, Number(value.petScale)));
    }
    const saved = config.saveChecked(patch);
    emitStats();
    return { ok: saved.ok, error: saved.error, ...getChipDisplay() };
  });
  ipcMain.handle(IPC.SET_AUTO_LAUNCH, (_e, enabled) => setAutoLaunch(enabled));
  ipcMain.handle(IPC.GET_PRIVACY_MODE, (e) => {
    const fromSettings = settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;
    if (!fromSettings && !stateOfSender(e.sender)) return { ok: false, error: 'forbidden' };
    return { ok: true, enabled: config.get().privacyMode === true };
  });
  ipcMain.handle(IPC.SET_PRIVACY_MODE, (e, enabled) => {
    const fromSettings = settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;
    if (!fromSettings && !stateOfSender(e.sender)) return { ok: false, error: 'forbidden' };
    return setPrivacyMode(enabled === true);
  });
  ipcMain.handle(IPC.GET_INTEGRATION_HEALTH, (e) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents) {
      return { ok: false, error: 'forbidden' };
    }
    return currentIntegrationHealth();
  });
  ipcMain.handle(IPC.REPAIR_INTEGRATIONS, (e) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents) {
      return { ok: false, error: 'forbidden' };
    }
    return repairIntegrationHealth();
  });
  ipcMain.handle(IPC.UNINSTALL_INTEGRATIONS, (e) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents) {
      return { ok: false, error: 'forbidden' };
    }
    return uninstallIntegrationHealth();
  });
  ipcMain.handle(IPC.GET_UPDATE_STATE, () => updateService ? updateService.snapshot() : null);
  ipcMain.handle(IPC.CHECK_FOR_UPDATES, (e) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents || !updateService) {
      return { ok: false, error: 'forbidden' };
    }
    return updateService.check(true);
  });
  ipcMain.handle(IPC.SET_AUTO_UPDATE, (e, enabled) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents || !updateService) {
      return { ok: false, error: 'forbidden' };
    }
    return { ok: true, ...updateService.setAutoCheck(enabled) };
  });
  ipcMain.handle(IPC.DOWNLOAD_UPDATE, (e) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents || !updateService) {
      return { ok: false, error: 'forbidden' };
    }
    return updateService.download();
  });
  ipcMain.handle(IPC.INSTALL_UPDATE, (e) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents || !updateService) return false;
    return updateService.install();
  });
  ipcMain.handle(IPC.OPEN_UPDATE_PAGE, (e) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents || !updateService) return false;
    return updateService.openReleasePage();
  });
  ipcMain.handle(IPC.GET_XIABAN_SCHEDULE, () => getXiabanSchedule());
  ipcMain.handle(IPC.SET_XIABAN_SCHEDULE, (_e, schedule) => setXiabanSchedule(schedule));
  ipcMain.handle(IPC.GET_CHECKIN, () => (checkin ? checkin.status() : { unavailable: true }));
  ipcMain.handle(IPC.SET_CHECKIN_SETTINGS, (_e, value) => (checkin ? checkin.setSettings(value) : { unavailable: true }));
  ipcMain.handle(IPC.RUN_CHECKIN, () => (checkin ? checkin.runNow() : { ok: false, message: '签到模块未启用' }));
  ipcMain.handle(IPC.GET_PET_ASSETS, () => petAssetStore.catalog());
  const characterAction = async (e, action) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents) return { ok: false, error: 'forbidden' };
    try {
      const result = await action();
      if (result.ok) publishPetAssets(result.catalog);
      return result;
    } catch (error) {
      return { ok: false, error: error instanceof GifImportError ? error.code : 'character-failed',
        message: error instanceof GifImportError ? error.message : '角色操作失败，请检查素材后重试' };
    }
  };
  ipcMain.handle(IPC.SELECT_PET_CHARACTER, (e, id) => characterAction(e, () => petAssetStore.select(id)));
  ipcMain.handle(IPC.REMOVE_PET_CHARACTER, (e, id) => characterAction(e, () => petAssetStore.removeCharacter(id)));
  ipcMain.handle(IPC.CREATE_PET_CHARACTER, (e, name, options) => characterAction(e, async () => {
    const picked = await dialog.showOpenDialog(settingsWin, {
      title: '选择新角色的待命 GIF', buttonLabel: '创建角色', properties: ['openFile'],
      filters: [{ name: 'GIF 动画', extensions: ['gif'] }],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    return petAssetStore.createFromGif(name, picked.filePaths[0], { removeBackground: options?.removeBackground === true });
  }));
  ipcMain.handle(IPC.IMPORT_PET_CHARACTER, (e) => characterAction(e, async () => {
    const picked = await dialog.showOpenDialog(settingsWin, {
      title: '选择角色包中的 character.json', buttonLabel: '导入角色', properties: ['openFile'],
      filters: [{ name: 'AgentPaw 角色配置', extensions: ['json'] }],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    return petAssetStore.importPack(picked.filePaths[0]);
  }));
  ipcMain.handle(IPC.IMPORT_PET_GIF, async (e, slotId, mode, options) => {
    if (!settingsWin || settingsWin.isDestroyed() || e.sender !== settingsWin.webContents) {
      return { ok: false, error: 'forbidden', message: '只能在设置窗口中导入表情' };
    }
    const replacing = mode === 'replace' || mode === 'replace-one';
    const characterId = petAssetStore.activeId();
    const picked = await dialog.showOpenDialog(settingsWin, {
      title: replacing ? '选择用于替换的新表情 GIF' : '选择要新增的表情 GIF',
      buttonLabel: replacing ? '选择并替换' : '选择并添加',
      properties: ['openFile'],
      filters: [{ name: 'GIF 动画', extensions: ['gif'] }],
    });
    if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { ok: false, canceled: true };
    try {
      const result = await petAssetStore.importGif(picked.filePaths[0], slotId, mode, { ...options, characterId });
      publishPetAssets(result.catalog);
      return result;
    } catch (error) {
      const expected = error instanceof GifImportError;
      return {
        ok: false,
        error: expected ? error.code : 'processing-failed',
        message: expected ? error.message : 'GIF 处理失败，请换一个文件重试',
      };
    }
  });
  ipcMain.handle(IPC.REMOVE_PET_ASSET, (e, slotId, assetId) => characterAction(e, () => petAssetStore.removeAsset(slotId, assetId)));
  ipcMain.handle(IPC.RESET_PET_SLOT, (e, slotId) => characterAction(e, () => petAssetStore.resetSlot(slotId)));
  ipcMain.on(IPC.OPEN_SETTINGS, (e) => {
    if (senderPetWin(e)) openSettings();
  });
  ipcMain.on(IPC.CLOSE_SETTINGS, closeSettings);

  // 详情面板按内容高度自适应：clamp 到屏幕工作区，阈值防抖避免每次 stats 都抖。
  // 高度变化时把 y 夹回工作区，避免内容变高后底部伸出屏幕外。
  ipcMain.on(IPC.SET_PANEL_HEIGHT, (e, h) => {
    const win = BrowserWindow.fromId(e.sender.id);
    if (!win || win.isDestroyed() || win !== panelWin || !Number.isFinite(h)) return;
    const b = win.getBounds();
    const wa = screen.getDisplayMatching(b).workArea;
    const clamped = Math.max(320, Math.min(Math.round(h), wa.height - 24));
    if (Math.abs(clamped - panelHeight) < 6) return;
    panelHeight = clamped;
    const y = Math.max(wa.y, Math.min(b.y, wa.y + wa.height - clamped));
    win.setBounds({ x: b.x, y, width: b.width, height: clamped });
  });

  // 收起 = 隐藏唯一的一只打工伙伴（托盘菜单可重新显示）。
  ipcMain.on(IPC.CLOSE_PET, (e) => {
    const st = stateOfSender(e.sender);
    if (!st || !st.win || st.win.isDestroyed()) return;
    st.win.hide();
    refreshTrayMenu();
  });

  ipcMain.handle(IPC.PERMISSION_DECIDE, (e, permId, behavior) => {
    // 这是「批准/拒绝 Agent 工具权限」的授权边界：必须校验发送方是自家窗口，
    // 防止被注入/攻破的外来 renderer 直接放行所有权限请求。
    const senderOk = stateOfSender(e.sender)
      || (panelWin && !panelWin.isDestroyed() && e.sender === panelWin.webContents)
      || (settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents);
    if (!senderOk || !permissions || typeof permId !== 'string' || !permId) return false;
    return permissions.decide(permId, behavior) === true;
  });
  ipcMain.handle(IPC.FOCUS_SESSION, (_e, sessionId) => {
    const stored = taskCenter && taskCenter.lookup(sessionId);
    return focusSession(core.getSession(sessionId) || (stored && stored.agent === 'codex' ? { id: sessionId, agentId: 'codex' } : null), {
      openExternal: (url) => shell.openExternal(url),
    });
  });
  // Dynamic sizing: renderer measures either the resting capsule or an open
  // popup and asks for an exact fit. w/h <= 0 resets to the base pet size.
  ipcMain.on(IPC.SET_PET_SIZE, (e, w, h, anchor, mode) => {
    const st = stateOfSender(e.sender) || primaryPetState();
    if (!st) return;
    st.customSize = (Number(w) > 0 && Number(h) > 0)
      ? { w: Number(w), h: Number(h), mode: mode === 'popup' ? 'popup' : 'resting' }
      : null;
    applyPetSize(st, anchor);
  });
  ipcMain.on(IPC.PET_BLUR, (e) => { const w = senderPetWin(e); if (w) { w.blur(); } });
  ipcMain.on(IPC.QUOTA_ALERT_SHOWN, (e, alertIds) => {
    const st = stateOfSender(e.sender);
    if (!st || !codexRateLimits || typeof codexRateLimits.acknowledgeAlert !== 'function') return;
    const ids = Array.isArray(alertIds) ? alertIds : [alertIds];
    for (const alertId of ids) {
      if (typeof alertId !== 'string' || !pendingQuotaAlerts.has(alertId)) continue;
      if (codexRateLimits.acknowledgeAlert(alertId)) pendingQuotaAlerts.delete(alertId);
    }
  });

  // Click-through: the renderer hit-tests the cursor and toggles this so the
  // transparent parts of the pet window let clicks reach apps behind it.
  // forward:true keeps mousemove flowing to the renderer while ignoring, so it
  // can re-enable clicks the moment the cursor returns to the pet/content.
  ipcMain.on(IPC.SET_IGNORE_MOUSE, (e, ignore) => {
    const st = stateOfSender(e.sender);
    const w = st && st.win && !st.win.isDestroyed() ? st.win : null;
    if (!w) return;
    try {
      w.setIgnoreMouseEvents(!!ignore, { forward: true });
      st.mouseIgnoring = !!ignore;
    } catch {}
  });

}

// 单宠对账：确保唯一的一只打工伙伴存在。不存在就创建；存在就不动。
function reconcilePets() {
  if (!mergedWin || mergedWin.isDestroyed()) mergedWin = makePetWindow('all');
  petWin = mergedWin; // 兼容别名
}

// ── tray ──────────────────────────────────────────────────────────────────────
function buildTray() {
  let img;
  try {
    // 托盘使用独立产品图标；额度只在右键菜单里展示。
    img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'agentpaw-tray.png'));
    if (img && !img.isEmpty()) {
      img = img.resize({ width: 32, height: 32 });
    }
  } catch {}
  tray = new Tray(img || nativeImage.createEmpty());
  tray.setToolTip(t('tray.tooltip'));
  refreshTrayMenu();
  tray.on('click', () => { showPet(); });
}

function showIntegrationStatus() {
  const health = currentIntegrationHealth();
  const rows = health.integrations;
  const detail = rows.map((row) => {
    const ready = row.state === 'ready';
    const key = ready
      ? 'dlg.integrationsReady'
      : row.state === 'disabled'
        ? 'dlg.integrationsDisabled'
        : row.detected ? 'dlg.integrationsFailed' : 'dlg.integrationsMissing';
    return `${ready ? '✓' : '—'} ${row.label}：${t(key)}`;
  }).join('\n') + `\n\n${t('dlg.integrationsHint')}`;
  dialog.showMessageBox({
    type: 'info',
    title: t('dlg.integrationsTitle'),
    message: t('dlg.integrationsMessage'),
    detail,
    buttons: ['开始使用'],
    defaultId: 0,
    noLink: true,
  }).catch(() => {});
}

function autoLaunchMatchOptions() {
  const options = {};
  // In development, Windows needs the Electron executable plus the project
  // path. Packaged builds launch the application executable directly.
  if (process.platform === 'win32') {
    options.path = process.execPath;
    options.args = app.isPackaged ? [] : [app.getAppPath()];
  }
  return options;
}

const LEGACY_AUTO_LAUNCH_NAMES = require('./backend/windows-brand-compat');

function autoLaunchSettings(enabled, name = BRAND.appId) {
  return { ...autoLaunchMatchOptions(), name, openAtLogin: !!enabled };
}

function autoLaunchSupported() {
  return process.platform === 'win32'
    && typeof app.getLoginItemSettings === 'function'
    && typeof app.setLoginItemSettings === 'function';
}

function getAutoLaunchStatus() {
  if (!autoLaunchSupported()) return { supported: false, enabled: false, error: null };
  try {
    const settings = app.getLoginItemSettings(autoLaunchMatchOptions());
    // Windows can report openAtLogin=false when the registered path/args do
    // not exactly match the current process. executableWillLaunchAtLogin is
    // the reliable answer to whether this executable will run at login.
    const enabled = process.platform === 'win32'
      ? !!settings.executableWillLaunchAtLogin
      : !!settings.openAtLogin;
    return { supported: true, enabled, error: null };
  } catch {
    return { supported: true, enabled: false, error: 'read' };
  }
}

function setAutoLaunch(enabled) {
  const desired = !!enabled;
  if (!autoLaunchSupported()) return { supported: false, enabled: false, ok: false, error: 'unsupported' };
  try {
    app.setLoginItemSettings(autoLaunchSettings(desired));
    // Older development builds used a placeholder AppUserModelId as the Run
    // value name. Removing that exact legacy entry prevents Windows from still
    // launching the same executable after the current entry has been disabled.
    for (const name of LEGACY_AUTO_LAUNCH_NAMES) {
      app.setLoginItemSettings(autoLaunchSettings(false, name));
    }
  } catch {
    return { ...getAutoLaunchStatus(), ok: false, error: 'write' };
  }
  const status = getAutoLaunchStatus();
  refreshTrayMenu();
  return { ...status, ok: !status.error && status.enabled === desired };
}

function getXiabanSchedule() {
  const times = config.get().xiabanTimes || config.DEFAULT_XIABAN_TIMES;
  return {
    lunch: times.lunch,
    evening: times.evening,
  };
}

function setXiabanSchedule(schedule) {
  const current = getXiabanSchedule();
  if (!schedule || !config.isClockTime(schedule.lunch) || !config.isClockTime(schedule.evening)) {
    return { ok: false, schedule: current, error: 'invalid' };
  }
  const next = { lunch: schedule.lunch, evening: schedule.evening };
  const saved = config.saveChecked({ xiabanTimes: next });
  const actual = saved.config.xiabanTimes ? {
    lunch: saved.config.xiabanTimes.lunch,
    evening: saved.config.xiabanTimes.evening,
  } : current;
  const ok = saved.ok && actual.lunch === next.lunch && actual.evening === next.evening;
  if (ok) sendPet(IPC.XIABAN_SCHEDULE, actual);
  return { ok, schedule: actual, error: ok ? null : (saved.error || 'write') };
}

// 返回 { ok, enabled }：写盘失败时内存态照样切换（UI 不会跳回去），但 ok=false
// 让设置页/桌宠能提示「没存住」，而不是假装成功、重启后设置凭空消失。
function setPrivacyMode(enabled) {
  const saved = config.saveChecked({ privacyMode: enabled === true });
  const actual = saved.config.privacyMode === true;
  refreshTrayMenu();
  publishPrivacyState(actual);
  if (core) emitStats();
  if (!saved.ok) console.error('[config] privacyMode 写盘失败:', saved.cause && saved.cause.message);
  return { ok: saved.ok, enabled: actual };
}

function getChipDisplay() {
  const { showCat, showStatus, showQuota, showTokens, showCost, petScale } = config.get();
  return { showCat, showStatus, showQuota, showTokens, showCost, petScale };
}

function quotaStatusLabel(quota) {
  if (quota.status === 'ready') return t('tray.quotaStatusReady');
  if (quota.status === 'connecting') return t('tray.quotaStatusConnecting');
  if (quota.error === 'codex-not-found') return t('tray.quotaStatusCodexMissing');
  if (quota.error === 'not-signed-in') return t('tray.quotaStatusSignedOut');
  if (quota.error === 'chatgpt-account-required') return t('tray.quotaStatusChatgptRequired');
  return t('tray.quotaStatusUnavailable');
}

let lastTraySig = '';
function refreshTrayMenu() {
  if (!tray) return;
  const privacyMode = config.get().privacyMode === true;
  const quota = codexQuotaTray.displayRows(codexQuotaState);
  const trae = traePoints ? traePoints.displayRows() : null;
  const checkinRows = checkinTrayRows();
  const companionQuiet = companionState().visibility.quietUntil;
  const petVisible = !!(mergedWin && !mergedWin.isDestroyed() && mergedWin.isVisible());
  // 内容签名:没变化就不重建原生菜单(trae-points 每 60s onUpdate 一次,原来每次全量重建)
  const traySig = JSON.stringify([privacyMode, quota, trae, checkinRows, petVisible, companionQuiet]);
  if (traySig === lastTraySig) return;
  lastTraySig = traySig;
  const baseTooltip = t(privacyMode ? 'tray.tooltipPrivate' : 'tray.tooltip');
  tray.setToolTip(baseTooltip);
  const items = [
    ...(trae && trae.available ? [
      { label: t('tray.traePointsTitle'), enabled: false },
      { label: t('tray.traeBalance', { ...trae }), enabled: false },
      { label: t('tray.traeUsed', { ...trae }), enabled: false },
      { label: t('tray.traeConsumed', { ...trae }), enabled: false },
      { label: t('tray.traeUpdated', { ...trae }), enabled: false },
    ] : [
      { label: t('tray.quotaTitle', { account: quota.account }), enabled: false },
      { type: 'separator' },
      { label: t('tray.quotaWindow', quota.fiveHour), enabled: false },
      { label: t('tray.quotaWindow', quota.weekly), enabled: false },
      { type: 'separator' },
      { label: t('tray.quotaUpdated', { time: quota.updated }), enabled: false },
      ...(quota.status === 'ready' ? [] : [
        { label: t('tray.quotaStatus', { status: quotaStatusLabel(quota) }), enabled: false },
      ]),
    ]),
    { type: 'separator' },
    ...checkinRows,
    { type: 'separator' },
    { label: t('tray.panel'), click: () => openPanel() },
    { label: petVisible ? t('tray.hidePet') : t('tray.showPet'), click: () => (petVisible ? hidePet() : showPet()) },
    { label: companionQuiet > Date.now()
      ? `临时安静 · 至 ${new Date(companionQuiet).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
      : '临时安静与全屏免打扰', submenu: hideMenuItems() },
    { type: 'separator' },
    { label: t('tray.settings'), click: () => openSettings() },
    { type: 'separator' },
    { label: t('tray.quit'), click: () => app.quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

// ── lifecycle ─────────────────────────────────────────────────────────────────
// 多实例防护（对齐 clawd-on-desk 的处理）：
//  1) Electron 实例锁：同一份 app 重复启动 → 新实例静默退出；
//  2) 启动探测：候选端口上已有同身份 server 在跑（多为另一份代码副本）→ 提示并退出；
//  3) server.js 里的 runtime 守护：存活期间 runtime.json 被别的副本覆盖 → 抢回。
// 开发需要多开时用 AGENTPAW_ALLOW_MULTI=1 跳过 1/2。
const allowMulti = env.flag('ALLOW_MULTI');

// 并行探测所有候选端口，找到任一存活的同身份 server 就返回其端口
function findRivalInstance() {
  if (allowMulti) return Promise.resolve(null);
  return new Promise((resolve) => {
    let pending = transport.PORTS.length;
    let found = null;
    for (const p of transport.PORTS) {
      transport.probe(p, 600, (ok) => {
        if (ok && found === null) found = p;
        if (--pending === 0) resolve(found);
      });
    }
  });
}

const gotTheLock = allowMulti ? true : app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => { try { showPet(); } catch {} });
  app.whenReady().then(async () => {
    const rival = await findRivalInstance();
    if (rival) {
      dialog.showErrorBox(
        t('dlg.dupTitle'),
        t('dlg.dupBody', { port: rival }) + t('dlg.dupHint')
      );
      app.quit();
      return;
    }
    migrateLegacyState();
    // Rewrite legacy config once so removed appearance/layout/budget fields disappear
    // from ~/.agentpaw/config.json instead of remaining as dead state.
    config.save({});
    registerPetAssetProtocol();
    registerIpc();
    registerWorkflowIpc();
    startCompanionServices();
    bootBackend();
    createPetWindows();
    // 一二布布集成：注册聚焦 IPC 并启动全局键鼠采集。
    try {
      yierIntegration.registerIpc(ipcMain, () => petWin);
      yierIntegration.start();
    } catch (error) {
      console.error('[yier] integration start failed:', error);
    }
    startWorkflowShortcuts();
    try { buildTray(); } catch {}
    initUpdateService();
  }).catch((err) => {
    // boot 链上任何一步 throw 都不能让半初始化的应用静默挂着
    try { dialog.showErrorBox('WorkMeow', String(err && err.stack || err)); } catch {}
    app.quit();
  });
}

app.on('window-all-closed', () => { /* tray app: stay alive */ });

app.on('before-quit', () => {
  companionQuitting = true;
  try { yierIntegration.stop(); } catch {}
  if (workflowShortcuts) workflowShortcuts.dispose();
  if (taskNotifications) taskNotifications.dispose();
  try { if (companionTimer) clearInterval(companionTimer); } catch {}
  try { if (petPointerTimer) clearInterval(petPointerTimer); } catch {}
  try { if (statsTimer) clearInterval(statsTimer); } catch {}
  try { if (emitDebounce) clearTimeout(emitDebounce); } catch {}
  try { if (desktopPresence) desktopPresence.stop(); } catch {}
  try { persistRestRuntime(); } catch {}
  try { if (quotaAlertTimer) clearTimeout(quotaAlertTimer); } catch {}
  try { if (codexWatch) codexWatch.stop(); } catch {}
  try { if (codexRateLimits) codexRateLimits.stop(); } catch {}
  try { if (traeWatch) traeWatch.stop(); } catch {}
  try { if (stopWatcher) stopWatcher(); } catch {}
  try { if (permissions) permissions.cleanup(); } catch {}
  try { if (server) server.stop(); } catch {}
  try { if (metering) metering.stop(); } catch {}
  try { if (codexMetering) codexMetering.stop(); } catch {}
  try { if (workbuddyMetering) workbuddyMetering.stop(); } catch {}
  try { if (traeMetering) traeMetering.stop(); } catch {}
  try { if (traePoints) traePoints.stop(); } catch {}
  try { if (checkin) checkin.stop(); } catch {}
  try { if (opencodeMetering) opencodeMetering.stop(); } catch {}
  try { if (zcodeMetering) zcodeMetering.stop(); } catch {}
  try { if (dshMetering) dshMetering.stop(); } catch {}
  try { if (pricingSync) pricingSync.stop(); } catch {}
  try { if (core) core.stopStaleCleanup(); } catch {}
});
