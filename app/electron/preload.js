const { contextBridge, ipcRenderer } = require('electron')

const CHANNELS = [
  'typing-started',
  'typing-progress',
  'typing-done',
  'typing-stopped',
  'typing-paused',
  'typing-resumed',
  'typing-error',
  'window-changed',
]

contextBridge.exposeInMainWorld('autoTyper', {
  startTyping: (opts) => ipcRenderer.invoke('start-typing', opts),
  stopTyping: () => ipcRenderer.invoke('stop-typing'),
  pauseTyping: () => ipcRenderer.invoke('pause-typing'),
  resumeTyping: () => ipcRenderer.invoke('resume-typing'),
  minimize: () => ipcRenderer.invoke('win-minimize'),
  hide: () => ipcRenderer.invoke('win-hide'),
  close: () => ipcRenderer.invoke('win-close'),
  version: () => ipcRenderer.invoke('app-version'),
  planDuration: (payload) => ipcRenderer.invoke('plan-duration', payload),
  // Invisible characters the run would remove, reported before it starts.
  inspectText: (payload) => ipcRenderer.invoke('inspect-text', payload),
  setWindowOptions: (opts) => ipcRenderer.invoke('window-options', opts),
  engineLimits: () => ipcRenderer.invoke('engine-limits'),

  // Typing model. The renderer asks the engine rather than keeping its own
  // copy, so the UI can never describe a typist the planner would not produce.
  modelStyles: () => ipcRenderer.invoke('model-styles'),
  modelPersonal: () => ipcRenderer.invoke('model-personal'),
  modelPreview: (opts) => ipcRenderer.invoke('model-preview', opts),
  modelCalibrate: (sample) => ipcRenderer.invoke('model-calibrate', sample),
  modelForget: () => ipcRenderer.invoke('model-forget'),

  onStarted: (cb) => ipcRenderer.on('typing-started', (_, d) => cb(d)),
  onProgress: (cb) => ipcRenderer.on('typing-progress', (_, d) => cb(d)),
  onDone: (cb) => ipcRenderer.on('typing-done', (_, d) => cb(d)),
  onStopped: (cb) => ipcRenderer.on('typing-stopped', (_, d) => cb(d)),
  onPaused: (cb) => ipcRenderer.on('typing-paused', (_, d) => cb(d)),
  onResumed: (cb) => ipcRenderer.on('typing-resumed', (_, d) => cb(d)),
  onError: (cb) => ipcRenderer.on('typing-error', (_, d) => cb(d)),
  onWindowChanged: (cb) => ipcRenderer.on('window-changed', (_, d) => cb(d)),

  removeAllListeners: () => CHANNELS.forEach((ch) => ipcRenderer.removeAllListeners(ch)),
})
