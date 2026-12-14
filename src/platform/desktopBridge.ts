import type { ExportFormat, FolderAudioFile, TrackAsset } from '../types/audio';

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

export interface DesktopTrackAnalysisResult {
  filePath: string;
  mediaUrl: string;
  fileName: string;
  fileSize: number;
  lastModified: number;
  duration: number;
  sampleRate: number;
  channels: number;
  bpm: number;
  beatOffsetSec: number;
  manualBeatgrid?: boolean;
  musicalKey: string;
  camelotCode: string;
  analyzedAt: number;
  fromCache: boolean;
  peaksBytes: Uint8Array;
  lowBytes: Uint8Array;
  midBytes: Uint8Array;
  highBytes: Uint8Array;
}

export interface DesktopFolderScanResult {
  folderPath: string;
  folderName: string;
  files: Array<{
    filePath: string;
    mediaUrl: string;
    fileName: string;
    relativePath: string;
    fileSize: number;
    lastModified: number;
    artist?: string;
    analysis?: {
      bpm: number;
      beatOffsetSec: number;
      manualBeatgrid?: boolean;
      musicalKey: string;
      camelotCode: string;
      duration: number;
      analyzedAt: number;
    };
  }>;
}

export interface DesktopPcmWindowRaw {
  sampleRate: number;
  channels: number;
  frameCount: number;
  leftBytes: Uint8Array;
  rightBytes: Uint8Array;
}

export interface OpenMixDesktopApi {
  isDesktop: true;
  platform: string;
  getPathForFile(file: File): string;
  getMediaUrl(filePath: string): Promise<string>;
  pickDjFolder(): Promise<string | null>;
  pickAudioFiles(): Promise<string[]>;
  loadSettings(): Promise<{ djFolderPath?: string; djFolderPaths?: string[] }>;
  saveSettings(settings: { djFolderPath?: string; djFolderPaths?: string[] }): Promise<void>;
  scanDjFolder(folderPath: string): Promise<DesktopFolderScanResult>;
  analyzeTrackFromDisk(
    filePath: string,
    options?: DesktopAnalyzeOptions
  ): Promise<DesktopTrackAnalysisResult>;
  readPcmWindow(
    filePath: string,
    startSec: number,
    durationSec: number,
    targetSampleRate?: number
  ): Promise<DesktopPcmWindowRaw>;
  detectBeatOffsetFromDisk(
    filePath: string,
    bpm: number,
    options?: { centerSec?: number; ignoreTrackStart?: boolean }
  ): Promise<number>;
  detectBpmFromDisk(
    filePath: string,
    centerSec?: number
  ): Promise<{ bpm: number; beatOffsetSec: number }>;
  persistManualTrackMeta(
    filePath: string,
    patch: {
      bpm?: number;
      beatOffsetSec?: number;
      manualBeatgrid?: boolean;
      musicalKey?: string;
      camelotCode?: string;
    }
  ): Promise<void>;
  chooseExportPath(
    defaultName: string,
    format: ExportFormat
  ): Promise<{ outputPath: string; extension: string } | null>;
  startExportSession(params: {
    sessionId: string;
    outputPath: string;
    format: ExportFormat;
    bitrateKbps: number;
    sampleRate: number;
    channels: number;
    normalize: boolean;
    totalDurationSec: number;
  }): Promise<void>;
  writeExportChunk(sessionId: string, pcmBytes: Uint8Array): Promise<void>;
  finishExportSession(sessionId: string): Promise<{ outputPath: string }>;
  cancelExportSession(sessionId: string): Promise<void>;
  onExportProgress(listener: (payload: { sessionId: string; pct: number }) => void): () => void;
  revealInFolder(filePath: string): Promise<void>;
  saveTextFile(
    defaultName: string,
    content: string,
    filterName: string,
    extension: string
  ): Promise<string | null>;
  setUnsavedChanges(dirty: boolean, projectName: string): void;
  onRequestSaveBeforeQuit(listener: () => void): () => void;
  notifySaveBeforeQuitResult(saved: boolean): void;
}

declare global {
  interface Window {
    openMixDesktop?: OpenMixDesktopApi;
  }
}

export function getDesktopApi(): OpenMixDesktopApi | null {
  if (typeof window === 'undefined') return null;
  return window.openMixDesktop?.isDesktop ? window.openMixDesktop : null;
}

