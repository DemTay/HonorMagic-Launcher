const remoteMain = require('@electron/remote/main')
remoteMain.initialize()

// Requirements
const { app, BrowserWindow, ipcMain, Menu, shell } = require('electron')
const autoUpdater                       = require('electron-updater').autoUpdater
const ejse                              = require('ejs-electron')
const isDev                             = require('./app/assets/js/isdev')
const path                              = require('path')
const { existsSync }                    = require('fs')
const semver                            = require('semver')
const { pathToFileURL }                 = require('url')
const { AZURE_CLIENT_ID, MSFT_OPCODE, MSFT_REPLY_TYPE, MSFT_ERROR, SHELL_OPCODE } = require('./app/assets/js/ipcconstants')
const LangLoader                        = require('./app/assets/js/langloader')

// Setup Lang
LangLoader.setupLanguage()

let autoUpdateSender
let manualUpdateDownload

function notifyAutoUpdate(status, info){
    if (autoUpdateSender && !autoUpdateSender.isDestroyed()) {
        autoUpdateSender.send('autoUpdateNotification', status, info)
    }
}

// Setup auto updater.
function initAutoUpdater(event, data) {
    const firstInit = !autoUpdateSender
    autoUpdateSender = event.sender

    if(data){
        autoUpdater.allowPrerelease = true
    } else {
        // Defaults to true if application version contains prerelease components (e.g. 0.12.1-alpha.1)
        // autoUpdater.allowPrerelease = true
    }
    
    // Directory builds do not include electron-builder's installer update configuration.
    const hasUpdateConfig = existsSync(path.join(process.resourcesPath, 'app-update.yml'))
    manualUpdateDownload = process.platform === 'darwin' || (!isDev && !hasUpdateConfig)
    if (!isDev && !hasUpdateConfig) {
        autoUpdater.setFeedURL({ provider: 'github', owner: 'DemTay', repo: 'HonorMagic-Launcher' })
    }
    if(isDev){
        autoUpdater.updateConfigPath = path.join(__dirname, 'dev-app-update.yml')
    }
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    if (!firstInit) return

    autoUpdater.on('update-available', (info) => {
        notifyAutoUpdate('update-available', {
            ...info,
            downloadPage: manualUpdateDownload ? 'https://github.com/DemTay/HonorMagic-Launcher/releases' : null
        })
    })
    autoUpdater.on('download-progress', ({ percent }) => {
        notifyAutoUpdate('download-progress', percent)
    })
    autoUpdater.on('update-downloaded', (info) => {
        notifyAutoUpdate('update-downloaded', info)
    })
    autoUpdater.on('update-not-available', () => {
        notifyAutoUpdate('update-not-available')
    })
}

// Open channel to listen for update actions.
ipcMain.on('autoUpdateAction', async (event, arg, data) => {
    switch(arg){
        case 'initAutoUpdater':
            console.log('Initializing auto updater.')
            initAutoUpdater(event, data)
            event.sender.send('autoUpdateNotification', 'ready')
            break
        case 'checkForUpdate':
            try {
                const result = await autoUpdater.checkForUpdates()
                if (result == null) {
                    notifyAutoUpdate('realerror')
                }
            } catch (error) {
                notifyAutoUpdate('realerror', { code: error.code, message: error.message })
            }
            break
        case 'downloadUpdate':
            if (manualUpdateDownload) break
            try {
                await autoUpdater.downloadUpdate()
            } catch (error) {
                notifyAutoUpdate('update-download-error', { code: error.code, message: error.message })
            }
            break
        case 'allowPrereleaseChange':
            if(!data){
                const preRelComp = semver.prerelease(app.getVersion())
                if(preRelComp != null && preRelComp.length > 0){
                    autoUpdater.allowPrerelease = true
                } else {
                    autoUpdater.allowPrerelease = data
                }
            } else {
                autoUpdater.allowPrerelease = data
            }
            break
        case 'installUpdateNow':
            autoUpdater.quitAndInstall()
            break
        default:
            console.log('Unknown argument', arg)
            break
    }
})
// Redirect distribution index event from preloader to renderer.
ipcMain.on('distributionIndexDone', (event, res) => {
    event.sender.send('distributionIndexDone', res)
})

// Handle trash item.
ipcMain.handle(SHELL_OPCODE.TRASH_ITEM, async (event, ...args) => {
    try {
        await shell.trashItem(args[0])
        return {
            result: true
        }
    } catch(error) {
        return {
            result: false,
            error: error
        }
    }
})

// Disable hardware acceleration.
// https://electronjs.org/docs/tutorial/offscreen-rendering
app.disableHardwareAcceleration()


