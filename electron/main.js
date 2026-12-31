const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');

const APP_TITLE = 'لوحة تحكم StoreDz';

function loadEnvFileIfExists(envPath) {
  try {
    if (!fs.existsSync(envPath)) return false;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || process.env[match[1]] !== undefined) continue;
      let value = match[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[match[1]] = value;
    }
    return true;
  } catch {
    return false;
  }
}

function resolveRuntimePaths() {
  const isPackaged = app.isPackaged;
  const projectRoot = path.resolve(__dirname, '..');
  const dataDir = isPackaged ? app.getPath('userData') : projectRoot;
  fs.mkdirSync(dataDir, { recursive: true });

  const envCandidates = isPackaged
    ? [
        ...(process.env.PORTABLE_EXECUTABLE_DIR ? [path.join(process.env.PORTABLE_EXECUTABLE_DIR, '.env')] : []),
        path.join(path.dirname(process.execPath), '.env'),
        path.join(dataDir, '.env'),
      ]
    : [
        path.join(projectRoot, '.env'),
        path.join(dataDir, '.env'),
      ];

  let loadedEnvPath = null;
  for (const candidate of envCandidates) {
    if (loadEnvFileIfExists(candidate)) {
      loadedEnvPath = candidate;
      break;
    }
  }

  return {
    isPackaged,
    projectRoot,
    dataDir,
    loadedEnvPath,
    authPath: path.join(dataDir, '.dashboard-auth.json'),
    shippingSecretsPath: path.join(dataDir, '.shipping-secrets.json'),
    securityDir: dataDir,
  };
}

function isSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:' || parsed.protocol === 'tel:';
  } catch {
    return false;
  }
}

let mainWindow = null;
let serverHandle = null;

function buildAppMenu(dataDir) {
  const template = [
    {
      label: 'ملف',
      submenu: [
        {
          label: 'إعادة تحميل اللوحة',
          accelerator: 'CmdOrCtrl+R',
          click: () => mainWindow?.webContents.reload(),
        },
        {
          label: 'فتح مجلد البيانات والإعدادات (.env)',
          click: () => shell.openPath(dataDir),
        },
        { type: 'separator' },
        { label: 'خروج', role: 'quit' },
      ],
    },
    {
      label: 'تحرير',
      submenu: [
        { label: 'تراجع', role: 'undo' },
        { label: 'إعادة', role: 'redo' },
        { type: 'separator' },
        { label: 'قص', role: 'cut' },
        { label: 'نسخ', role: 'copy' },
        { label: 'لصق', role: 'paste' },
        { label: 'تحديد الكل', role: 'selectAll' },
      ],
    },
    {
      label: 'عرض',
      submenu: [
        { label: 'تكبير', role: 'zoomIn' },
        { label: 'تصغير', role: 'zoomOut' },
        { label: 'الحجم الافتراضي', role: 'resetZoom' },
        { type: 'separator' },
        { label: 'ملء الشاشة', role: 'togglefullscreen' },
        { label: 'أدوات المطور', role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function startEmbeddedServer(runtime) {
  const { startServer } = require('../server');
  const preferredPort = Number(process.env.DESKTOP_PORT || 4040);
  const serverOpts = {
    host: '127.0.0.1',
    allowTls: false,
    authPath: runtime.authPath,
    shippingSecretsPath: runtime.shippingSecretsPath,
    securityDir: runtime.securityDir,
  };
  try {
    return await startServer({ ...serverOpts, port: preferredPort });
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      return await startServer({ ...serverOpts, port: 0 });
    }
    throw err;
  }
}

async function createMainWindow() {
  const runtime = resolveRuntimePaths();
  buildAppMenu(runtime.dataDir);

  serverHandle = await startEmbeddedServer(runtime);
  const localOrigin = new URL(serverHandle.url).origin;
  const iconPath = path.join(__dirname, '..', 'public', 'icon-512.png');

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: APP_TITLE,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#f8fafc',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank') {
      return { action: 'allow', overrideBrowserWindowOptions: { show: false } };
    }
    if (isSafeExternalUrl(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-create-window', (childWindow) => {
    childWindow.webContents.on('will-navigate', (event, navUrl) => {
      event.preventDefault();
      if (isSafeExternalUrl(navUrl)) {
        shell.openExternal(navUrl).catch(() => {});
      }
      childWindow.close();
    });
    childWindow.webContents.on('did-navigate', (_event, navUrl) => {
      if (navUrl !== 'about:blank' && isSafeExternalUrl(navUrl)) {
        shell.openExternal(navUrl).catch(() => {});
        childWindow.close();
      }
    });
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const targetOrigin = new URL(url).origin;
      if (targetOrigin === localOrigin) return;
      event.preventDefault();
      if (isSafeExternalUrl(url)) {
        shell.openExternal(url).catch(() => {});
      }
    } catch {
      event.preventDefault();
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (serverHandle.setupCode) {
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'رمز الإعداد لمرة واحدة',
        message: 'أهلاً بك في لوحة StoreDz لسطح المكتب',
        detail: `لإنشاء كلمة مرور اللوحة أول مرة، استخدم رمز الإعداد التالي:\n\n${serverHandle.setupCode}`,
        buttons: ['حسناً'],
      }).catch(() => {});
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(serverHandle.url);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.setAppUserModelId('com.storedz.dashboard');

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      await createMainWindow();
    } catch (err) {
      dialog.showErrorBox(
        'تعذر تشغيل لوحة StoreDz',
        `حدث خطأ أثناء تشغيل الخادم المحلي للوحة:\n${err?.message || err}`,
      );
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    if (serverHandle && serverHandle.server) {
      try { serverHandle.server.close(); } catch {}
      serverHandle = null;
    }
  });
}