export function isDesktopApp(): boolean {
  return getDesktopApi() !== null;
}

export function uint8ToFloat32(bytes: Uint8Array): Float32Array {
  const safeBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const aligned = new ArrayBuffer(safeBytes.byteLength);
  new Uint8Array(aligned).set(safeBytes);
  return new Float32Array(aligned);
}

export function resolveDesktopFilePath(file?: File | null): string | undefined {
  if (!file) return undefined;
  const api = getDesktopApi();
  if (!api) return undefined;
  const p = api.getPathForFile(file);
  return p && p.trim().length > 0 ? p : undefined;
}

export interface PcmWindowData {
  startSec: number;
  sampleRate: number;
  frameCount: number;
  left: Float32Array;
  right: Float32Array;
}

// Small bounded LRU cache for recently requested desktop PCM windows (max ~64 MB)
const MAX_PCM_WINDOW_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_PCM_WINDOW_CACHE_ENTRIES = 8;
const pcmWindowCache = new Map<string, { data: PcmWindowData; bytes: number }>();
let pcmWindowCacheBytes = 0;

export function clearPcmWindowCache(): void {
  pcmWindowCache.clear();
  pcmWindowCacheBytes = 0;
}

function setCachedPcmWindow(key: string, data: PcmWindowData): void {
  const bytes = data.left.byteLength + data.right.byteLength;
  if (bytes > MAX_PCM_WINDOW_CACHE_BYTES * 0.65) return;

  const existing = pcmWindowCache.get(key);
  if (existing) {
    pcmWindowCacheBytes -= existing.bytes;
    pcmWindowCache.delete(key);
  }

  while (
    pcmWindowCache.size > 0 &&
    (pcmWindowCache.size >= MAX_PCM_WINDOW_CACHE_ENTRIES ||
      pcmWindowCacheBytes + bytes > MAX_PCM_WINDOW_CACHE_BYTES)
  ) {
    const oldest = pcmWindowCache.entries().next().value;
    if (!oldest) break;
    pcmWindowCache.delete(oldest[0]);
    pcmWindowCacheBytes = Math.max(0, pcmWindowCacheBytes - oldest[1].bytes);
  }

  pcmWindowCache.set(key, { data, bytes });
  pcmWindowCacheBytes += bytes;
}

/**
 * Loads only a bounded stereo PCM window `[startSec, startSec + durationSec]` for a track.
 * - On Web (with `asset.audioBuffer`), slices directly from memory.
 * - On Desktop (disk-backed `asset.localFilePath`), fast-seeks & decodes ONLY that slice via FFmpeg.
 */
export async function loadTrackPcmWindow(
  asset: Pick<TrackAsset, 'id' | 'audioBuffer' | 'localFilePath' | 'duration' | 'sampleRate'>,
  startSec: number,
  durationSec: number,
  targetSampleRate = 44100,
  useCache = true
): Promise<PcmWindowData | null> {
  const safeStart = Math.max(0, startSec);
  const safeDur = Math.max(0.05, Math.min(durationSec, Math.max(0.05, asset.duration - safeStart + 0.05)));

  if (asset.audioBuffer) {
    const sr = asset.audioBuffer.sampleRate;
    const s0 = Math.max(0, Math.floor(safeStart * sr));
    const s1 = Math.min(asset.audioBuffer.length, Math.ceil((safeStart + safeDur) * sr));
    const count = Math.max(0, s1 - s0);
    if (count === 0) return null;
    const left = new Float32Array(asset.audioBuffer.getChannelData(0).subarray(s0, s1));
    const right =
      asset.audioBuffer.numberOfChannels > 1
        ? new Float32Array(asset.audioBuffer.getChannelData(1).subarray(s0, s1))
        : new Float32Array(left);
    return {
      startSec: s0 / sr,
      sampleRate: sr,
      frameCount: count,
      left,
      right,
    };
  }

  const api = getDesktopApi();
  if (!api || !asset.localFilePath) return null;

  const cacheKey = `${asset.id}_${safeStart.toFixed(3)}_${safeDur.toFixed(3)}_${targetSampleRate}`;
  if (useCache) {
    const cached = pcmWindowCache.get(cacheKey);
    if (cached) {
      pcmWindowCache.delete(cacheKey);
      pcmWindowCache.set(cacheKey, cached);
      return cached.data;
    }
  }

  const raw = await api.readPcmWindow(asset.localFilePath, safeStart, safeDur, targetSampleRate);
  if (!raw || raw.frameCount <= 0) return null;

  const data: PcmWindowData = {
    startSec: safeStart,
    sampleRate: raw.sampleRate,
    frameCount: raw.frameCount,
    left: uint8ToFloat32(raw.leftBytes),
    right: uint8ToFloat32(raw.rightBytes),
  };

  if (useCache) {
    setCachedPcmWindow(cacheKey, data);
  }
  return data;
}

