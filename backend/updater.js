'use strict';

const fs = require('fs');
const path = require('path');

const RELEASES_URL = 'https://github.com/vista-zhangg/codex-desktop-pet/releases/latest';
const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_START_DELAY_MS = 15 * 1000;

function detectDistribution(app, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return 'unsupported';
  if (!app || !app.isPackaged) return 'development';
  const fileSystem = options.fs || fs;
  const pathApi = options.path || path;
  const executable = options.execPath || process.execPath;
  try {
    const names = fileSystem.readdirSync(pathApi.dirname(executable));
    // electron-builder NSIS always writes this beside the installed app:
    // "Uninstall ${PRODUCT_FILENAME}.exe". The ZIP build has no uninstaller.
    if (names.some((name) => /^Uninstall .+\.exe$/i.test(name))) return 'installer';
  } catch {}
  return 'portable';
}

function errorMessage(error) {
  const text = String(error && (error.message || error) || '').replace(/\s+/g, ' ').trim();
  if (!text) return '检查更新失败，请稍后重试';
  if (/404|latest\.yml|no published versions/i.test(text)) return '更新信息尚未发布，请稍后重试';
  if (/ENOTFOUND|ETIMEDOUT|ECONN|network|internet|net::/i.test(text)) return '无法连接更新服务器，请检查网络后重试';
  return text.slice(0, 180);
}

function createUpdateService(options) {
  // WorkMeow 分发版：自动更新通道整体停用——本包不指向任何发布源，
  // 上游新版本不会把自改覆盖掉。保留原服务接口，设置页会显示
  // 「当前安装方式不支持自动更新」并停用开关。
  const app = options.app;
  const config = options.config;
  const currentVersion = app && typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0';
  const listeners = new Set();

  const state = {
    supported: false,
    mode: 'disabled',
    autoCheck: false,
    currentVersion,
    latestVersion: null,
    phase: 'disabled',
    progress: null,
    checkedAt: null,
    error: null,
    releaseUrl: null,
  };

  function snapshot() { return { ...state }; }
  function publish() {
    const value = snapshot();
    for (const listener of listeners) {
      try { listener(value); } catch {}
    }
    if (typeof options.onState === 'function') {
      try { options.onState(value); } catch {}
    }
    return value;
  }
  async function check() { return snapshot(); }
  async function download() { return snapshot(); }
  function install() { return false; }
  async function openReleasePage() { return false; }
  function setAutoCheck(enabled) {
    state.autoCheck = !!enabled;
    if (config && typeof config.save === 'function') config.save({ autoUpdateEnabled: state.autoCheck });
    publish();
    return snapshot();
  }
  function start() { return publish(); }
  function onState(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { start, snapshot, check, download, install, openReleasePage, setAutoCheck, onState };
}

module.exports = {
  RELEASES_URL,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_START_DELAY_MS,
  detectDistribution,
  errorMessage,
  createUpdateService,
};
