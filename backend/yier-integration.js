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

/** 注册 IPC：聚焦 pet 窗口、切换一二/布布形象、手动触发互动。 */
function registerIpc(ipcMain, getPetWindow) {
  ipcMain.handle(IPC.YIER_GET_VARIANT, () => variant);
  ipcMain.handle(IPC.YIER_SET_VARIANT, (_e, next) => {
    if (next !== '一二' && next !== '布布') return variant;
    variant = next;
    // 通知 pet 窗口 + 设置窗口，两边 UI 同步。
    for (const win of [getPetWindow(), ...getAllWindows()]) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send(IPC.YIER_SET_VARIANT, variant); } catch {}
      }
    }
    return variant;
  });
  // 设置面板手动触发待机互动：只转发给 pet 窗口，渲染层再交给 bundle。
  ipcMain.handle(IPC.YIER_ACTION, (_e, kind) => {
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
