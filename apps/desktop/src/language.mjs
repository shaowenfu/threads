const translations = {
  '界面语言': 'Interface language',
  '编辑': 'Edit',
  '撤销': 'Undo',
  '重做': 'Redo',
  '剪切': 'Cut',
  '复制': 'Copy',
  '粘贴': 'Paste',
  '全选': 'Select All',
  '内置服务': 'Built-in service',
  '已连接': 'Connected',
  '已断开，请恢复原工作台': 'Disconnected. Restore the original workbench',
  '在系统浏览器中登录 ChatGPT？': 'Sign in to ChatGPT in your system browser?',
  '仅打开 {0} 的一次性登录入口。请在浏览器中核对账号并完成授权。': 'Opens the one-time sign-in page for {0}. Check your account and complete authorization in the browser.',
  '取消': 'Cancel',
  '继续登录': 'Continue',
  '请在系统浏览器中登录 ChatGPT': 'Sign in to ChatGPT in your system browser',
  '访问 {0}，在同一个工作台中完成登录，然后返回桌面版继续。桌面版不会打开外部页面。': 'Visit {0} and sign in to the same workbench in your browser, then return to the desktop app. The desktop app does not open external pages.',
  '未连接到 Threads': 'Could not connect to Threads',
  '重试': 'Retry',
  '退出': 'Quit',
  'Threads 内置服务已退出': 'The built-in Threads service stopped',
  '请先复制未发送的草稿，再关闭并重新打开桌面版。': 'Copy any unsent drafts, then close and reopen the desktop app.',
  'Threads 启动失败': 'Threads could not start',
  '请检查 THREADS_DESKTOP_PORT 和本机工作台版本。': 'Check THREADS_DESKTOP_PORT and the installed workbench version.',
  'THREADS_DESKTOP_PORT 无效。': 'Invalid THREADS_DESKTOP_PORT.',
  '{0} 未通过 Threads 协议检查。请核对端口和工作台版本后重试。': '{0} failed the Threads protocol check. Check the port and workbench version, then retry.',
  '在 WSL 的 Ubuntu 主目录解压同版本 Linux 包，在该目录运行以下命令。\n{0}\n\n保持终端打开。看到 {1} 后点击「重试」。':
    'Extract the matching Linux package in your Ubuntu home folder in WSL. In that folder, run this command.\n{0}\n\nKeep the terminal open. Select Retry when {1} appears.',
  '请核对工作台目录和端口。若服务已在其他端口运行，请设置 THREADS_DESKTOP_PORT。':
    'Check the workbench folder and port. If the service runs on another port, set THREADS_DESKTOP_PORT.',
  '无法启动内置服务。请核对端口、工作台目录权限和数据库。':
    'Could not start the built-in service. Check the port, workbench folder permissions, and database.'
}

export const isLanguage = value => value === 'zh-CN' || value === 'en'

export function desktopText(language, message, ...values) {
  const pattern = language === 'en' && Object.hasOwn(translations, message) ? translations[message] : message
  return pattern.replace(/\{(\d+)\}/gu, (token, index) => Number(index) < values.length ? String(values[index]) : token)
}

export function desktopMenus(language, requestLanguage) {
  const text = message => desktopText(language, message)
  return [
    {label: text('编辑'), submenu: [
      {label: text('撤销'), role: 'undo'}, {label: text('重做'), role: 'redo'}, {type: 'separator'},
      {label: text('剪切'), role: 'cut'}, {label: text('复制'), role: 'copy'},
      {label: text('粘贴'), role: 'paste'}, {label: text('全选'), role: 'selectAll'}
    ]},
    {label: text('界面语言'), submenu: [['zh-CN', '简体中文'], ['en', 'English']].map(([value, label]) => ({
      label, type: 'checkbox', checked: language === value, click: () => requestLanguage(value)
    }))}
  ]
}
