import fs from 'fs';
import path from 'path';
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import {
  analyzeTrackFromDisk,
  detectBeatOffsetFromDisk,
  detectBpmFromDisk,
  persistManualTrackMetaOnDisk,
  readPcmWindowFromDisk,
  scanDjFolderOnDisk,
} from './audioBackend';
import { loadDesktopSettings, saveDesktopSettings } from './cache';
import {
  cancelDesktopExportSession,
  chooseDesktopExportPath,
  finishDesktopExportSession,
  startDesktopExportSession,
  writeDesktopExportChunk,
  type DesktopExportFormat,
} from './exportBackend';
import {
  buildMediaUrl,
  registerMediaProtocolHandler,
  registerMediaProtocolScheme,
} from './protocol';

// Register `media://` before `app.whenReady()` so Chromium enables streaming + range requests
registerMediaProtocolScheme();

let mainWindow: BrowserWindow | null = null;
let hasUnsavedChanges = false;
let currentProjectName = 'Untitled Mix';
let isClosingApproved = false;
let closeDialogInProgress = false;
let pendingSaveBeforeQuitResolver: ((saved: boolean) => void) | null = null;

function resolveAppIconPath(): string | undefined {
  const candidates = [
    path.join(app.getAppPath(), 'build', 'icon.ico'),
    path.join(app.getAppPath(), 'dist', 'assets', 'aistudio', 'OpenMisStudioIcon_e735f337.png'),
    path.join(app.getAppPath(), 'public', 'assets', 'aistudio', 'OpenMisStudioIcon_e735f337.png'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    title: 'OpenMix Studio',
    backgroundColor: '#0B0D10',
    icon: resolveAppIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  // Hide default Chromium menu bar for a clean DAW/studio feel (Alt reveals it if needed)
  Menu.setApplicationMenu(null);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.OPENMIX_DEV_SERVER_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    const indexPath = path.join(app.getAppPath(), 'dist', 'index.html');
    void win.loadFile(indexPath);
  }

  win.on('close', (event) => {
    if (isClosingApproved || !hasUnsavedChanges) {
      return;
    }

    event.preventDefault();
    if (closeDialogInProgress) return;
    closeDialogInProgress = true;

    void (async () => {
      try {
        const displayName = currentProjectName.trim() || 'Untitled Mix';
        const res = await dialog.showMessageBox(win, {
          type: 'question',
          title: 'Save changes?',
          message: `Do you want to save changes to "${displayName}" before quitting?`,
          detail: 'Your mix layout, beatgrids, fades, and automation will be saved as an .openmix.json project file.',
          buttons: ['Save', "Don't Save", 'Cancel'],
          defaultId: 0,
          cancelId: 2,
          noLink: true,
        });

        if (res.response === 1) {
          // Don't Save -> quit immediately
          isClosingApproved = true;
          win.close();
          return;
        }

        if (res.response === 0) {
          // Save -> ask renderer to save project and wait for completion/cancel
          const saved = await new Promise<boolean>((resolve) => {
            pendingSaveBeforeQuitResolver = resolve;
            win.webContents.send('app:requestSaveBeforeQuit');
          });
          if (saved) {
            isClosingApproved = true;
            win.close();
          }
        }
      } finally {
        closeDialogInProgress = false;
        pendingSaveBeforeQuitResolver = null;
      }
    })();
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('media:getUrl', (_event, filePath: string) => {
    return buildMediaUrl(filePath);
  });

  ipcMain.handle('dialog:pickDjFolder', async () => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Select Your DJ Music Folder',
      properties: ['openDirectory'],
    };
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return null;
    const chosen = res.filePaths[0];
    const current = await loadDesktopSettings();
    await saveDesktopSettings({ ...current, djFolderPath: chosen });
    return chosen;
  });

  ipcMain.handle('dialog:pickAudioFiles', async () => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Import Audio Tracks',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: 'Audio Files',
          extensions: ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'webm', 'aiff', 'aif'],
        },
        { name: 'All Files', extensions: ['*'] },
      ],
    };
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, opts)
      : await dialog.showOpenDialog(opts);
    return res.canceled ? [] : res.filePaths;
  });

  ipcMain.handle('settings:load', () => loadDesktopSettings());
  ipcMain.handle('settings:save', (_event, settings: { djFolderPath?: string }) =>
    saveDesktopSettings(settings)
  );

  ipcMain.handle('folder:scan', (_event, folderPath: string) => scanDjFolderOnDisk(folderPath));

  ipcMain.handle('audio:analyzeTrack', (_event, filePath: string, options) =>
    analyzeTrackFromDisk(filePath, options)
  );

  ipcMain.handle(
    'audio:readPcmWindow',
    (_event, filePath: string, startSec: number, durationSec: number, targetSampleRate = 44100) =>
      readPcmWindowFromDisk(filePath, startSec, durationSec, targetSampleRate)
  );

  ipcMain.handle(
    'audio:detectBeatOffset',
    (
      _event,
      filePath: string,
      bpm: number,
      options?: { centerSec?: number; ignoreTrackStart?: boolean }
    ) => detectBeatOffsetFromDisk(filePath, bpm, options)
  );

  ipcMain.handle('audio:detectBpm', (_event, filePath: string, centerSec?: number) =>
    detectBpmFromDisk(filePath, centerSec)
  );

  ipcMain.handle('audio:persistManualMeta', (_event, filePath: string, patch) =>
    persistManualTrackMetaOnDisk(filePath, patch)
  );

  ipcMain.handle(
    'export:choosePath',
    (_event, defaultName: string, format: DesktopExportFormat) =>
      chooseDesktopExportPath(mainWindow, defaultName, format)
  );

  ipcMain.handle('export:start', (_event, params) => startDesktopExportSession(params));

  ipcMain.handle('export:writeChunk', (_event, sessionId: string, pcmBytes: Uint8Array) =>
    writeDesktopExportChunk(sessionId, pcmBytes)
  );

  ipcMain.handle('export:finish', (_event, sessionId: string) =>
    finishDesktopExportSession(sessionId, (pct) => {
      mainWindow?.webContents.send('export:progress', { sessionId, pct });
    })
  );

  ipcMain.handle('export:cancel', (_event, sessionId: string) =>
    cancelDesktopExportSession(sessionId)
  );

  ipcMain.handle('shell:revealInFolder', (_event, filePath: string) => {
    shell.showItemInFolder(path.resolve(filePath));
  });

  ipcMain.on('app:setUnsavedChanges', (_event, dirty: boolean, projectName: string) => {
    hasUnsavedChanges = Boolean(dirty);
    if (typeof projectName === 'string' && projectName.trim()) {
      currentProjectName = projectName.trim();
    }
  });

  ipcMain.on('app:saveBeforeQuitResult', (_event, saved: boolean) => {
    const resolver = pendingSaveBeforeQuitResolver;
    pendingSaveBeforeQuitResolver = null;
    if (resolver) {
      resolver(Boolean(saved));
    }
  });

  ipcMain.handle(
    'dialog:saveTextFile',
    async (
      _event,
      defaultName: string,
      content: string,
      filterName: string,
      extension: string
    ) => {
      const opts: Electron.SaveDialogOptions = {
        defaultPath: defaultName,
        filters: [{ name: filterName, extensions: [extension] }],
      };
      const res = mainWindow
        ? await dialog.showSaveDialog(mainWindow, opts)
        : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) return null;
      await fs.promises.writeFile(res.filePath, content, 'utf8');
      return res.filePath;
    }
  );
}

app.whenReady().then(() => {
  registerMediaProtocolHandler();
  registerIpcHandlers();
  mainWindow = createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
