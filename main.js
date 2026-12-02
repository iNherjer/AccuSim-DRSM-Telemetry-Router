'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray
} = require('electron');
const { autoUpdater } = require('electron-updater');
const { BridgeConfigStore } = require('./lib/config-store');
const {
  BUILTIN_SOURCES,
  GROUP_LABELS,
  MOTION_MIX_PROFILES,
  OPERATION_COMPATIBILITY,
  OPERATIONS,
  OUTPUTS,
  SAFE_OPERATION_COMPATIBILITY,
  SAFE_SOURCE_IDS,
  TURBULENCE_PRESETS,
  TURBULENCE_LATERAL_WIND_SOURCE_IDS,
  TURBULENCE_SOURCE_IDS,
  TURBULENCE_WIND_SOURCE_IDS,
  UNIT_DEFINITIONS,
  buildDefaultConfig
} = require('./lib/catalog');
const { allSources } = require('./lib/router-core');
const { MIXER_FILTERS } = require('./lib/signal-filter');
const { TRANSLATIONS, translate } = require('./lib/i18n');
const { TelemetryRuntime } = require('./lib/telemetry-runtime');
const { OUTPUT_PROTOCOLS } = require('./lib/output-protocol');
const { writeDefinition } = require('./lib/simhub-integration');
const { UpdateController } = require('./lib/update-controller');
const { shouldBroadcastToWindow } = require('./lib/window-visibility');
const {
  BridgeControlServer,
  CONTROL_PROTOCOL_VERSION,
  compactRuntimeState
} = require('./lib/control-channel');
const { parseLaunchOptions, secondInstanceAction } = require('./lib/launch-options');

if (process.platform === 'win32') app.setAppUserModelId('de.vfrmultitool.accusim-drsm-router');
const initialLaunchOptions = parseLaunchOptions(process.argv);
const singleInstanceLock = app.requestSingleInstanceLock();

let mainWindow = null;
let tray = null;
let store = null;
let config = null;
let runtime = null;
let updateController = null;
let controlServer = null;
let configRevision = 1;
let launchMode = initialLaunchOptions.background ? 'background' : 'standalone';
let processOwner = initialLaunchOptions.owner;
const pendingLaunchArguments = [];

function iconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'assets', 'icon.png')
    : path.resolve(__dirname, '..', '..', 'icon-192.png');
}

function publicCatalog() {
  return {
    builtinSources: BUILTIN_SOURCES,
    sources: allSources(config),
    outputs: OUTPUTS,
    outputProtocols: OUTPUT_PROTOCOLS,
    mixerFilters: MIXER_FILTERS,
    groupLabels: GROUP_LABELS,
    motionMixProfiles: MOTION_MIX_PROFILES,
    units: UNIT_DEFINITIONS,
    operations: OPERATIONS,
    operationCompatibility: OPERATION_COMPATIBILITY,
    safeOperationCompatibility: SAFE_OPERATION_COMPATIBILITY,
    safeSourceIds: SAFE_SOURCE_IDS,
    turbulencePresets: TURBULENCE_PRESETS,
    turbulenceLateralWindSourceIds: TURBULENCE_LATERAL_WIND_SOURCE_IDS,
    turbulenceSourceIds: TURBULENCE_SOURCE_IDS,
    turbulenceWindSourceIds: TURBULENCE_WIND_SOURCE_IDS
  };
}

function currentState() {
  return {
    appVersion: app.getVersion(),
    configRevision,
    config,
    catalog: publicCatalog(),
    translations: TRANSLATIONS,
    runtime: runtime?.publicState() || null,
    update: updateController?.publicState() || null,
    dataDirectory: store?.dataDirectory || ''
  };
}