const MSFT_REDIRECT_URI = new URL('https://login.microsoftonline.com/common/oauth2/nativeclient')
// The Microsoft popup and logout share cookies. The launcher saves the account separately.
const MSFT_SESSION_PARTITION = 'microsoft-auth'

// Microsoft Auth Login
let msftAuthWindow
ipcMain.on(MSFT_OPCODE.OPEN_LOGIN, (ipcEvent, viewOnSuccess, viewOnClose) => {
    if (msftAuthWindow) {
        ipcEvent.reply(MSFT_OPCODE.REPLY_LOGIN, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.ALREADY_OPEN, viewOnClose)
        return
    }

    let finished = false
    const authWindow = new BrowserWindow({
        title: LangLoader.queryJS('index.microsoftLoginTitle'),
        backgroundColor: '#222222',
        width: 520,
        height: 600,
        frame: true,
        icon: getPlatformIcon('SealCircle'),
        webPreferences: { partition: MSFT_SESSION_PARTITION }
    })
    msftAuthWindow = authWindow

    authWindow.on('closed', () => {
        msftAuthWindow = undefined
        if (!finished) {
            ipcEvent.reply(MSFT_OPCODE.REPLY_LOGIN, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.NOT_FINISHED, viewOnClose)
        }
    })

    function failLogin(httpStatus) {
        if (finished || authWindow.isDestroyed()) return

        finished = true
        ipcEvent.reply(MSFT_OPCODE.REPLY_LOGIN, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.LOAD_FAILED, viewOnClose, httpStatus)
        authWindow.close()
    }

    function handleCallback(event, uri) {
        const url = new URL(uri)
        if (url.origin !== MSFT_REDIRECT_URI.origin || url.pathname !== MSFT_REDIRECT_URI.pathname) {
            return false
        }

        event?.preventDefault()
        if (finished) return true

        const { code, error, error_description } = Object.fromEntries(url.searchParams)
        if (!code && !error) {
            failLogin()
            return true
        }

        finished = true
        ipcEvent.reply(MSFT_OPCODE.REPLY_LOGIN, MSFT_REPLY_TYPE.SUCCESS, { code, error, error_description }, viewOnSuccess, viewOnClose)
        authWindow.close()
        return true
    }

    authWindow.webContents.on('will-navigate', (event) => {
        handleCallback(event, event.url)
    })
    authWindow.webContents.on('will-redirect', (event) => {
        if (event.isMainFrame) handleCallback(event, event.url)
    })
    authWindow.webContents.on('did-navigate', (_, uri, httpStatus) => {
        if (!handleCallback(null, uri) && httpStatus >= 400) failLogin(httpStatus)
    })
    authWindow.webContents.on('did-fail-load', (_, errorCode, _description, _uri, isMainFrame) => {
        // Chromium reports ERR_ABORTED when a navigation is intentionally cancelled.
        if (isMainFrame && errorCode !== -3) failLogin()
    })

    const authorizeUrl = new URL('https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize')
    authorizeUrl.search = new URLSearchParams({
        prompt: 'select_account',
        client_id: AZURE_CLIENT_ID,
        response_type: 'code',
        response_mode: 'query',
        scope: 'XboxLive.signin offline_access',
        redirect_uri: MSFT_REDIRECT_URI.href
    })
    authWindow.removeMenu()
    authWindow.loadURL(authorizeUrl.href).catch((error) => {
        if (error.code !== 'ERR_ABORTED') failLogin()
    })
})

// Microsoft Auth Logout
let msftLogoutWindow
let msftLogoutSuccess
let msftLogoutSuccessSent
ipcMain.on(MSFT_OPCODE.OPEN_LOGOUT, (ipcEvent, uuid, isLastAccount) => {
    if (msftLogoutWindow) {
        ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.ALREADY_OPEN)
        return
    }

    msftLogoutSuccess = false
    msftLogoutSuccessSent = false
    msftLogoutWindow = new BrowserWindow({
        title: LangLoader.queryJS('index.microsoftLogoutTitle'),
        backgroundColor: '#222222',
        width: 520,
        height: 600,
        frame: true,
        icon: getPlatformIcon('SealCircle'),
        webPreferences: { partition: MSFT_SESSION_PARTITION }
    })

    msftLogoutWindow.on('closed', () => {
        msftLogoutWindow = undefined
    })

    msftLogoutWindow.on('close', () => {
        if(!msftLogoutSuccess) {
            ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.NOT_FINISHED)
        } else if(!msftLogoutSuccessSent) {
            msftLogoutSuccessSent = true
            ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.SUCCESS, uuid, isLastAccount)
        }
    })
    
    msftLogoutWindow.webContents.on('did-navigate', (_, uri) => {
        if(uri.startsWith('https://login.microsoftonline.com/common/oauth2/v2.0/logoutsession')) {
            msftLogoutSuccess = true
            setTimeout(() => {
                if(!msftLogoutSuccessSent) {
                    msftLogoutSuccessSent = true
                    ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.SUCCESS, uuid, isLastAccount)
                }

                if(msftLogoutWindow) {
                    msftLogoutWindow.close()
                    msftLogoutWindow = null
                }
            }, 5000)
        }
    })
    
    msftLogoutWindow.removeMenu()
    msftLogoutWindow.loadURL('https://login.microsoftonline.com/common/oauth2/v2.0/logout')
})

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically when the JavaScript object is garbage collected.
let win
const launcherBackgrounds = ['grande-salle.webp', 'bibliotheque.webp', 'cour.webp']
const launcherBackground = launcherBackgrounds[Math.floor(Math.random() * launcherBackgrounds.length)]

