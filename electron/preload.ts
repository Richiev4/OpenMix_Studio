import { contextBridge, ipcRenderer, webUtils } from 'electron';

export interface DesktopAnalyzeOptions {
  forceRescan?: boolean;
  preservedMeta?: {
    bpm: number;
    beatOffsetSec: number;
    manualBeatgrid?: boolean;
    musicalKey: string;
    camelotCode: string;
  };
}

const desktopApi = {
  isDesktop: true as const,
  platform: process.platform,

  /** Resolves the real local disk path for a dropped File object in Electron */
  getPathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },

  /** Builds a streamable `media://` URL for a local audio file path */
  getMediaUrl(filePath: string): Promise<string> {
    return ipcRenderer.invoke('media:getUrl', filePath);
  },

  /** Opens a native Windows folder picker for the DJ Library folder */
  pickDjFolder(): Promise<string | null> {
    return ipcRenderer.invoke('dialog:pickDjFolder');
  },

  /** Opens a native Windows file picker for importing one or more audio tracks */
  pickAudioFiles(): Promise<string[]> {
    return ipcRenderer.invoke('dialog:pickAudioFiles');
  },

  /** Loads persisted desktop settings (e.g., last linked DJ Folder path) */
  loadSettings(): Promise<{ djFolderPath?: string }> {
    return ipcRenderer.invoke('settings:load');
  },

  /** Saves persisted desktop settings */
  saveSettings(settings: { djFolderPath?: string }): Promise<void> {
    return ipcRenderer.invoke('settings:save', settings);
  },

  /** Recursively scans a local DJ folder on disk and hydrates disk-cached BPM/Key metadata */
  scanDjFolder(folderPath: string) {
    return ipcRenderer.invoke('folder:scan', folderPath);
  },

  /** Streams a track through bundled FFmpeg on disk to generate/load cached RGB peaks + BPM/Key */
  analyzeTrackFromDisk(filePath: string, options?: DesktopAnalyzeOptions) {
    return ipcRenderer.invoke('audio:analyzeTrack', filePath, options);
  },

  /** Decodes only a bounded stereo PCM window `[startSec, startSec + durationSec]` on demand */
  readPcmWindow(
    filePath: string,
    startSec: number,
    durationSec: number,
    targetSampleRate = 44100
  ) {
    return ipcRenderer.invoke(
      'audio:readPcmWindow',
      filePath,
      startSec,
      durationSec,
      targetSampleRate
    );
  },

  /** Runs Mixxx beat offset detection in Node.js without retaining audio in renderer RAM */
  detectBeatOffsetFromDisk(
    filePath: string,
    bpm: number,
    options?: { centerSec?: number; ignoreTrackStart?: boolean }
  ): Promise<number> {
    return ipcRenderer.invoke('audio:detectBeatOffset', filePath, bpm, options);
  },

  /** Runs Mixxx BPM + beat offset detection in Node.js (full track or around playhead) */
  detectBpmFromDisk(
    filePath: string,
    centerSec?: number
  ): Promise<{ bpm: number; beatOffsetSec: number }> {
    return ipcRenderer.invoke('audio:detectBpm', filePath, centerSec);
  },

  /** Updates cached manual beatgrid/BPM/key overrides on disk */
  persistManualTrackMeta(
    filePath: string,
    patch: {
      bpm?: number;
      beatOffsetSec?: number;
      manualBeatgrid?: boolean;
      musicalKey?: string;
      camelotCode?: string;
    }
  ): Promise<void> {
    return ipcRenderer.invoke('audio:persistManualMeta', filePath, patch);
  },

  /** Opens a native Windows Save As dialog for mixdown export */
  chooseExportPath(
    defaultName: string,
    format: 'wav16' | 'wav24' | 'mp3' | 'aac' | 'webm'
  ): Promise<{ outputPath: string; extension: string } | null> {
    return ipcRenderer.invoke('export:choosePath', defaultName, format);
  },

  /** Starts a disk-based / FFmpeg chunked export session */
  startExportSession(params: {
    sessionId: string;
    outputPath: string;
    format: 'wav16' | 'wav24' | 'mp3' | 'aac' | 'webm';
    bitrateKbps: number;
    sampleRate: number;
    channels: number;
    normalize: boolean;
    totalDurationSec: number;
  }): Promise<void> {
    return ipcRenderer.invoke('export:start', params);
  },

  /** Streams one rendered Float32 interleaved stereo PCM chunk to disk / FFmpeg */
  writeExportChunk(sessionId: string, pcmBytes: Uint8Array): Promise<void> {
    return ipcRenderer.invoke('export:writeChunk', sessionId, pcmBytes);
  },

  /** Finalizes the export (runs normalization/encoding pass via FFmpeg if needed) */
  finishExportSession(sessionId: string): Promise<{ outputPath: string }> {
    return ipcRenderer.invoke('export:finish', sessionId);
  },

  /** Cancels an active export session and cleans up any temporary files */
  cancelExportSession(sessionId: string): Promise<void> {
    return ipcRenderer.invoke('export:cancel', sessionId);
  },

  /** Subscribes to FFmpeg encoding progress events during finalization */
  onExportProgress(listener: (payload: { sessionId: string; pct: number }) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, payload: { sessionId: string; pct: number }) => {
      listener(payload);
    };
    ipcRenderer.on('export:progress', handler);
    return () => {
      ipcRenderer.removeListener('export:progress', handler);
    };
  },

  /** Reveals a saved file in Windows File Explorer */
  revealInFolder(filePath: string): Promise<void> {
    return ipcRenderer.invoke('shell:revealInFolder', filePath);
  },

  /** Saves a small text/JSON file using a native Save dialog */
  saveTextFile(
    defaultName: string,
    content: string,
    filterName: string,
    extension: string
  ): Promise<string | null> {
    return ipcRenderer.invoke('dialog:saveTextFile', defaultName, content, filterName, extension);
  },

  /** Updates whether the current mix has unsaved edits (controls quit confirmation dialog) */
  setUnsavedChanges(dirty: boolean, projectName: string): void {
    ipcRenderer.send('app:setUnsavedChanges', dirty, projectName);
  },

  /** Subscribes to quit-time Save requests triggered when user chooses "Save" on exit */
  onRequestSaveBeforeQuit(listener: () => void): () => void {
    const handler = () => listener();
    ipcRenderer.on('app:requestSaveBeforeQuit', handler);
    return () => {
      ipcRenderer.removeListener('app:requestSaveBeforeQuit', handler);
    };
  },

  /** Reports whether the quit-time Save succeeded (true -> close app) or was cancelled (false -> stay open) */
  notifySaveBeforeQuitResult(saved: boolean): void {
    ipcRenderer.send('app:saveBeforeQuitResult', saved);
  },
};

contextBridge.exposeInMainWorld('openMixDesktop', desktopApi);
