const { contextBridge, ipcRenderer } = require('electron')

// Deliberately narrow: the diagnostics page has no reason to reach anything in
// the typing API, and the injection test is the one thing here that presses a
// real key — it should be reachable through exactly one named call.
contextBridge.exposeInMainWorld('diag', {
  run: (options) => ipcRenderer.invoke('diag-run', options),
  injectTest: (mode) => ipcRenderer.invoke('diag-inject', mode),
  saveReport: (text) => ipcRenderer.invoke('diag-save', text),
  openLogFolder: () => ipcRenderer.invoke('diag-open-log'),
  close: () => ipcRenderer.invoke('diag-close'),
})
