'use strict';

// 一二布布渲染层桥接（适配上游 v0.2.0 / 9ac3e18 纯矢量版）—— 让 D:\YIERBUBU 打包出来的
// yier-pet.js 在打工喵（Electron）renderer 里运行，并打通设置面板的新互动与新功能。
//
// 本桥负责补齐四样东西：
//   1. 新版必需 DOM：#bear-scene / #key-projections / #characters / #pet-key-projection /
//      #press-status（pet.html 已有）+ 新增的 #rest-reminder-acknowledge / #ai-announcement
//      / #pet-keyboard-layout（这里动态创建，避免污染其他角色 DOM）。
//   2. window.__TAURI__：get_pet_settings / set_character_selection / start_pet_dragging /
//      ai_status / listen，并提供新版 PetPreferences 全字段默认值（键盘布局、休息提醒、配饰）。
//   3. 手动互动分发：普通互动转发 'yier-action' 到 bundle 内部钩子；支持 'pref:...' 控制指令
//      （AI 联动开关、键盘布局 87/98/104/108、耳机型号与配色），并持久化到 localStorage。
//   4. AI 状态联动：pushAiState(stats) 把桌宠真实会话状态映射成上游 AiReminders 的
//      pet-ai-status 快照（actionsOnly=true：只演思考/敲代码/举手/庆祝/抓狂，不画重复角标）。