function broadcastState(force = false) {
  if (!shouldBroadcastToWindow(mainWindow, force)) return;
  mainWindow.webContents.send('state:changed', currentState());
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  broadcastState(true);
}

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1100,
    minHeight: 720,
    show: false,
    backgroundColor: '#07111d',
    icon: iconPath(),
    title: 'AccuSim DRSM Telemetry Router',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow.webContents.getURL()) event.preventDefault();
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.once('did-finish-load', () => {
    const capturePath = String(process.env.ACCUSIM_ROUTER_CAPTURE_PATH || '').trim();
    if (!capturePath) return;
    setTimeout(async () => {
      try {
        const captureScrollY = Number(process.env.ACCUSIM_ROUTER_CAPTURE_SCROLL_Y || 0);
        if (Number.isFinite(captureScrollY) && captureScrollY > 0) {
          await mainWindow.webContents.executeJavaScript(`window.scrollTo(0, ${Math.round(captureScrollY)})`);
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        const image = await mainWindow.webContents.capturePage();
        fs.writeFileSync(capturePath, image.toPNG());
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    }, 800);
  });
  mainWindow.on('close', (event) => {
    if (app.isQuitting) return;
    if (launchMode === 'background') return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.on('restore', () => broadcastState(true));
  return mainWindow;
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const update = updateController?.publicState() || {};
  const language = config?.language || 'de';
  const checking = update.phase === 'checking';
  const busy = ['checking', 'downloading', 'installing'].includes(update.phase);
  const updateLabel = update.phase === 'ready'
    ? translate(language, 'tray.install', { version: update.version || '' })
    : (checking ? translate(language, 'tray.checking') : translate(language, 'tray.check'));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: translate(language, 'tray.show'), click: showWindow },
    { type: 'separator' },
    { label: translate(language, 'tray.start'), click: () => runtime.start() },
    { label: translate(language, 'tray.stop'), click: () => runtime.stop() },
    { type: 'separator' },
    {
      label: updateLabel,
      enabled: update.supported === true && !busy,
      click: () => {
        showWindow();
        if (update.phase === 'ready') updateController.install();
        else updateController.check({ manual: true });
      }
    },
    { type: 'separator' },
    {
      label: translate(language, 'tray.quit'),
      click: () => {
        app.isQuitting = true;
        runtime.stop();
        app.quit();
      }
    }
  ]));
}

function createTray() {
  if (tray && !tray.isDestroyed()) return tray;
  const image = nativeImage.createFromPath(iconPath()).resize({ width: 20, height: 20 });
  tray = new Tray(image);
  tray.setToolTip('AccuSim DRSM Telemetry Router');
  updateTrayMenu();
  tray.on('double-click', showWindow);
  return tray;
}

function promoteToStandalone() {
  launchMode = 'standalone';
  processOwner = 'standalone';
  createTray();
}

function compactUpdateState() {
  const update = updateController?.publicState() || {};
  return {
    supported: update.supported === true,
    phase: String(update.phase || 'idle'),
    version: String(update.version || ''),
    percent: Number(update.percent) || 0,
    message: String(update.message || '')
  };
}

function controlState() {
  return {
    protocolVersion: CONTROL_PROTOCOL_VERSION,
    appVersion: app.getVersion(),
    pid: process.pid,
    mode: launchMode,
    owner: processOwner,
    runtime: compactRuntimeState(runtime?.publicState()),
    update: compactUpdateState()
  };
}

function quitFromControl() {
  const result = { ok: true, quitting: true };
  const timer = setTimeout(() => {
    app.isQuitting = true;
    runtime?.stop();
    app.quit();
  }, 35);
  timer.unref?.();
  return result;
}

function handleLaunchArguments(argv) {
  if (!runtime) {
    pendingLaunchArguments.push(argv);
    return;
  }
  const action = secondInstanceAction(argv);
  if (action.promoteToStandalone) promoteToStandalone();
  if (action.start) runtime.start();
  if (action.stop) runtime.stop();
  if (action.showSettings) showWindow();
}

async function createControlServer() {
  controlServer = new BridgeControlServer({
    handlers: {
      status: () => controlState(),
      start: () => runtime.start(),
      stop: () => runtime.stop(),
      'show-settings': () => {
        showWindow();
        return { ok: true };
      },
      quit: () => quitFromControl()
    }
  });
  await controlServer.listen();
}

