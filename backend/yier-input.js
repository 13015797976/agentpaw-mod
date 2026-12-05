// 一二布布的全局键鼠输入层 —— 供打工喵(AgentPaw)使用。
//
// 一二布布原生用 Rust + Tauri 的 Raw Input API 实现全局键鼠同步（见
// src-tauri/src/pet_input/windows.rs）。打工喵是 Electron，没有这个能力，
// 所以这里用 Node + Win32 Raw Input 复刻同样的行为：
//
//   - RegisterRawInputDevices(RIDEV_INPUTSINK) 监听键盘/鼠标，不需要焦点
//   - 建一个 message-only 窗口接收 WM_INPUT
//   - 把 scancode 转成 DOM KeyboardEvent.code 形式（KeyA / Digit1 / MetaLeft…）
//   - 鼠标位移按 16ms 节流合并后输出
//
// 协议（stdout，每行一个 JSON）：
//   {"kind":"key","code":"KeyA","down":true,"background":true}
//   {"kind":"mouse","dx":12,"dy":-3}
//   {"kind":"activity"}
//   {"kind":"reset"}
//   {"kind":"ready"} / {"kind":"error","message":"..."}
//
// stdin 收到 "quit" 或 EOF 时退出。
//
// 依赖：koffi（纯 JS FFI，不需要编译工具链）。
'use strict';

const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');

// ---- Win32 常量 ----------------------------------------------------------
const WM_INPUT = 0x00FF;
const WM_INPUT_DEVICE_CHANGE = 0x00FE;
const WM_TIMER = 0x0113;
const WM_QUIT = 0x0012;
const RIM_INPUTSINK = 0x01;
const RIM_TYPEMOUSE = 0x00;
const RIM_TYPEKEYBOARD = 0x01;
const RIDEV_INPUTSINK = 0x00000100;
const RIDEV_DEVNOTIFY = 0x00002000;
const RIDEV_REMOVE = 0x00000001;
const RID_INPUT = 0x10000003;
const RI_KEY_BREAK = 0x01;
const RI_KEY_E0 = 0x02;
const RI_KEY_E1 = 0x04;
const RI_MOUSE_LEFT_BUTTON_DOWN = 0x0001;
const RI_MOUSE_RIGHT_BUTTON_DOWN = 0x0004;
const RI_MOUSE_MIDDLE_BUTTON_DOWN = 0x0010;
const RI_MOUSE_BUTTON_4_DOWN = 0x0040;
const RI_MOUSE_BUTTON_5_DOWN = 0x0080;
const RI_MOUSE_WHEEL = 0x0400;
const RI_MOUSE_HWHEEL = 0x0800;
const MOUSE_ACTIVATE = RI_MOUSE_LEFT_BUTTON_DOWN | RI_MOUSE_RIGHT_BUTTON_DOWN
  | RI_MOUSE_MIDDLE_BUTTON_DOWN | RI_MOUSE_BUTTON_4_DOWN
  | RI_MOUSE_BUTTON_5_DOWN | RI_MOUSE_WHEEL | RI_MOUSE_HWHEEL;
const MOUSE_INTERVAL_MS = 16;
const MOUSE_TIMER_ID = 1;
const HWND_MESSAGE = -3;
const VK_NUMLOCK = 0x90;
const VK_SHIFT = 0x10;
const MAPVK_VK_TO_VSC_EX = 4;
const GIDC_REMOVAL = 2;
const HID_USAGE_PAGE_GENERIC = 0x01;
const HID_USAGE_GENERIC_MOUSE = 0x02;
const HID_USAGE_GENERIC_KEYBOARD = 0x06;

// ---- Win32 结构体 --------------------------------------------------------
const RAWINPUTDEVICE = koffi.struct('RAWINPUTDEVICE', {
  usUsagePage: 'ushort',
  usUsage: 'ushort',
  dwFlags: 'uint',
  hwndTarget: 'void *',
});

const RAWINPUTHEADER = koffi.struct('RAWINPUTHEADER', {
  dwType: 'uint32',
  dwSize: 'uint32',
  hDevice: 'void *',
  wParam: 'uint64',
});

