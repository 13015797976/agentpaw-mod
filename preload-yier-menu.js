'use strict';

// 一二布布右键互动菜单窗口（独立 BrowserWindow）的 preload。
// 直接暴露 window.__TAURI__，让上游原版 petMenu.ts 无需修改即可运行。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__TAURI__', {
  window: {
    getCurrentWindow: () => ({
      listen(event, callback) {
        const channel = 'yier:menu-event:' + event;
        const handler = (_e, payload) => callback({ payload });
        ipcRenderer.on(channel, handler);
        return Promise.resolve(() => ipcRenderer.removeListener(channel, handler));
      },
      startDragging: () => Promise.resolve(),
    }),
  },
  core: {
    invoke(command, args) {
      return ipcRenderer.invoke('yier:menu-invoke', command, args || {});
    },
  },
});