function registerIpc() {
  ipcMain.handle('app:get-state', () => currentState());
  ipcMain.handle('router:start', () => runtime.start());
  ipcMain.handle('router:stop', () => runtime.stop());
  ipcMain.handle('recording:start', () => runtime.startRecording());
  ipcMain.handle('recording:stop', () => runtime.stopRecording());
  ipcMain.handle('update:check', () => updateController.check({ manual: true }));
  ipcMain.handle('update:download', () => updateController.download());
  ipcMain.handle('update:skip', () => updateController.skip());
  ipcMain.handle('update:install', () => updateController.install());
  ipcMain.handle('config:save', (_event, nextConfig) => {
    config = store.write({
      ...nextConfig,
      // Updater-owned state must not be overwritten by a delayed renderer save.
      skippedUpdateVersion: config.skippedUpdateVersion
    });
    configRevision += 1;
    runtime.updateConfig(config);
    updateTrayMenu();
    broadcastState();
    return { ok: true, config, configRevision };
  });
  ipcMain.handle('config:reset', () => {
    config = store.write({
      ...buildDefaultConfig(),
      language: config.language,
      skippedUpdateVersion: config.skippedUpdateVersion
    });
    configRevision += 1;
    runtime.updateConfig(config);
    updateTrayMenu();
    broadcastState();
    return { ok: true, config, configRevision };
  });
  ipcMain.handle('system:open-data-folder', async () => {
    const error = await shell.openPath(store.dataDirectory);
    return { ok: !error, message: error || '' };
  });
  ipcMain.handle('simhub:setup', async () => {
    try {
      if (config.outputProtocol !== 'simhub') return { ok: false, message: translate(config.language, 'connection.simhubSelect') };
      const result = writeDefinition({
        dataDirectory: store.dataDirectory,
        port: config.port,
        localAppData: process.platform === 'win32' ? process.env.LOCALAPPDATA || '' : '',
        executablePath: process.platform === 'win32' ? process.execPath : ''
      });
      await shell.openPath(path.dirname(result.definitionPath));
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  });
}

async function startApplication() {
  const documentsDirectory = String(process.env.ACCUSIM_ROUTER_DOCUMENTS_DIR || '').trim() || app.getPath('documents');
  const dataDirectory = path.join(documentsDirectory, 'VFR Multitool', 'AccuSim DRSM Router');
  store = new BridgeConfigStore({ dataDirectory });
  config = store.read();
  runtime = new TelemetryRuntime(config, { recordingDirectory: path.join(dataDirectory, 'logs') });
  const portableBuild = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
  updateController = new UpdateController({
    autoUpdater,
    isPackaged: app.isPackaged && !portableBuild,
    platform: process.platform,
    getSkippedVersion: () => config.skippedUpdateVersion,
    getLanguage: () => config.language,
    saveSkippedVersion: (version) => {
      config = store.write({ ...config, skippedUpdateVersion: version });
      configRevision += 1;
      runtime.updateConfig(config);
      updateTrayMenu();
    },
    beforeInstall: () => {
      app.isQuitting = true;
      runtime.stop();
    }
  });
  runtime.on('state', () => broadcastState());
  updateController.on('state', (update) => {
    updateTrayMenu();
    broadcastState(true);
    if (update.phase === 'available' && launchMode !== 'background') showWindow();
  });
  const previewUpdate = String(process.env.ACCUSIM_ROUTER_PREVIEW_UPDATE || '').trim();
  if (previewUpdate) {
    const phase = ['available', 'downloading', 'ready'].includes(previewUpdate) ? previewUpdate : 'available';
    updateController.setState({
      supported: true,
      phase,
      version: '1.5.0',
      percent: phase === 'downloading' ? 46 : (phase === 'ready' ? 100 : 0),
      messageKey: phase === 'ready'
        ? 'updater.downloaded'
        : (phase === 'downloading' ? 'updater.downloading' : 'updater.available'),
      messageArgs: phase === 'downloading' ? { percent: 46 } : { version: '1.5.0' }
    });
  }
  registerIpc();
  await createControlServer();
  if (launchMode === 'background') {
    runtime.start();
  } else {
    createWindow();
    createTray();
  }
  if (initialLaunchOptions.start) runtime.start();
  if (initialLaunchOptions.stop) runtime.stop();
  if (initialLaunchOptions.showSettings) showWindow();
  for (const argv of pendingLaunchArguments.splice(0)) handleLaunchArguments(argv);
  broadcastState();
  if (updateController.publicState().supported) {
    const timer = setTimeout(() => updateController.check(), 1200);
    timer.unref?.();
  }
}

if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => handleLaunchArguments(commandLine));
  app.whenReady().then(startApplication);
  app.on('activate', () => {
    promoteToStandalone();
    showWindow();
  });
  app.on('before-quit', () => {
    app.isQuitting = true;
    runtime?.stop();
    void controlServer?.close();
  });
  app.on('window-all-closed', () => {
    // Windows-Tray-Anwendung: im Hintergrund weiterlaufen.
  });
}