const RAWKEYBOARD = koffi.struct('RAWKEYBOARD', {
  MakeCode: 'ushort',
  Flags: 'ushort',
  Reserved: 'ushort',
  VKey: 'ushort',
  Message: 'uint',
  ExtraInformation: 'uint',
});

// 注意：koffi 的 'long'/'ulong' 语义不稳定，Win32 的 LONG/ULONG 都是 32 位，
// 这里统一写 int32/uint32 避免布局错位。
// RAWMOUSE 实际 32 字节：usButtonFlags(2) + usButtonData(2) + ulRawButtons(4)
// + lLastX(4) + lLastY(4) + ulExtraInformation(4) + 8 字节尾部填充（对齐到 8）。
const RAWMOUSE = koffi.struct('RAWMOUSE', {
  usFlags: 'ushort',
  usButtonData: 'ushort',
  ulRawButtons: 'uint32',
  lLastX: 'int32',
  lLastY: 'int32',
  ulExtraInformation: 'uint32',
  _pad: 'uint64',
});

// RAWINPUT 的 data 联合体：这里按最大成员展开，读取时按 dwType 解释。
const RAWINPUT = koffi.struct('RAWINPUT', {
  header: RAWINPUTHEADER,
  mouse: RAWMOUSE,
  keyboard: RAWKEYBOARD,
});

// 注意：Win64 下 MSG 是 48 字节。koffi 的 'long' 是 32 位，会让结构体布局错成 32 字节，
// 消息循环读不到任何字段。正确布局：wParam/lParam 用 int64，POINT 的 x/y 用 int32。
const POINT = koffi.struct('POINT', { x: 'int32', y: 'int32' });

const MSG = koffi.struct('MSG', {
  hwnd: 'void *',
  message: 'uint',
  wParam: 'int64',
  lParam: 'int64',
  time: 'uint',
  pt: POINT,
});

// ---- Win32 函数签名 ------------------------------------------------------
const CreateWindowExW = user32.func('__stdcall', 'CreateWindowExW',
  'void *', ['uint', 'str16', 'str16', 'uint', 'int', 'int', 'int', 'int', 'void *', 'void *', 'void *', 'void *']);
const DefWindowProcW = user32.func('__stdcall', 'DefWindowProcW',
  'long', ['void *', 'uint', 'ulong', 'long']);
const DestroyWindow = user32.func('__stdcall', 'DestroyWindow', 'int', ['void *']);
const GetMessageW = user32.func('__stdcall', 'GetMessageW', 'int', ['void *', 'void *', 'uint', 'uint']);
const TranslateMessage = user32.func('__stdcall', 'TranslateMessage', 'int', ['void *']);
const DispatchMessageW = user32.func('__stdcall', 'DispatchMessageW', 'long', ['void *']);
const PostQuitMessage = user32.func('__stdcall', 'PostQuitMessage', 'void', ['int']);
const PostThreadMessageW = user32.func('__stdcall', 'PostThreadMessageW', 'int', ['uint', 'uint', 'ulong', 'long']);
const RegisterRawInputDevices = user32.func('__stdcall', 'RegisterRawInputDevices', 'int', [RAWINPUTDEVICE, 'uint', 'uint']);
const GetRawInputData = user32.func('__stdcall', 'GetRawInputData',
  'uint', ['void *', 'uint', 'void *', 'void *', 'uint']);
const MapVirtualKeyW = user32.func('__stdcall', 'MapVirtualKeyW', 'uint', ['uint', 'uint']);
const SetTimer = user32.func('__stdcall', 'SetTimer', 'void *', ['void *', 'ulong', 'uint', 'void *']);
const KillTimer = user32.func('__stdcall', 'KillTimer', 'int', ['void *', 'ulong']);
const GetSystemMetrics = user32.func('__stdcall', 'GetSystemMetrics', 'int', ['int']);
const GetCurrentThreadId = kernel32.func('__stdcall', 'GetCurrentThreadId', 'uint', []);
const GetModuleHandleW = kernel32.func('__stdcall', 'GetModuleHandleW', 'void *', ['void *']);
const GetLastError = kernel32.func('__stdcall', 'GetLastError', 'uint', []);