(() => {
  const STORAGE_KEY = 'agentpaw.yier.settings.v1';
  const listeners = new Map(); // event -> Set<callback>
  const dragBridge = window.agentpawPet; // preload 暴露的窗口拖拽桥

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

  function loadSaved() {
    try {
      const raw = window.localStorage && window.localStorage.getItem(STORAGE_KEY);
      const data = raw ? JSON.parse(raw) : null;
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  function saveSaved() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        keyboardLayout: preferences.keyboardLayout,
        aiSync: aiSyncEnabled,
        hp: hpConfig,
        character: preferences.character,
      }));
    } catch {}
  }

  const saved = loadSaved();
  const LAYOUTS = new Set(['87', '98', '104', '108']);
  const HP_MODELS = new Set(['airpodsMax', 'earPods', 'beihaiBear']);

  const preferences = {
    character: saved.character === '布布' ? '布布' : '一二',
    scale: 100,
    opacity: 100,
    alwaysOnTop: true,
    keyProjection: true,
    devicesFacePet: false,
    keyboardLayout: LAYOUTS.has(saved.keyboardLayout) ? saved.keyboardLayout : '87',
    updateMode: 'manual',
    restReminder: { enabled: false, minutes: 30, condition: 'noFishing' },
  };
  let hpConfig = Object.assign({ enabled: false, model: 'airpodsMax', variant: 'silver' }, saved.hp || {});
  if (!HP_MODELS.has(hpConfig.model)) hpConfig.model = 'airpodsMax';
  let aiSyncEnabled = saved.aiSync !== false; // 默认开启 AI 状态联动动作
  let inputEnabled = true;
  let selectionVersion = 1;
  let requestSeq = 1;

  // 角色 ref（与上游 characters/builtin/catalog.ts 对齐）
  function characterRef(character) {
    return {
      packId: 'builtin.yierbubu',
      memberId: character === '布布' ? 'bubu' : 'yier',
    };
  }

  function buildAccessoriesPayload() {
    const isBear = hpConfig.model === 'beihaiBear';
    const acc = {
      'builtin:airpodsMax': {
        enabled: !!hpConfig.enabled,
        model: hpConfig.model,
        variant: isBear ? null : (hpConfig.variant || null),
      },
    };
    if (isBear) {
      acc['builtin:beihaiBear'] = {
        enabled: true,
        model: 'beihaiBear',
        variant: hpConfig.variant || 'bear-pink',
      };
    }
    return acc;
  }

  function buildPreferencesPayload() {
    return {
      character: preferences.character,
      scale: preferences.scale,
      opacity: preferences.opacity,
      alwaysOnTop: preferences.alwaysOnTop,
      keyProjection: preferences.keyProjection,
      devicesFacePet: preferences.devicesFacePet,
      keyboardLayout: preferences.keyboardLayout,
      updateMode: preferences.updateMode,
      headphones: !!hpConfig.enabled,
      accessories: buildAccessoriesPayload(),
      restReminder: Object.assign({}, preferences.restReminder),
    };
  }

  // ---- AI 状态联动（对接上游 AiReminders） --------------------------------
  // 只播动作不画气泡（actionsOnly: true），避免与打工喵自身胶囊/气泡重复，
  // 也避免借用 codex/claude 计数桶时显示错误的工具名。
  const AI_PREFS = Object.freeze({
    codex: true,
    claude: false,
    reactions: true,
    team: false,
    actionsOnly: true,
    actions: Object.freeze({
      start: 'aiThink',       // 开始思考需求
      typing: 'aiType',       // 编辑/写代码
      command: 'aiType',      // 执行命令/持续工作
      testing: 'aiType',
      attention: 'aiRaise',   // 举手提醒：等你授权/回复
      end: 'aiCelebrate',
      passed: 'aiCelebrate',  // 庆祝：本轮完成
      failed: 'aiCrazy',      // 抓狂：报错/异常
    }),
  });
  let aiRevision = 1;
  let aiSnapshot = {
    revision: aiRevision,
    preferences: AI_PREFS,
    codex: { active: 0, pending: 0 },
    claude: { active: 0, pending: 0 },
    notice: null,
  };
  let prevAiMetrics = { busy: 0, pending: 0, error: 0, doneIds: new Set() };
  let lastWorkNoticeAt = 0;

  function pushAiState(stats) {
    const sessions = (stats && Array.isArray(stats.sessions) ? stats.sessions : [])
      .filter((s) => s && !s.headless && s.state !== 'sleeping');
    let busy = 0;
    let pending = 0;
    let error = 0;
    const doneIds = new Set();
    for (const s of sessions) {
      if (s.state === 'working' || s.state === 'juggling' || s.state === 'sweeping' || s.state === 'thinking') busy++;
      else if (s.state === 'waiting' || s.state === 'needsinput') pending++;
      else if (s.state === 'error') error++;
      if (s.state === 'idle' && s.badge === 'done' && (Number(s.idleMs) || 0) < 20000) {
        doneIds.add(String(s.sessionId || '') + ':' + String(s.updatedAt || ''));
      }
    }

    let notice = null;
    if (aiSyncEnabled) {
      if (error > prevAiMetrics.error) {
        notice = { tool: 'codex', kind: 'failed' };
      } else if (pending > prevAiMetrics.pending) {
        notice = { tool: 'codex', kind: 'attention' };
      } else if (busy > 0 && prevAiMetrics.busy === 0 && pending === 0) {
        notice = { tool: 'codex', kind: 'start' };
      } else if (prevAiMetrics.busy > 0 && busy === 0 && pending === 0 && error === 0) {
        // 整批任务都结束了 → 庆祝
        notice = { tool: 'codex', kind: 'passed' };
      } else if (busy > 0 && pending === 0 && performance.now() - lastWorkNoticeAt > 20000) {
        // 持续干活中每 20s 鼓励一次敲代码动作（上游另有 8s 冷却与打字不打扰判断）
        notice = { tool: 'codex', kind: 'command' };
      }
      if (notice && (notice.kind === 'command' || notice.kind === 'start')) {
        lastWorkNoticeAt = performance.now();
      }
    }

    prevAiMetrics = { busy, pending, error, doneIds };

    const countChanged = aiSnapshot.codex.active !== busy || aiSnapshot.codex.pending !== pending;
    if (!notice && !countChanged) return;

    aiRevision += 1;
    aiSnapshot = {
      revision: aiRevision,
      preferences: Object.assign({}, AI_PREFS, { reactions: !!aiSyncEnabled }),
      codex: { active: busy, pending },
      claude: { active: 0, pending: 0 },
      notice: aiSyncEnabled ? notice : null,
    };
    emit('pet-ai-status', aiSnapshot);
    // notice 是一次性事件，发出后立即消费掉，后续快照绝不重播同一 notice
    aiSnapshot = Object.assign({}, aiSnapshot, { notice: null });
  }

  // ---- 补齐新版必需 DOM ---------------------------------------------------
  function ensureDom() {
    const stage = document.getElementById('yier-stage');
    if (stage && !document.getElementById('rest-reminder-acknowledge')) {
      const btn = document.createElement('button');
      btn.id = 'rest-reminder-acknowledge';
      btn.type = 'button';
      btn.hidden = true;
      btn.setAttribute('aria-label', '我知道了，继续工作');
      stage.appendChild(btn);
    }
    if (!document.getElementById('ai-announcement')) {
      const live = document.createElement('div');
      live.id = 'ai-announcement';
      live.className = 'visually-hidden';
      live.setAttribute('aria-live', 'polite');
      live.setAttribute('role', 'status');
      document.body.appendChild(live);
    }
    const header = document.querySelector('#characters') && document.getElementById('characters').closest('header');
    if (header && !document.getElementById('pet-keyboard-layout')) {
      const sel = document.createElement('select');
      sel.id = 'pet-keyboard-layout';
      for (const v of ['87', '98', '104', '108']) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = v;
        sel.appendChild(opt);
      }
      sel.value = preferences.keyboardLayout;
      header.appendChild(sel);
    }
  }

  ensureDom();

  // pet 窗口对象：bundle 用它 listen 事件。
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

  const tauri = {
    window: { getCurrentWindow: () => petWindow },
    core: {
      async invoke(command, args) {
        switch (command) {
          case 'get_pet_settings':
            return {
              appVersion: '0.2.0',
              musicAvailable: false, // 原生音乐律动依赖 Rust 音频采集，Electron 桥不开启
              preferences: buildPreferencesPayload(),
              characterSelection: characterRef(preferences.character),
              selectionVersion,
              inputEnabled,
              autostart: false,
              // 刻意不返回 lowPowerMode / preferences.powerSaving：
              // 上游一旦见到它们会进入低功耗节流模式并禁用 AI 反应动作。
            };
          case 'set_pet_preference': {
            const { kind, value } = args || {};
            if (kind && Object.prototype.hasOwnProperty.call(preferences, kind)) {
              preferences[kind] = value;
            }
            emit('pet-preferences', buildPreferencesPayload());
            return null;
          }
          case 'set_character_selection': {
            const selection = (args && args.selection) || characterRef(preferences.character);
            preferences.character = selection.memberId === 'bubu' ? '布布' : '一二';
            selectionVersion += 1;
            saveSaved();
            emit('pet-character-selection', { selection, version: selectionVersion });
            return { selection, version: selectionVersion };
          }
          case 'start_pet_dragging':
            // 窗口拖拽由 AgentPaw pet.js 的 attachDrag + setWinPos 负责，这里不重复触发原生拖动
            return null;
          case 'ai_status':
            // 初始快照不携带一次性 notice，避免重开时重播旧动作
            return Object.assign({}, aiSnapshot, { notice: null });
          case 'open_pet_menu': {
            // 弹出一二布布官方互动菜单（独立菜单窗口，不受桌宠尺寸裁剪）
            try {
              if (window.pet && typeof window.pet.triggerYierAction === 'function') {
                await window.pet.triggerYierAction('menu:openYierMenu');
              }
            } catch (error) {
              console.error('[yier-bridge] openYierMenu failed', error);
            }
            return null;
          }
          case 'close_pet_menu':
            return null;
          case 'confirm_pet_exit':
          case 'set_music_monitor':
          case 'present_pet_frame':
            return null;
          default:
            return null;
        }
      },
    },
  };

  window.__TAURI__ = tauri;
  window.__YIER_ASSET_BASE__ = new URL('../assets/yier/', document.baseURI).href;

  function applyPrefCommand(kind) {
    if (kind === 'pref:inputPaused:1' || kind === 'pref:inputPaused:0') {
      inputEnabled = kind !== 'pref:inputPaused:1';
      emit('pet-input-enabled', inputEnabled);
      return true;
    }
    if (kind === 'pref:aiSync:on' || kind === 'pref:aiSync:off') {
      aiSyncEnabled = kind === 'pref:aiSync:on';
      saveSaved();
      // 立即广播一次开关变化，关闭时让 reminders 清理残留动作
      aiRevision += 1;
      emit('pet-ai-status', {
        revision: aiRevision,
        preferences: Object.assign({}, AI_PREFS, { reactions: aiSyncEnabled }),
        codex: { active: aiSyncEnabled ? prevAiMetrics.busy : 0, pending: aiSyncEnabled ? prevAiMetrics.pending : 0 },
        claude: { active: 0, pending: 0 },
        notice: null,
      });
      return true;
    }
    if (kind.startsWith('pref:layout:')) {
      const layout = kind.slice('pref:layout:'.length);
      if (!LAYOUTS.has(layout)) return false;
      preferences.keyboardLayout = layout;
      saveSaved();
      emit('pet-preferences', buildPreferencesPayload());
      return true;
    }
    if (kind === 'pref:hp:off') {
      hpConfig.enabled = false;
      saveSaved();
      emit('pet-preferences', buildPreferencesPayload());
      return true;
    }
    if (kind.startsWith('pref:hp:on:')) {
      const parts = kind.slice('pref:hp:on:'.length).split(':');
      const model = HP_MODELS.has(parts[0]) ? parts[0] : 'airpodsMax';
      hpConfig.enabled = true;
      hpConfig.model = model;
      if (parts[1]) hpConfig.variant = parts[1];
      saveSaved();
      emit('pet-preferences', buildPreferencesPayload());
      return true;
    }
    return false;
  }

  // ---- 对外 API：供 pet.js / settings.js 调用 -----------------------------
  window.YierBridge = {
    pushInput(action) {
      emit('pet-input', action);
    },
    setInputEnabled(enabled) {
      inputEnabled = !!enabled;
      emit('pet-input-enabled', inputEnabled);
    },
    setPreferences(next) {
      const prevChar = preferences.character;
      Object.assign(preferences, next || {});
      emit('pet-preferences', buildPreferencesPayload());
      if (next && typeof next.character === 'string'
        && (next.character === '一二' || next.character === '布布')
        && next.character !== prevChar) {
        // 上游 v0.2 角色切换走 activation 协调器（带官方交接过场动画）
        requestSeq += 1;
        emit('pet-activate-selection', {
          selection: characterRef(next.character),
          requestSeq,
        });
      }
    },
    getPreferences() {
      return Object.assign({}, preferences);
    },
    setState(state) {
      if (state === 'sleeping' || state === 'idle') return;
      emit('pet-input', { kind: 'activity' });
    },
    pushAiState,
    getAiSyncEnabled: () => aiSyncEnabled,
    getHeadphoneConfig: () => Object.assign({}, hpConfig),
    /**
     * 触发互动或偏好控制：
     *  - 普通互动 kind（tea/boba/cola/noodle/drumstick/cookie/cheekRub/headStack/...）→ bundle 钩子
     *  - AI 反应预览（aiThink/aiType/aiRaise/aiCelebrate/aiCrazy）→ bundle 钩子
     *  - 控制指令 pref:aiSync:on|off、pref:layout:87|98|104|108、pref:hp:off、pref:hp:on:model:variant
     */
    trigger(kind) {
      if (typeof kind !== 'string') return false;
      if (kind.startsWith('pref:')) return applyPrefCommand(kind);
      emit('yier-action', { kind });
      return true;
    },
    requestExit() {
      emit('pet-exit', null);
    },
  };

  // 加载 bundle。
  const script = document.createElement('script');
  script.src = 'yier/yier-pet.js';
  script.onerror = () => {
    console.error('[yier-bridge] yier-pet.js 加载失败');
    window.YierBridge.failed = true;
    window.dispatchEvent(new CustomEvent('yier-ready'));
  };
  script.onload = () => {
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
