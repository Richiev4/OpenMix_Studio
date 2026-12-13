import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { app } from 'electron';

export interface CachedTrackData {
  version: 1;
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
  bucketCount: number;
  peaksB64: string;
  lowB64: string;
  midB64: string;
  highB64: string;
}

export interface DecodedCachedTrackData {
  duration: number;
  sampleRate: number;
  channels: number;
  bpm: number;
  beatOffsetSec: number;
  manualBeatgrid?: boolean;
  musicalKey: string;
  camelotCode: string;
  analyzedAt: number;
  peaks: Float32Array;
  low: Float32Array;
  mid: Float32Array;
  high: Float32Array;
}

function getCacheDir(): string {
  const dir = path.join(app.getPath('userData'), 'track-cache-v1');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getCacheFilePath(fileName: string, fileSize: number, lastModified: number): string {
  const key = `v1::${fileName.toLowerCase()}::${fileSize}::${Math.round(lastModified)}`;
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  return path.join(getCacheDir(), `${hash}.json`);
}

function float32ToBase64(arr: Float32Array): string {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function base64ToFloat32(b64: string, expectedLen: number): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  const aligned = new ArrayBuffer(buf.byteLength);
  new Uint8Array(aligned).set(buf);
  const floats = new Float32Array(aligned);
  if (floats.length === expectedLen) return floats;
  const out = new Float32Array(expectedLen);
  out.set(floats.subarray(0, expectedLen));
  return out;
}

export async function readTrackDiskCache(
  fileName: string,
  fileSize: number,
  lastModified: number
): Promise<DecodedCachedTrackData | null> {
  const cachePath = getCacheFilePath(fileName, fileSize, lastModified);
  try {
    const raw = await fs.promises.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as CachedTrackData;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.duration !== 'number' ||
      !parsed.peaksB64 ||
      !parsed.bucketCount
    ) {
      return null;
    }

    return {
      duration: parsed.duration,
      sampleRate: parsed.sampleRate || 44100,
      channels: parsed.channels || 2,
      bpm: parsed.bpm,
      beatOffsetSec: parsed.beatOffsetSec,
      manualBeatgrid: parsed.manualBeatgrid ? true : undefined,
      musicalKey: parsed.musicalKey,
      camelotCode: parsed.camelotCode,
      analyzedAt: parsed.analyzedAt || Date.now(),
      peaks: base64ToFloat32(parsed.peaksB64, parsed.bucketCount),
      low: base64ToFloat32(parsed.lowB64, parsed.bucketCount),
      mid: base64ToFloat32(parsed.midB64, parsed.bucketCount),
      high: base64ToFloat32(parsed.highB64, parsed.bucketCount),
    };
  } catch {
    return null;
  }
}

export async function writeTrackDiskCache(
  fileName: string,
  fileSize: number,
  lastModified: number,
  data: DecodedCachedTrackData
): Promise<void> {
  const cachePath = getCacheFilePath(fileName, fileSize, lastModified);
  const payload: CachedTrackData = {
    version: 1,
    fileName,
    fileSize,
    lastModified: Math.round(lastModified),
    duration: data.duration,
    sampleRate: data.sampleRate,
    channels: data.channels,
    bpm: data.bpm,
    beatOffsetSec: data.beatOffsetSec,
    manualBeatgrid: data.manualBeatgrid ? true : undefined,
    musicalKey: data.musicalKey,
    camelotCode: data.camelotCode,
    analyzedAt: data.analyzedAt,
    bucketCount: data.peaks.length,
    peaksB64: float32ToBase64(data.peaks),
    lowB64: float32ToBase64(data.low),
    midB64: float32ToBase64(data.mid),
    highB64: float32ToBase64(data.high),
  };

  try {
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
    await fs.promises.rename(tmpPath, cachePath);
  } catch {
    // Non-fatal cache write error
  }
}

export async function updateCachedTrackBeatMeta(
  fileName: string,
  fileSize: number,
  lastModified: number,
  patch: {
    bpm?: number;
    beatOffsetSec?: number;
    manualBeatgrid?: boolean;
    musicalKey?: string;
    camelotCode?: string;
  }
): Promise<void> {
  const existing = await readTrackDiskCache(fileName, fileSize, lastModified);
  if (!existing) return;
  await writeTrackDiskCache(fileName, fileSize, lastModified, {
    ...existing,
    ...patch,
    analyzedAt: Date.now(),
  });
}

export interface DesktopSettings {
  djFolderPath?: string;
}

function getSettingsPath(): string {
  return path.join(app.getPath('userData'), 'desktop-settings.json');
}

export async function loadDesktopSettings(): Promise<DesktopSettings> {
  try {
    const raw = await fs.promises.readFile(getSettingsPath(), 'utf8');
    return JSON.parse(raw) as DesktopSettings;
  } catch {
    return {};
  }
}

export async function saveDesktopSettings(settings: DesktopSettings): Promise<void> {
  try {
    await fs.promises.writeFile(getSettingsPath(), JSON.stringify(settings, null, 2), 'utf8');
  } catch {
    // Ignore settings write failure
  }
}