// ---- scancode -> DOM KeyboardEvent.code ---------------------------------
// Set-1 scancode（已含 E0/E1 扩展位）到 DOM code 的映射。
// 与一二布布 Rust 侧 tao::KeyCode::from_scancode 的输出保持一致。
const SCANCODE_TO_CODE = {
  0x01: 'Escape', 0x02: 'Digit1', 0x03: 'Digit2', 0x04: 'Digit3', 0x05: 'Digit4',
  0x06: 'Digit5', 0x07: 'Digit6', 0x08: 'Digit7', 0x09: 'Digit8', 0x0a: 'Digit9',
  0x0b: 'Digit0', 0x0c: 'Minus', 0x0d: 'Equal', 0x0e: 'Backspace', 0x0f: 'Tab',
  0x10: 'KeyQ', 0x11: 'KeyW', 0x12: 'KeyE', 0x13: 'KeyR', 0x14: 'KeyT',
  0x15: 'KeyY', 0x16: 'KeyU', 0x17: 'KeyI', 0x18: 'KeyO', 0x19: 'KeyP',
  0x1a: 'BracketLeft', 0x1b: 'BracketRight', 0x1c: 'Enter', 0x1d: 'ControlLeft',
  0x1e: 'KeyA', 0x1f: 'KeyS', 0x20: 'KeyD', 0x21: 'KeyF', 0x22: 'KeyG',
  0x23: 'KeyH', 0x24: 'KeyJ', 0x25: 'KeyK', 0x26: 'KeyL', 0x27: 'Semicolon',
  0x28: 'Quote', 0x29: 'Backquote', 0x2a: 'ShiftLeft', 0x2b: 'Backslash',
  0x2c: 'KeyZ', 0x2d: 'KeyX', 0x2e: 'KeyC', 0x2f: 'KeyV', 0x30: 'KeyB',
  0x31: 'KeyN', 0x32: 'KeyM', 0x33: 'Comma', 0x34: 'Period', 0x35: 'Slash',
  0x36: 'ShiftRight', 0x37: 'NumpadMultiply', 0x38: 'AltLeft', 0x39: 'Space',
  0x3a: 'CapsLock', 0x3b: 'F1', 0x3c: 'F2', 0x3d: 'F3', 0x3e: 'F4',
  0x3f: 'F5', 0x40: 'F6', 0x41: 'F7', 0x42: 'F8', 0x43: 'F9',
  0x44: 'F10', 0x45: 'NumLock', 0x46: 'ScrollLock',
  0x47: 'Numpad7', 0x48: 'Numpad8', 0x49: 'Numpad9', 0x4a: 'NumpadSubtract',
  0x4b: 'Numpad4', 0x4c: 'Numpad5', 0x4d: 'Numpad6', 0x4e: 'NumpadAdd',
  0x4f: 'Numpad1', 0x50: 'Numpad2', 0x51: 'Numpad3', 0x52: 'Numpad0',
  0x53: 'NumpadDecimal', 0x57: 'F11', 0x58: 'F12',
  // E0 扩展键
  0xe01c: 'NumpadEnter', 0xe01d: 'ControlRight', 0xe035: 'NumpadDivide',
  0xe038: 'AltRight', 0xe047: 'Home', 0xe048: 'ArrowUp', 0xe049: 'PageUp',
  0xe04b: 'ArrowLeft', 0xe04d: 'ArrowRight', 0xe04f: 'End', 0xe050: 'ArrowDown',
  0xe051: 'PageDown', 0xe052: 'Insert', 0xe053: 'Delete',
  0xe05b: 'MetaLeft', 0xe05c: 'MetaRight', 0xe05d: 'ContextMenu',
};

// Shift + 小键盘会插入一个带小键盘 scancode 的假 Shift 事件，丢弃。
const FAKE_SHIFT_CODES = new Set([
  'NumpadDecimal', 'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3',
  'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
]);

