const path = require('path');
const { app, BrowserWindow, Tray, Menu, nativeImage, dialog } = require('electron');
const { StrataRouterEngine } = require('../server/engine');

// Keep desktop GPU VRAM 100% free for inference and avoid NVIDIA Wayland GPU-sandbox crashes
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-sandbox');

let mainWindow = null;
let tray = null;
let engine = null;
let isQuitting = false;

// Ensure single instance: if already running, focus existing window and exit immediately
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow().catch(() => {});
    }
  });
}

function getIcon() {
  const pngPath = path.resolve(__dirname, '../assets/icon.png');
  const img = nativeImage.createFromPath(pngPath);
  return img.isEmpty() ? undefined : img;
}

async function createWindow() {
  const adminPort = engine ? (engine.router.actualAdminPort || engine.config.adminPort) : 19180;

  mainWindow = new BrowserWindow({
    width: 1460,
    height: 940,
    minWidth: 1080,
    minHeight: 720,
    title: 'Strata Router · Dual-GPU Engine',
    backgroundColor: '#090d14',
    icon: getIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [`--admin-port=${adminPort}`],
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    const indexPath = path.resolve(__dirname, '../dist-ui/index.html');
    await mainWindow.loadFile(indexPath);
  }

  mainWindow.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    const activeCount = engine
      ? engine
          .getFullState()
          .workers.filter((w) => ['starting', 'ready', 'busy'].includes(w.status)).length
      : 0;

    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      title: 'Close Strata Router?',
      message: 'Stop Strata Router and free all GPU VRAM & RAM?',
      detail:
        activeCount > 0
          ? `${activeCount} Strata GPU server(s) are currently running. Closing will stop all Strata processes, shut down the router, and free all allocated VRAM and RAM.`
          : 'Closing will shut down the Smart Router and terminate all Strata Router processes.',
      buttons: ['Close & Free Memory', 'Minimize to Tray', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });

    if (choice === 0) {
      shutdownAndExit();
    } else if (choice === 1 && tray) {
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createTray() {
  const icon = getIcon();
  if (!icon) return;
  tray = new Tray(icon.resize({ width: 22, height: 22 }));
  tray.setToolTip('Strata Router · Dual-GPU Engine');
  const rebuildMenu = () => {
    const ready = engine ? engine.getFullState().router.readyCount : 0;
    const total = engine ? engine.getFullState().router.enabledCount : 2;
    const menu = Menu.buildFromTemplate([
      { label: `Strata Router (${ready}/${total} GPUs online)`, enabled: false },
      { type: 'separator' },
      {
        label: 'Open Control Center',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          } else {
            createWindow();
          }
        },
      },
      {
        label: 'Start All GPUs',
        click: () => engine && engine.strataManager.startAll().catch(() => {}),
      },
      {
        label: 'Stop All GPUs',
        click: () => engine && engine.strataManager.stopAll().catch(() => {}),
      },
      { type: 'separator' },
      {
        label: 'Quit & Free Memory',
        click: () => {
          shutdownAndExit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  };
  rebuildMenu();
  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) mainWindow.focus();
      else mainWindow.show();
    } else {
      createWindow();
    }
  });
  if (engine) {
    engine.strataManager.on('update', rebuildMenu);
  }
}

let shutdownPromise = null;

function shutdownAndExit() {
  if (shutdownPromise) return shutdownPromise;
  isQuitting = true;
  shutdownPromise = (async () => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
      }
      if (engine && !engine._shuttingDown) {
        engine._shuttingDown = true;
        await engine.shutdown();
        engine = null;
      }
      if (tray) {
        tray.destroy();
        tray = null;
      }
    } catch {
      // ignore teardown errors
    } finally {
      app.exit(0);
    }
  })();
  return shutdownPromise;
}

if (gotLock) {
  app.whenReady().then(async () => {
    try {
      engine = new StrataRouterEngine();
      await engine.start();
      await createWindow();
      createTray();
    } catch (err) {
      if (!isQuitting) {
        dialog.showErrorBox('Strata Router Startup Error', err.stack || err.message);
      }
      shutdownAndExit();
    }
  });
}

app.on('before-quit', (e) => {
  if (!shutdownPromise && engine && !engine._shuttingDown) {
    e.preventDefault();
    shutdownAndExit();
  }
});

process.on('SIGINT', () => shutdownAndExit());
process.on('SIGTERM', () => shutdownAndExit());

app.on('window-all-closed', () => {
  if (!tray && !shutdownPromise) {
    shutdownAndExit();
  }
});
