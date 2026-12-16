const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktopBridge", {
  request: (action, data) => ipcRenderer.invoke("desktop:bridge", action, data)
});

contextBridge.exposeInMainWorld("desktopSettings", {
  getStartup: () => ipcRenderer.invoke("desktop:startup:get"),
  setStartup: enabled => ipcRenderer.invoke("desktop:startup:set", enabled)
});