function send(payload) {
  try {
    process.stdout.write(JSON.stringify(payload) + '\n');
  } catch (_) { /* stdout 已关闭 */ }
}

// ---- 状态 ---------------------------------------------------------------
let hwnd = null;
let mouseDX = 0;
let mouseDY = 0;
let mouseTimer = false;

function flushMouse() {
  if (mouseDX === 0 && mouseDY === 0) return;
  send({ kind: 'mouse', dx: mouseDX, dy: mouseDY });
  mouseDX = 0;
  mouseDY = 0;
}

function resetMouse() {
  mouseDX = 0;
  mouseDY = 0;
  if (mouseTimer && hwnd) {
    KillTimer(hwnd, MOUSE_TIMER_ID);
    mouseTimer = false;
  }
}

function handleKey(keyboard, background) {
  const down = (keyboard.Flags & RI_KEY_BREAK) === 0;
  // 前台按下由 DOM 自己处理，这里只转发后台按下的按下事件；
  // 松开事件一律转发，因为一次后台按住的释放可能发生在窗口拿到焦点之后。
  if (down && !background) return;
  // 键盘输入缓冲区溢出时 Windows 会报一个假键。
  if (keyboard.MakeCode === 0xff || keyboard.VKey === 0xff) return;

  let extension = 0;
  if (keyboard.Flags & RI_KEY_E0) extension = 0xe000;
  else if (keyboard.Flags & RI_KEY_E1) extension = 0xe100;

  let scancode;
  if (keyboard.MakeCode === 0) {
    scancode = MapVirtualKeyW(keyboard.VKey, MAPVK_VK_TO_VSC_EX);
  } else {
    scancode = keyboard.MakeCode | extension;
  }

  // Pause / Print Screen 带合成修饰前缀。
  if (scancode === 0xe11d || scancode === 0xe02a) return;

  const code = keyboard.VKey === VK_NUMLOCK
    ? 'NumLock'
    : SCANCODE_TO_CODE[scancode];

  if (!code) return;
  if (keyboard.VKey === VK_SHIFT && FAKE_SHIFT_CODES.has(code)) return;

  send({ kind: 'key', code, down, background });
}

function handleMouse(mouse) {
  // usFlags 是坐标模式（0=相对，1=绝对）；buttonFlags 才是按钮事件。
  const flags = mouse.buttonFlags;
  const mode = mouse.usFlags;
  // 相对位移直接累加；绝对坐标设备（RDP/触控板）换算成近似位移。
  let dx = mouse.lLastX;
  let dy = mouse.lLastY;
  if (mode & 0x01) { // MOUSE_MOVE_ABSOLUTE
    const vw = GetSystemMetrics(78) || 1; // SM_CXVIRTUALSCREEN
    const vh = GetSystemMetrics(79) || 1; // SM_CYVIRTUALSCREEN
    dx = Math.round((dx / 65535) * vw);
    dy = Math.round((dy / 65535) * vh);
  }

  const moved = dx !== 0 || dy !== 0;
  mouseDX += dx;
  mouseDY += dy;

  if ((flags & MOUSE_ACTIVATE) !== 0) {
    flushMouse();
    if (!moved) send({ kind: 'activity' });
  } else if (moved) {
    if (!mouseTimer && hwnd) {
      const timer = SetTimer(hwnd, MOUSE_TIMER_ID, MOUSE_INTERVAL_MS, null);
      mouseTimer = !!timer;
      if (!mouseTimer) flushMouse();
    }
  } else if (flags !== 0) {
    send({ kind: 'activity' });
  }
}

