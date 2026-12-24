'use strict';

// 一二布布集成（主进程侧）：启动全局键鼠采集进程，把事件转发给 pet 渲染进程，
// 并提供"聚焦桌宠窗口"能力 —— 让 DOM keydown 能收到按键，驱动一二布布的按键映射。
//
// 键鼠采集用 backend/yier-input.js（koffi + Win32 Raw Input）。
// 键盘事件在后台进程里收不到（实测），所以键盘映射主路径走 DOM：一二布布原版
// 的 Rust 侧 `if down && !background { return; }` 同样把前台按键交给 DOM。

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { IPC } = require('../shared/ipc-channels');

function getAllWindows() {
  try {
    return require('electron').BrowserWindow.getAllWindows();
  } catch {
    return [];
  }
}

let inputProcess = null;
let inputReady = false;
let petWebContents = null;
let restartTimer = null;

function log(...args) {
  console.log('[yier]', ...args);
}

/** 记录 pet 窗口的 webContents，事件只发给它。 */
function setPetTarget(webContents) {
  petWebContents = webContents;
}

/**
 * 采集器候选列表，按优先级。
 *
 * 1. backend/bin/yier-input.exe —— Rust 原生实现（鼠标 Raw Input + 键盘
 *    WH_KEYBOARD_LL 低级钩子）。不依赖任何 Node 环境，优先用它。
 * 2. backend/yier-input.js + 系统 Node —— koffi FFI 实现，作为降级。
 *    注意不能用 Electron 自带的 Node：koffi 3.4.0 在 Electron 打包的 Node 里
 *    加载会报 "Invalid or unexpected token"（实测），进程一启动就崩。
 */
