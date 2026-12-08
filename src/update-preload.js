import { contextBridge, ipcRenderer } from "electron";

const token = new URLSearchParams(window.location.search).get("t") ?? "";
contextBridge.exposeInMainWorld("updateNotice", {
  onState: (fn) => {
    if (typeof fn !== "function") return;
    ipcRenderer.on(`update-notice:state:${token}`, (_e, s) => fn(s));
  },
  restart: () => ipcRenderer.send(`update-notice:restart:${token}`),
  later: () => ipcRenderer.send(`update-notice:later:${token}`),
  size: (w, h) => ipcRenderer.send(`update-notice:size:${token}`, { w, h }),
});