function handleRawInput(lParam, wParam) {
  const background = (wParam & 0xff) === RIM_INPUTSINK;
  const HEADER_SIZE = 24; // RAWINPUTHEADER on Win64
  const buf = Buffer.alloc(128);
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeUInt32LE(buf.length, 0);
  const read = GetRawInputData(lParam, RID_INPUT, buf, sizeBuf, HEADER_SIZE);
  if (read < HEADER_SIZE || read > buf.length) return;

  // 手动按字节偏移解析：koffi 对 RAWINPUT 里嵌套的联合体解码偏移不准。
  // Win64 布局（RAWINPUTHEADER 24 字节）：
  //   header:   dwType(0,4) dwSize(4,4) hDevice(8,8) wParam(16,8)
  //   keyboard: MakeCode(24,2) Flags(26,2) Reserved(28,2) VKey(30,2)
  //   mouse:    usFlags(24,2) [pad 26,2] usButtonFlags(28,2) usButtonData(30,2)
  //             ulRawButtons(32,4) lLastX(36,4) lLastY(40,4) ulExtraInformation(44,4)
  // 注意 lLastX/lLastY 在 36/40，不是 32/36 —— 32 是 ulRawButtons。
  const dwType = buf.readUInt32LE(0);

  if (dwType === RIM_TYPEKEYBOARD) {
    handleKey({
      MakeCode: buf.readUInt16LE(24),
      Flags: buf.readUInt16LE(26),
      VKey: buf.readUInt16LE(30),
    }, background);
  } else if (dwType === RIM_TYPEMOUSE) {
    handleMouse({
      usFlags: buf.readUInt16LE(24),
      buttonFlags: buf.readUInt16LE(28),
      lLastX: buf.readInt32LE(36),
      lLastY: buf.readInt32LE(40),
    });
  }

  if (!background) {
    // 前台 Raw Input 消息必须交给 DefWindowProc 清理。
    DefWindowProcW(hwnd, WM_INPUT, wParam, lParam);
  }
}

// ---- 键盘：WH_KEYBOARD_LL 低级钩子 -------------------------------------
// Raw Input 的键盘设备在无焦点的后台进程里收不到事件（实测：鼠标 668 个 WM_INPUT，
// 键盘 0 个，尽管 RegisterRawInputDevices 返回成功）。改用 WH_KEYBOARD_LL 低级钩子，
// 它不需要焦点，也不依赖注册表里的设备枚举。
const WH_KEYBOARD_LL = 13;
const HC_ACTION = 0;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSKEYUP = 0x0105;
const LLKHF_EXTENDED = 0x01;

const KBDLLHOOKSTRUCT = koffi.struct('KBDLLHOOKSTRUCT', {
  vkCode: 'uint32',
  scanCode: 'uint32',
  flags: 'uint32',
  time: 'uint32',
  dwExtraInfo: 'uint64',
});

const SetWindowsHookExW = user32.func('__stdcall', 'SetWindowsHookExW',
  'void *', ['int', 'void *', 'void *', 'uint']);
const UnhookWindowsHookEx = user32.func('__stdcall', 'UnhookWindowsHookEx', 'int', ['void *']);
const CallNextHookEx = user32.func('__stdcall', 'CallNextHookEx',
  'long', ['void *', 'int', 'uint64', 'long']);

let keyboardHook = null;

function handleLowLevelKey(code, wParam, lParam) {
  if (code === HC_ACTION) {
    const info = koffi.decode(koffi.decode(lParam, 'void *'), KBDLLHOOKSTRUCT);
    const down = wParam === WM_KEYDOWN || wParam === WM_SYSKEYDOWN;
    const up = wParam === WM_KEYUP || wParam === WM_SYSKEYUP;
    if (down || up) {
      // 与 Raw Input 一致：E0/E1 扩展位并入 scancode。
      let scancode = info.scanCode;
      if (info.flags & LLKHF_EXTENDED) scancode |= 0xe000;
      if (scancode === 0xe11d || scancode === 0xe02a) return CallNextHookEx(keyboardHook, code, wParam, lParam);
      const keyCode = info.vkCode === VK_NUMLOCK ? 'NumLock' : SCANCODE_TO_CODE[scancode];
      if (keyCode && !(info.vkCode === VK_SHIFT && FAKE_SHIFT_CODES.has(keyCode))) {
        // 低级钩子看不到前台/后台区别，一律当作 background 转发。
        send({ kind: 'key', code: keyCode, down, background: true });
      }
    }
  }
  return CallNextHookEx(keyboardHook, code, wParam, lParam);
}

