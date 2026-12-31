const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('storeDzDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
}));
