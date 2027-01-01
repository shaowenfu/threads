const {contextBridge, ipcRenderer} = require('electron')

// Only the focused workbench can request a confirmation. Never accept a URL,
// pass through generic IPC, or expose the one-use link to page code.
contextBridge.exposeInMainWorld('threadsDesktop', {
  async beginLogin(profileId) {
    if (!navigator.userActivation.isActive || !document.hasFocus() || window !== window.top ||
        (profileId !== undefined && (typeof profileId !== 'string' || profileId.length !== 36))) return 'blocked'
    return ipcRenderer.invoke('threads:begin-login', profileId)
  }
})