const kbHookProto = koffi.proto('__stdcall', 'long', ['int', 'uint64', 'long']);
const kbHookCb = koffi.register(handleLowLevelKey, koffi.pointer(kbHookProto));

// ---- 启动 ---------------------------------------------------------------
// 注意：不能注册自定义窗口类。koffi 生成的回调 trampoline 会让 CreateWindowExW
// 报 ERROR_MOD_NOT_FOUND(126)。改用系统内置的 STATIC 类（这也是一二布布 Rust
// 原版的做法：w!("STATIC")）——它不需要窗口过程，WM_INPUT 在消息循环里自己拦，
// 其余消息交给 DefWindowProcW。
function start() {
  const hInstance = GetModuleHandleW(null);

  // message-only 窗口：不参与焦点与绘制，只用来收 WM_INPUT。
  hwnd = CreateWindowExW(0, 'STATIC', null, 0, 0, 0, 0, 0, HWND_MESSAGE, null, hInstance, null);
  if (!hwnd) {
    send({ kind: 'error', message: `CreateWindowExW failed (error ${GetLastError()})` });
    process.exit(1);
  }

  // 键盘：低级钩子（后台进程收不到 Raw Input 键盘事件）。
  keyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, kbHookCb, hInstance, 0);
  if (!keyboardHook) {
    send({ kind: 'error', message: `SetWindowsHookExW(WH_KEYBOARD_LL) failed (error ${GetLastError()})` });
    process.exit(1);
  }

  // 鼠标：Raw Input。注意逐个注册，不要传数组 —— koffi 传结构体数组时不会按
  // 连续内存布局打包，会让 RegisterRawInputDevices 返回 ERROR_INVALID_PARAMETER(87)。
  const flags = RIDEV_INPUTSINK | RIDEV_DEVNOTIFY;
  const device = {
    usUsagePage: HID_USAGE_PAGE_GENERIC,
    usUsage: HID_USAGE_GENERIC_MOUSE,
    dwFlags: flags,
    hwndTarget: hwnd,
  };
  if (!RegisterRawInputDevices(device, 1, koffi.sizeof(RAWINPUTDEVICE))) {
    send({ kind: 'error', message: `RegisterRawInputDevices failed (error ${GetLastError()})` });
    process.exit(1);
  }

  send({ kind: 'ready' });

  const threadId = GetCurrentThreadId();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (String(chunk).includes('quit')) {
      PostThreadMessageW(threadId, WM_QUIT, 0, 0);
    }
  });
  process.stdin.on('end', () => PostThreadMessageW(threadId, WM_QUIT, 0, 0));

  // 注意：koffi 无法回填结构体 out 参数（MSG 字段全读成 undefined）。
  // 改用 void* 接收 + koffi.decode 手动解码，字段才能正确读出。
  const msgBuf = Buffer.alloc(64);
  for (;;) {
    const result = GetMessageW(msgBuf, null, 0, 0);
    if (result <= 0) break;
    const msg = koffi.decode(msgBuf, MSG);
    switch (msg.message) {
      case WM_INPUT:
        handleRawInput(msg.lParam, msg.wParam);
        break;
      case WM_INPUT_DEVICE_CHANGE:
        if (msg.wParam === GIDC_REMOVAL) {
          resetMouse();
          send({ kind: 'reset' });
        }
        break;
      case WM_TIMER:
        if (msg.wParam === MOUSE_TIMER_ID) flushMouse();
        break;
      default:
        TranslateMessage(msgBuf);
        DispatchMessageW(msgBuf);
        break;
    }
  }

  resetMouse();
  if (keyboardHook) UnhookWindowsHookEx(keyboardHook);
  RegisterRawInputDevices({
    usUsagePage: HID_USAGE_PAGE_GENERIC,
    usUsage: HID_USAGE_GENERIC_MOUSE,
    dwFlags: RIDEV_REMOVE,
    hwndTarget: null,
  }, 1, koffi.sizeof(RAWINPUTDEVICE));
  DestroyWindow(hwnd);
}

try {
  start();
} catch (error) {
  send({ kind: 'error', message: String(error && error.message ? error.message : error) });
  process.exit(1);
}
