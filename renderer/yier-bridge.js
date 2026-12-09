'use strict';

// 一二布布渲染层桥接 —— 让 D:\YIERBUBU 打包出来的 yier-pet.js 在打工喵 renderer 里跑起来。
//
// bundle 来自一二布布的 src/main.ts，它只依赖两样东西：
//   1. 一组固定 DOM 元素（#bear-scene / #key-projections / #characters / #pet-key-projection / #press-status）
//   2. window.__TAURI__ —— 提供 get_pet_settings / set_pet_preference / startDragging / listen
//
// 这里用 Electron 侧的能力把这两样补齐，bundle 本身不用改一行。
//
// 输入链路（与一二布布原版一致）：
//   - 键盘：bundle 自己监听 window keydown/keyup，所以只要 pet 窗口有焦点，按键映射就生效
//     （原版 Rust 侧 `if down && !background { return; }` 明确把前台按键交给 DOM）。
//   - 鼠标：全局 Raw Input 由 backend/yier-input.js 采集，经 preload 转发成 pet-input 事件。

(() => {
  const listeners = new Map(); // event -> Set<callback>
  const dragBridge = window.agentpawPet; // preload 暴露的窗口拖拽/设置桥

  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const callback of set) {
      try {
        callback({ payload });
      } catch (error) {
        console.error('[yier-bridge] listener error', event, error);
      }
    }
  }

  // pet 窗口对象：bundle 用它 listen 事件、startDragging 拖动窗口。
  const petWindow = {
    async startDragging() {
      try {
        await dragBridge?.startDragging?.();
      } catch (error) {
        console.error('[yier-bridge] startDragging failed', error);
      }
    },
    async listen(event, callback) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(callback);
      return () => listeners.get(event)?.delete(callback);
    },
  };

  // 设置：一二布布的可调项（角色/缩放/透明度/置顶/投影）由打工喵的设置面板托管。
  // 这里给出合理默认值，并允许外部通过 setPetPreferences 覆盖。
  const preferences = {
    character: '一二',
    scale: 100,
    opacity: 100,
    alwaysOnTop: true,
    keyProjection: true,
    devicesFacePet: false,
  };
  let inputEnabled = true;

  const tauri = {
    window: { getCurrentWindow: () => petWindow },
    core: {
      async invoke(command, args) {
        switch (command) {
          case 'get_pet_settings':
            return {
              preferences: { ...preferences },
              inputEnabled,
              autostart: false,
            };
          case 'set_pet_preference': {
            const { kind, value } = args || {};
            if (kind && Object.prototype.hasOwnProperty.call(preferences, kind)) {
              preferences[kind] = value;
            }
            return null;
          }
          // 桌宠菜单相关命令：打工喵已有自己的右键菜单，这里直接忽略。
          case 'open_pet_menu':
          case 'close_pet_menu':
            return null;
          case 'pet_menu_paused':
            return false;
          default:
            return null;
        }
      },
    },
  };

  window.__TAURI__ = tauri;
  // sprite 路径：bundle 里固定是 `new URL('./assets/x.webp', __YIER_ASSET_BASE__)`。
  // 两个坑：
  //   1. base 必须是绝对 URL —— `new URL(相对, 相对)` 直接抛 Invalid URL，
  //      会让整个 bundle 崩溃（canvas 什么都不画）。
  //   2. base 是"相对谁"的语义，'./assets/x.webp' 会整体接在 base 后面。
  //      所以 base 指到 assets/yier/，实际文件就放在 assets/yier/assets/ 下，
  //      拼出来正好命中。
  window.__YIER_ASSET_BASE__ = new URL('../assets/yier/', document.baseURI).href;

  // ---- 对外 API：供 pet.js / preload 调用 --------------------------------
  window.YierBridge = {
    /** 转发一条全局键鼠动作（来自 backend/yier-input.js）。 */
    pushInput(action) {
      emit('pet-input', action);
    },
    /** 开关输入（打工喵"暂停键鼠响应"用）。 */
    setInputEnabled(enabled) {
      inputEnabled = !!enabled;
      emit('pet-input-enabled', inputEnabled);
    },
    /** 覆盖部分偏好（打工喵设置面板用）。 */
    setPreferences(next) {
      Object.assign(preferences, next || {});
      emit('pet-preferences', { ...preferences });
    },
    getPreferences() {
      return { ...preferences };
    },
    /**
     * 打工喵状态变化。一二布布的空闲节奏是自管理的（自己计时进摸鱼/钓鱼/睡觉），
     * 没有强制接口，所以这里只做一件事：任务活跃时发一条 activity 把它从空闲里唤醒，
     * 其余状态交给它自己的节奏，避免和它的 idle 计时器打架。
     */
    setState(state) {
      if (state === 'sleeping' || state === 'idle') return;
      emit('pet-input', { kind: 'activity' });
    },
    /**
     * 手动播放一个待机互动（设置面板「互动预览」用）。
     * kind: tea | boba | stretch | whistle | makeup | nosePick | sleep | phone | fishing
     * bundle 侧监听 'yier-action'，直接调内部 startIdle。
     */
    trigger(kind) {
      if (typeof kind !== 'string') return false;
      emit('yier-action', { kind });
      return true;
    },
    /** 触发退场动画后退出。 */
    requestExit() {
      emit('pet-exit', null);
    },
  };

  // 加载 bundle。成功后给 #cat 加 .yier-live（CSS 才会放大容器给 canvas 用）；
  // 失败时把兜底 GIF 放回来，避免桌宠消失或被拉变形。
  const script = document.createElement('script');
  script.src = 'yier/yier-pet.js';
  script.onerror = () => {
    console.error('[yier-bridge] yier-pet.js 加载失败');
    window.YierBridge.failed = true;
    window.dispatchEvent(new CustomEvent('yier-ready'));
  };
  script.onload = () => {
    // bundle 加载成功不代表画出来了（内部异常会让 canvas 空白）。
    // 这里只做可用性探测，显示与否由 pet.js 的 syncYierVisibility 按当前角色决定。
    const canvas = document.getElementById('bear-scene');
    let checks = 0;
    const timer = setInterval(() => {
      checks += 1;
      const ready = !!(canvas && canvas.width > 0 && canvas.getContext('2d'));
      if (ready) {
        window.YierBridge.ready = true;
        clearInterval(timer);
        window.dispatchEvent(new CustomEvent('yier-ready'));
        return;
      }
      if (checks > 20) {
        clearInterval(timer);
        console.error('[yier-bridge] canvas 未渲染，一二布布不可用');
        window.YierBridge.failed = true;
        window.dispatchEvent(new CustomEvent('yier-ready'));
      }
    }, 250);
  };
  document.body.appendChild(script);
})();
