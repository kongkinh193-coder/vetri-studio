const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('vetriDesktop', {
  platform: process.platform,
  isDesktop: true
});