/**
 * Converts a PCM window into a lightweight Web Audio `AudioBuffer` (used for short chunked renders).
 */
export function pcmWindowToAudioBuffer(
  ctx: BaseAudioContext,
  pcm: PcmWindowData
): AudioBuffer {
  const buf = ctx.createBuffer(2, Math.max(1, pcm.frameCount), pcm.sampleRate);
  if (pcm.frameCount > 0) {
    buf.getChannelData(0).set(pcm.left);
    buf.getChannelData(1).set(pcm.right);
  }
  return buf;
}

/**
 * Analyzes (or loads from disk cache) an audio file via Electron's streaming FFmpeg backend
 * and constructs a lightweight disk-backed `TrackAsset` without holding PCM in browser RAM.
 */
export async function analyzeDesktopTrackToAsset(
  filePath: string,
  orderIndex: number,
  options?: {
    id?: string;
    relativePath?: string;
    forceRescan?: boolean;
    preservedMeta?: {
      name?: string;
      bpm: number;
      beatOffsetSec: number;
      manualBeatgrid?: boolean;
      musicalKey: string;
      camelotCode: string;
      orderIndex?: number;
    };
  }
): Promise<TrackAsset> {
  const api = getDesktopApi();
  if (!api) {
    throw new Error('Desktop backend is not available.');
  }

  const res = await api.analyzeTrackFromDisk(filePath, {
    forceRescan: options?.forceRescan,
    preservedMeta: options?.preservedMeta
      ? {
          bpm: options.preservedMeta.bpm,
          beatOffsetSec: options.preservedMeta.beatOffsetSec,
          manualBeatgrid: options.preservedMeta.manualBeatgrid,
          musicalKey: options.preservedMeta.musicalKey,
          camelotCode: options.preservedMeta.camelotCode,
        }
      : undefined,
  });

  const cleanTitle = options?.preservedMeta?.name ?? res.fileName.replace(/\.[^/.]+$/, '');

  return {
    id: options?.id ?? `trk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name: cleanTitle,
    fileName: res.fileName,
    relativePath: options?.relativePath,
    localFilePath: res.filePath,
    mediaUrl: res.mediaUrl,
    fileSize: res.fileSize,
    lastModified: res.lastModified,
    duration: res.duration,
    sampleRate: res.sampleRate,
    channels: res.channels,
    // Deliberately omitted on Desktop so 50+ tracks consume ~0 MB of Chromium audio heap!
    audioBuffer: undefined,
    waveformPeaks: uint8ToFloat32(res.peaksBytes),
    waveformBands: {
      low: uint8ToFloat32(res.lowBytes),
      mid: uint8ToFloat32(res.midBytes),
      high: uint8ToFloat32(res.highBytes),
    },
    bpm: res.bpm,
    beatOffsetSec: res.beatOffsetSec,
    manualBeatgrid: res.manualBeatgrid ? true : undefined,
    musicalKey: res.musicalKey,
    camelotCode: res.camelotCode,
    orderIndex: options?.preservedMeta?.orderIndex ?? orderIndex,
  };
}

/**
 * Converts a Desktop folder scan result into standard `FolderAudioFile[]` entries.
 */
export function mapDesktopFolderScanToFiles(scan: DesktopFolderScanResult): FolderAudioFile[] {
  return scan.files.map((item) => ({
    fileName: item.fileName,
    relativePath: item.relativePath,
    localFilePath: item.filePath,
    mediaUrl: item.mediaUrl,
    fileSize: item.fileSize,
    lastModified: item.lastModified,
    artist: item.artist,
    analysis: item.analysis,
  }));
}