function createWindow() {

    win = new BrowserWindow({
        width: 980,
        height: 552,
        minWidth: 720,
        minHeight: 406,
        icon: getPlatformIcon('SealCircle'),
        frame: false,
        webPreferences: {
            preload: path.join(__dirname, 'app', 'assets', 'js', 'preloader.js'),
            nodeIntegration: true,
            contextIsolation: false
        },
        backgroundColor: '#171614'
    })
    remoteMain.enable(win.webContents)

    const data = {
        launcherVersion: app.getVersion(),
        launcherBackground,
        lang: (str, placeHolders) => LangLoader.queryEJS(str, placeHolders)
    }
    Object.entries(data).forEach(([key, val]) => ejse.data(key, val))

    win.loadURL(pathToFileURL(path.join(__dirname, 'app', 'app.ejs')).toString())

    /*win.once('ready-to-show', () => {
        win.show()
    })*/

    win.removeMenu()

    win.resizable = true

    win.on('closed', () => {
        win = null
    })
}

function createMenu() {
    
    if(process.platform === 'darwin') {

        // Extend default included application menu to continue support for quit keyboard shortcut
        let applicationSubMenu = {
            label: 'Application',
            submenu: [{
                label: 'About Application',
                selector: 'orderFrontStandardAboutPanel:'
            }, {
                type: 'separator'
            }, {
                label: 'Quit',
                accelerator: 'Command+Q',
                click: () => {
                    app.quit()
                }
            }]
        }

        // New edit menu adds support for text-editing keyboard shortcuts
        let editSubMenu = {
            label: 'Edit',
            submenu: [{
                label: 'Undo',
                accelerator: 'CmdOrCtrl+Z',
                selector: 'undo:'
            }, {
                label: 'Redo',
                accelerator: 'Shift+CmdOrCtrl+Z',
                selector: 'redo:'
            }, {
                type: 'separator'
            }, {
                label: 'Cut',
                accelerator: 'CmdOrCtrl+X',
                selector: 'cut:'
            }, {
                label: 'Copy',
                accelerator: 'CmdOrCtrl+C',
                selector: 'copy:'
            }, {
                label: 'Paste',
                accelerator: 'CmdOrCtrl+V',
                selector: 'paste:'
            }, {
                label: 'Select All',
                accelerator: 'CmdOrCtrl+A',
                selector: 'selectAll:'
            }]
        }

        // Bundle submenus into a single template and build a menu object with it
        let menuTemplate = [applicationSubMenu, editSubMenu]
        let menuObject = Menu.buildFromTemplate(menuTemplate)

        // Assign it to the application
        Menu.setApplicationMenu(menuObject)

    }

}

function getPlatformIcon(filename){
    let ext
    switch(process.platform) {
        case 'win32':
            ext = 'ico'
            break
        case 'darwin':
        case 'linux':
        default:
            ext = 'png'
            break
    }

    return path.join(__dirname, 'app', 'assets', 'images', `${filename}.${ext}`)
}

if (!app.requestSingleInstanceLock()) {
    app.quit()
} else {
    app.on('ready', createWindow)
    app.on('second-instance', () => {
        if (!win) return
        if (win.isMinimized()) win.restore()
        win.focus()
    })
}
app.on('ready', createMenu)

app.on('window-all-closed', () => {
    // On macOS it is common for applications and their menu bar
    // to stay active until the user quits explicitly with Cmd + Q
    if (process.platform !== 'darwin') {
        app.quit()
    }
})

app.on('activate', () => {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (win === null) {
        createWindow()
    }
})
