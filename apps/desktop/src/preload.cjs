const {contextBridge, ipcRenderer} = require('electron')
const isLanguage = value => value === 'zh-CN' || value === 'en'
const languageArg = process.argv.find(arg => arg.startsWith('--threads-language='))
const language = languageArg?.slice('--threads-language='.length)

// Only the focused workbench can request a confirmation. Never accept a URL,
// pass through generic IPC, or expose the one-use link to page code.
contextBridge.exposeInMainWorld('threadsDesktop', {
  language: isLanguage(language) ? language : 'zh-CN',
  rememberLanguage(value) {
    if (window === window.top && isLanguage(value)) ipcRenderer.send('threads:remember-language', value)
  },
  reloadForLanguage(value) {
    if (window === window.top && isLanguage(value)) ipcRenderer.send('threads:remember-language', value, true)
  },
  onLanguageRequested(handler) {
    if (window !== window.top || typeof handler !== 'function') return
    ipcRenderer.on('threads:request-language', (_event, value) => {
      if (isLanguage(value)) handler(value)
    })
  },
  async beginLogin(profileId) {
    if (!navigator.userActivation.isActive || !document.hasFocus() || window !== window.top ||
        (profileId !== undefined && (typeof profileId !== 'string' || profileId.length !== 36))) return 'blocked'
    return ipcRenderer.invoke('threads:begin-login', profileId)
  }
})