function resolveCollectors() {
  const list = [];
  const exe = path.join(__dirname, 'bin', 'yier-input.exe');
  if (fs.existsSync(exe)) list.push({ kind: 'exe', bin: exe, args: [] });

  const script = path.join(__dirname, 'yier-input.js');
  if (fs.existsSync(script)) {
    const nodes = [];
    if (process.env.AGENTPAW_NODE) nodes.push(process.env.AGENTPAW_NODE);
    nodes.push('node');
    nodes.push(
      path.join('C:\\', 'Program Files', 'nodejs', 'node.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
    );
    for (const bin of nodes) list.push({ kind: 'node', bin, args: [script] });
  }
  return list;
}

/**
 * 启动采集进程。
 *
 * 逐个尝试候选，直到某个真正发出 {"kind":"ready"} 为止。
 * 光看 child.pid 不够 —— 进程可能有 pid 但瞬间崩溃。
 */
function start() {
  if (inputProcess) return;
  const candidates = resolveCollectors();

  const tryNext = (index) => {
    if (index >= candidates.length) {
      log('所有候选采集器都无法启动，全局键鼠同步不可用');
      return;
    }
    const { kind, bin, args } = candidates[index];
    const label = `${kind}:${bin}`;
    let child;
    try {
      child = spawn(bin, args, {
        cwd: path.join(__dirname, '..'),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      log(`spawn ${label} threw: ${error && error.message}`);
      return tryNext(index + 1);
    }

    let settled = false;
    let buffer = '';

    const fail = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      log(`${label} 不可用（${reason}），换下一个`);
      try { child.kill(); } catch { /* 已退出 */ }
      tryNext(index + 1);
    };

    // 5 秒内没等到 ready 就判定失败。
    const guard = setTimeout(() => fail('5 秒未就绪'), 5000);

    child.on('error', (error) => fail(error && error.message));

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let cut;
      while ((cut = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        if (!line) continue;
        let action;
        try {
          action = JSON.parse(line);
        } catch {
          continue;
        }
        if (action.kind === 'ready') {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          inputProcess = child;
          inputReady = true;
          log(`采集进程就绪（${label}）`);
          return;
        }
        if (action.kind === 'error') {
          fail(action.message || '采集进程报错');
          return;
        }
        // 运行期事件：转发给 pet 窗口。
        if (petWebContents && !petWebContents.isDestroyed()) {
          petWebContents.send(IPC.YIER_INPUT, action);
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => log('stderr:', String(chunk).trim()));

    child.on('exit', (code, signal) => {
      if (!settled) {
        fail(`退出码 ${code}`);
        return;
      }
      if (inputProcess !== child) return;
      log(`采集进程退出（code=${code} signal=${signal}），3 秒后重启`);
      inputProcess = null;
      inputReady = false;
      if (!stopping) {
        clearTimeout(restartTimer);
        restartTimer = setTimeout(start, 3000);
      }
    });
  };

  tryNext(0);
}

let stopping = false;

function stop() {
  stopping = true;
  closeYierMenu();
  clearTimeout(restartTimer);
  if (!inputProcess) return;
  try {
    inputProcess.stdin.write('quit\n');
    inputProcess.stdin.end();
  } catch {
    /* 进程已退出 */
  }
  const child = inputProcess;
  inputProcess = null;
  setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
  }, 1500);
}

// 一二布布形象（一二 / 布布）。存在主进程，重启后保持。
let variant = '一二';
let inputPaused = false;

// ---- 桌宠右键互动菜单（独立透明 BrowserWindow 跑原版 petMenu.ts） ---------
let menuWin = null;
let menuAnchor = null;

function closeYierMenu() {
  const win = menuWin;
  menuWin = null;
  if (win && !win.isDestroyed()) {
    try { win.removeAllListeners('blur'); } catch {}
    try { win.close(); } catch {}
    try { if (!win.isDestroyed()) win.destroy(); } catch {}
  }
}

function broadcastVariant(next) {
  if (next !== '一二' && next !== '布布') return variant;
  variant = next;
  // 通知 pet 窗口 + 设置窗口，两边 UI 同步（去重同一 webContents）。
  const seen = new Set();
  for (const win of [...getAllWindows()]) {
    if (win && !win.isDestroyed() && win.webContents && !seen.has(win.webContents.id)) {
      seen.add(win.webContents.id);
      try { win.webContents.send(IPC.YIER_SET_VARIANT, variant); } catch {}
    }
  }
  return variant;
}

function openYierMenu(getPetWindow) {
  const { BrowserWindow, screen } = require('electron');
  if (menuWin && !menuWin.isDestroyed()) {
    closeYierMenu();
    return true;
  }
  const pt = screen.getCursorScreenPoint();
  const wa = screen.getDisplayNearestPoint(pt).workArea;
  menuAnchor = { x: pt.x, y: pt.y };
  const initW = Math.min(430, wa.width - 16);
  const initH = Math.min(340, wa.height - 16);

  menuWin = new BrowserWindow({
    width: initW,
    height: initH,
    x: Math.max(wa.x + 4, Math.min(pt.x + 6, wa.x + wa.width - initW - 4)),
    y: Math.max(wa.y + 4, Math.min(pt.y - 24, wa.y + wa.height - initH - 4)),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload-yier-menu.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  const win = menuWin;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('closed', () => { if (menuWin === win) menuWin = null; });
  // 只有当前菜单窗口自己失焦才收起，避免旧窗口迟到的 blur 关掉刚开的新菜单。
  win.on('blur', () => { if (menuWin === win) closeYierMenu(); });
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    try { win.show(); win.focus(); } catch {}
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'yier', 'yier-menu.html')).catch((e) => {
    log('menu load failed:', e && e.message);
  });
  return true;
}

function handleMenuAction(action) {
  closeYierMenu();
  if (!action) return;
  const sendPetAction = (kind) => {
    if (petWebContents && !petWebContents.isDestroyed()) {
      try { petWebContents.send(IPC.YIER_ACTION, kind); } catch (e) { log('menu action send failed:', e && e.message); }
    }
  };
  if (typeof action === 'object') {
    if (action.interact) { sendPetAction(String(action.interact)); return; }
    if (action.interactAction && action.interactAction.actionId) {
      sendPetAction(String(action.interactAction.actionId));
      return;
    }
  }
  switch (action) {
    case 'switchCharacter':
      broadcastVariant(variant === '一二' ? '布布' : '一二');
      break;
    case 'settings':
      sendPetAction('menu:settings');
      break;
    case 'panel':
      sendPetAction('menu:panel');
      break;
    case 'privacy':
      sendPetAction('menu:privacy');
      break;
    case 'hide':
    case 'quit':
      sendPetAction('menu:collapse');
      break;
    case 'pause':
      inputPaused = true;
      sendPetAction('pref:inputPaused:1');
      break;
    case 'resume':
      inputPaused = false;
      sendPetAction('pref:inputPaused:0');
      break;
    default:
      break;
  }
}

function handleMenuInvoke(command, args) {
  const { screen } = require('electron');
  switch (command) {
    case 'pet_menu_state':
      return {
        paused: inputPaused,
        character: variant,
        isBuiltin: true,
        expandLeft: false,
        layoutSeq: 1,
      };
    case 'fit_pet_menu': {
      if (!menuWin || menuWin.isDestroyed()) return false;
      const w = Math.max(120, Math.ceil(Number(args && args.width) || 180));
      const h = Math.max(80, Math.ceil(Number(args && args.height) || 260));
      const pt = menuAnchor || screen.getCursorScreenPoint();
      const wa = screen.getDisplayNearestPoint(pt).workArea;
      // 窗口宽 w 已包含向右展开的全部子菜单宽度，一次摆好、后续子菜单展开不再改窗口尺寸。
      let x = pt.x + 6;
      if (x + w > wa.x + wa.width - 4) x = Math.max(wa.x + 4, wa.x + wa.width - w - 4);
      let y = pt.y - 24;
      if (y + h > wa.y + wa.height - 4) y = wa.y + wa.height - h - 4;
      if (y < wa.y + 4) y = wa.y + 4;
      try {
        menuWin.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h });
      } catch (e) {
        log('menu setBounds failed:', e && e.message);
      }
      return false;
    }
    case 'close_pet_menu':
      handleMenuAction(args && args.action ? args.action : null);
      return null;
    default:
      return null;
  }
}

/** 注册 IPC：聚焦 pet 窗口、切换一二/布布形象、手动触发互动与右键菜单。 */
function registerIpc(ipcMain, getPetWindow) {
  ipcMain.handle(IPC.YIER_GET_VARIANT, () => variant);
  ipcMain.handle(IPC.YIER_SET_VARIANT, (_e, next) => broadcastVariant(next));
  ipcMain.handle('yier:menu-invoke', (_e, command, args) => handleMenuInvoke(command, args));
  // 设置面板手动触发待机互动：只转发给 pet 窗口，渲染层再交给 bundle。
  ipcMain.handle(IPC.YIER_ACTION, (_e, kind) => {
    if (kind === 'menu:openYierMenu') {
      return openYierMenu(getPetWindow);
    }
    const win = getPetWindow();
    if (!win || win.isDestroyed()) return false;
    try {
      win.webContents.send(IPC.YIER_ACTION, kind);
      return true;
    } catch (error) {
      log('trigger action failed:', error && error.message);
      return false;
    }
  });
  ipcMain.handle(IPC.YIER_FOCUS_PET, () => {
    const win = getPetWindow();
    if (!win || win.isDestroyed()) return false;
    try {
      // 让窗口可聚焦并拿到键盘焦点，DOM keydown 才能收到按键。
      win.setIgnoreMouseEvents(false);
      win.focus();
      win.webContents.focus();
      return true;
    } catch (error) {
      log('focus failed:', error && error.message);
      return false;
    }
  });
}

module.exports = {
  start, stop, setPetTarget, registerIpc,
  isReady: () => inputReady,
  getVariant: () => variant,
};
