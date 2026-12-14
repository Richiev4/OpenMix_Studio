import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  detectBeatOffsetForBuffer,
  detectBpmAndOffset,
  detectBpmAndOffsetAroundTime,
  detectMusicalKey,
} from '../src/audio/analysis';
import { extractArtistFromReader, type AudioByteReader } from '../src/audio/metadata';
import { resolveFfmpegPath } from './ffmpegPath';
import {
  readTrackDiskCache,
  updateCachedTrackBeatMeta,
  writeTrackDiskCache,
  type DecodedCachedTrackData,
} from './cache';
import { buildMediaUrl, isAllowedAudioPath } from './protocol';

const ANALYSIS_SAMPLE_RATE = 22050;
const WAVEFORM_BUCKETS = 1800;
const MAX_BPM_ANALYSIS_SEC = 600; // 10 minutes max for BPM/key buffer (~52 MB temporary in Node)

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

export interface DesktopFolderFileEntry {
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
}

export interface PcmWindowResult {
  sampleRate: number;
  channels: number;
  frameCount: number;
  leftBytes: Uint8Array;
  rightBytes: Uint8Array;
}

function float32ToUint8(arr: Float32Array): Uint8Array {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

function createPseudoAudioBuffer(mono: Float32Array, sampleRate: number, duration?: number): AudioBuffer {
  return {
    sampleRate,
    length: mono.length,
    duration: duration && duration > 0 ? duration : mono.length / sampleRate,
    numberOfChannels: 1,
    getChannelData: () => mono,
  } as unknown as AudioBuffer;
}

/**
 * Fast metadata probe via FFmpeg stderr parsing (~30ms, zero audio decoding).
 */
export function probeAudioMetadata(filePath: string): Promise<{
  duration: number;
  sampleRate: number;
  channels: number;
}> {
  return new Promise((resolve) => {
    const ffmpeg = resolveFfmpegPath();
    const proc = spawn(ffmpeg, ['-hide_banner', '-i', filePath], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });

    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('error', () => {
      resolve({ duration: 0, sampleRate: 44100, channels: 2 });
    });

    proc.on('close', () => {
      let duration = 0;
      const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (durMatch) {
        duration =
          Number.parseInt(durMatch[1], 10) * 3600 +
          Number.parseInt(durMatch[2], 10) * 60 +
          Number.parseFloat(durMatch[3]);
      }

      let sampleRate = 44100;
      const srMatch = /Audio:[^\n]*?(\d+)\s*Hz/i.exec(stderr);
      if (srMatch) {
        const parsed = Number.parseInt(srMatch[1], 10);
        if (parsed >= 8000 && parsed <= 384000) {
          sampleRate = parsed;
        }
      }

      let channels = 2;
      if (/Audio:[^\n]*?\bmono\b/i.test(stderr)) {
        channels = 1;
      }

      resolve({ duration, sampleRate, channels });
    });
  });
}

/**
 * Streams an audio file through FFmpeg at 22.05 kHz mono f32le to compute:
 *  - 1,800-bucket RGB waveform peaks (computed in a true streaming pass -> constant <2 MB RAM)
 *  - Temporary mono analysis buffer (capped to 10 min) for Mixxx BPM/beatgrid + Musical Key
 * Never loads uncompressed audio into Electron's Chromium renderer memory.
 */
async function streamAnalyzeTrackWithFfmpeg(
  filePath: string,
  options?: { skipBpmKey?: boolean }
): Promise<DecodedCachedTrackData> {
  const probed = await probeAudioMetadata(filePath);
  const ffmpeg = resolveFfmpegPath();

  const estimatedSamples =
    probed.duration > 0 ? Math.max(WAVEFORM_BUCKETS, Math.ceil(probed.duration * ANALYSIS_SAMPLE_RATE)) : 0;

  // Streaming waveform state
  const peaks = new Float32Array(WAVEFORM_BUCKETS);
  const low = new Float32Array(WAVEFORM_BUCKETS);
  const mid = new Float32Array(WAVEFORM_BUCKETS);
  const high = new Float32Array(WAVEFORM_BUCKETS);

  // Fallback fine bucket accumulator if probed duration was unavailable (e.g. VBR stream without header)
  const useDirectBuckets = estimatedSamples > 0;
  const fallbackBucketSize = 2048;
  const dynPeaks: number[] = [];
  const dynLow: number[] = [];
  const dynMid: number[] = [];
  const dynHigh: number[] = [];
  let dynCount = 0;
  let dynMaxAmp = 0;
  let dynMaxLow = 0;
  let dynMaxMid = 0;
  let dynMaxHigh = 0;

  const lpAlpha = Math.min(1, (2 * Math.PI * 250) / ANALYSIS_SAMPLE_RATE);
  const hpAlpha = Math.min(1, (2 * Math.PI * 2500) / ANALYSIS_SAMPLE_RATE);
  let lpState = 0;
  let hpState = 0;
  let prevSample = 0;

  // Bounded analysis PCM capture (up to 10 minutes at 22.05 kHz mono)
  const maxCaptureSamples = options?.skipBpmKey
    ? 0
    : Math.min(
        MAX_BPM_ANALYSIS_SEC * ANALYSIS_SAMPLE_RATE,
        estimatedSamples > 0 ? estimatedSamples + ANALYSIS_SAMPLE_RATE * 2 : MAX_BPM_ANALYSIS_SEC * ANALYSIS_SAMPLE_RATE
      );
  const captureChunks: Float32Array[] = [];
  let capturedSamples = 0;
  let totalDecodedSamples = 0;

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(
      ffmpeg,
      [
        '-v',
        'error',
        '-i',
        filePath,
        '-vn',
        '-sn',
        '-dn',
        '-f',
        'f32le',
        '-ac',
        '1',
        '-ar',
        String(ANALYSIS_SAMPLE_RATE),
        'pipe:1',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    let stderrBuf = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString('utf8')).slice(-2000);
    });

    let leftover: Buffer = Buffer.alloc(0);

    proc.stdout.on('data', (chunk: Buffer) => {
      const data = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
      const usableBytes = data.length - (data.length % 4);
      leftover = usableBytes < data.length ? data.subarray(usableBytes) : Buffer.alloc(0);
      if (usableBytes === 0) return;

      const sampleCount = usableBytes / 4;
      // Copy into an aligned Float32Array if byteOffset isn't 4-byte aligned
      let samples: Float32Array;
      if (data.byteOffset % 4 === 0) {
        samples = new Float32Array(data.buffer, data.byteOffset, sampleCount);
      } else {
        const aligned = new ArrayBuffer(usableBytes);
        new Uint8Array(aligned).set(data.subarray(0, usableBytes));
        samples = new Float32Array(aligned);
      }

      if (maxCaptureSamples > 0 && capturedSamples < maxCaptureSamples) {
        const take = Math.min(sampleCount, maxCaptureSamples - capturedSamples);
        const copy = new Float32Array(take);
        copy.set(samples.subarray(0, take));
        captureChunks.push(copy);
        capturedSamples += take;
      }

      if (useDirectBuckets) {
        for (let i = 0; i < sampleCount; i++) {
          const sample = samples[i];
          const globalIdx = totalDecodedSamples + i;
          const b = Math.min(
            WAVEFORM_BUCKETS - 1,
            Math.floor((globalIdx * WAVEFORM_BUCKETS) / estimatedSamples)
          );

          const abs = sample < 0 ? -sample : sample;
          if (abs > peaks[b]) peaks[b] = abs > 1 ? 1 : abs;

          lpState += lpAlpha * (sample - lpState);
          hpState = (1 - hpAlpha) * (hpState + sample - prevSample);
          prevSample = sample;
          const midSample = sample - lpState - hpState;

          const absLow = lpState < 0 ? -lpState : lpState;
          const absMid = midSample < 0 ? -midSample : midSample;
          const absHigh = hpState < 0 ? -hpState : hpState;

          if (absLow > low[b]) low[b] = absLow > 1 ? 1 : absLow;
          if (absMid > mid[b]) mid[b] = absMid > 1 ? 1 : absMid;
          if (absHigh > high[b]) high[b] = absHigh > 1 ? 1 : absHigh;
        }
      } else {
        for (let i = 0; i < sampleCount; i++) {
          const sample = samples[i];
          const abs = sample < 0 ? -sample : sample;
          if (abs > dynMaxAmp) dynMaxAmp = abs;

          lpState += lpAlpha * (sample - lpState);
          hpState = (1 - hpAlpha) * (hpState + sample - prevSample);
          prevSample = sample;
          const midSample = sample - lpState - hpState;

          const absLow = lpState < 0 ? -lpState : lpState;
          const absMid = midSample < 0 ? -midSample : midSample;
          const absHigh = hpState < 0 ? -hpState : hpState;

          if (absLow > dynMaxLow) dynMaxLow = absLow;
          if (absMid > dynMaxMid) dynMaxMid = absMid;
          if (absHigh > dynMaxHigh) dynMaxHigh = absHigh;

          dynCount++;
          if (dynCount >= fallbackBucketSize) {
            dynPeaks.push(Math.min(1, dynMaxAmp));
            dynLow.push(Math.min(1, dynMaxLow));
            dynMid.push(Math.min(1, dynMaxMid));
            dynHigh.push(Math.min(1, dynMaxHigh));
            dynCount = 0;
            dynMaxAmp = 0;
            dynMaxLow = 0;
            dynMaxMid = 0;
            dynMaxHigh = 0;
          }
        }
      }

      totalDecodedSamples += sampleCount;
    });

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0 && totalDecodedSamples > 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg failed to analyze audio (${code}): ${stderrBuf.trim()}`));
      }
    });
  });

  if (!useDirectBuckets) {
    if (dynCount > 0) {
      dynPeaks.push(Math.min(1, dynMaxAmp));
      dynLow.push(Math.min(1, dynMaxLow));
      dynMid.push(Math.min(1, dynMaxMid));
      dynHigh.push(Math.min(1, dynMaxHigh));
    }
    const srcLen = Math.max(1, dynPeaks.length);
    for (let b = 0; b < WAVEFORM_BUCKETS; b++) {
      const s0 = Math.floor((b * srcLen) / WAVEFORM_BUCKETS);
      const s1 = Math.max(s0 + 1, Math.floor(((b + 1) * srcLen) / WAVEFORM_BUCKETS));
      let p = 0;
      let l = 0;
      let m = 0;
      let h = 0;
      for (let i = s0; i < Math.min(srcLen, s1); i++) {
        if (dynPeaks[i] > p) p = dynPeaks[i];
        if (dynLow[i] > l) l = dynLow[i];
        if (dynMid[i] > m) m = dynMid[i];
        if (dynHigh[i] > h) h = dynHigh[i];
      }
      peaks[b] = p;
      low[b] = l;
      mid[b] = m;
      high[b] = h;
    }
  }

  const decodedDuration = totalDecodedSamples / ANALYSIS_SAMPLE_RATE;
  const finalDuration = decodedDuration > 0.05 ? decodedDuration : probed.duration;

  let bpm = 120;
  let beatOffsetSec = 0;
  let musicalKey = 'Am';
  let camelotCode = '8A';

  if (!options?.skipBpmKey && capturedSamples > 2048) {
    const mono = new Float32Array(capturedSamples);
    let offset = 0;
    for (const part of captureChunks) {
      mono.set(part, offset);
      offset += part.length;
    }
    // Release chunk references early
    captureChunks.length = 0;

    const pseudoBuf = createPseudoAudioBuffer(mono, ANALYSIS_SAMPLE_RATE, capturedSamples / ANALYSIS_SAMPLE_RATE);
    const beatRes = detectBpmAndOffset(pseudoBuf);
    const keyRes = detectMusicalKey(pseudoBuf);
    bpm = beatRes.bpm;
    beatOffsetSec = beatRes.beatOffsetSec;
    musicalKey = keyRes.musicalKey;
    camelotCode = keyRes.camelotCode;
  }

  return {
    duration: finalDuration,
    sampleRate: probed.sampleRate || 44100,
    channels: probed.channels || 2,
    bpm,
    beatOffsetSec,
    musicalKey,
    camelotCode,
    analyzedAt: Date.now(),
    peaks,
    low,
    mid,
    high,
  };
}

export async function analyzeTrackFromDisk(
  filePath: string,
  options?: {
    forceRescan?: boolean;
    preservedMeta?: {
      bpm: number;
      beatOffsetSec: number;
      manualBeatgrid?: boolean;
      musicalKey: string;
      camelotCode: string;
    };
  }
): Promise<DesktopTrackAnalysisResult> {
  const resolvedPath = path.resolve(filePath);
  const stat = await fs.promises.stat(resolvedPath);
  const fileName = path.basename(resolvedPath);
  const fileSize = stat.size;
  const lastModified = Math.round(stat.mtimeMs);
  const mediaUrl = buildMediaUrl(resolvedPath);

  if (!options?.forceRescan) {
    const cached = await readTrackDiskCache(fileName, fileSize, lastModified);
    if (cached) {
      const bpm = options?.preservedMeta?.bpm ?? cached.bpm;
      const beatOffsetSec = options?.preservedMeta?.beatOffsetSec ?? cached.beatOffsetSec;
      const musicalKey = options?.preservedMeta?.musicalKey ?? cached.musicalKey;
      const camelotCode = options?.preservedMeta?.camelotCode ?? cached.camelotCode;
      const manualBeatgrid = options?.preservedMeta?.manualBeatgrid ?? cached.manualBeatgrid;
      return {
        filePath: resolvedPath,
        mediaUrl,
        fileName,
        fileSize,
        lastModified,
        duration: cached.duration,
        sampleRate: cached.sampleRate,
        channels: cached.channels,
        bpm,
        beatOffsetSec,
        manualBeatgrid,
        musicalKey,
        camelotCode,
        analyzedAt: cached.analyzedAt,
        fromCache: true,
        peaksBytes: float32ToUint8(cached.peaks),
        lowBytes: float32ToUint8(cached.low),
        midBytes: float32ToUint8(cached.mid),
        highBytes: float32ToUint8(cached.high),
      };
    }
  }

  const skipBpmKey = Boolean(options?.preservedMeta && !options?.forceRescan);
  const analyzed = await streamAnalyzeTrackWithFfmpeg(resolvedPath, { skipBpmKey });

  if (options?.preservedMeta && !options?.forceRescan) {
    analyzed.bpm = options.preservedMeta.bpm;
    analyzed.beatOffsetSec = options.preservedMeta.beatOffsetSec;
    analyzed.manualBeatgrid = options.preservedMeta.manualBeatgrid;
    analyzed.musicalKey = options.preservedMeta.musicalKey;
    analyzed.camelotCode = options.preservedMeta.camelotCode;
  }

  await writeTrackDiskCache(fileName, fileSize, lastModified, analyzed);

  return {
    filePath: resolvedPath,
    mediaUrl,
    fileName,
    fileSize,
    lastModified,
    duration: analyzed.duration,
    sampleRate: analyzed.sampleRate,
    channels: analyzed.channels,
    bpm: analyzed.bpm,
    beatOffsetSec: analyzed.beatOffsetSec,
    manualBeatgrid: analyzed.manualBeatgrid,
    musicalKey: analyzed.musicalKey,
    camelotCode: analyzed.camelotCode,
    analyzedAt: analyzed.analyzedAt,
    fromCache: false,
    peaksBytes: float32ToUint8(analyzed.peaks),
    lowBytes: float32ToUint8(analyzed.low),
    midBytes: float32ToUint8(analyzed.mid),
    highBytes: float32ToUint8(analyzed.high),
  };
}

/**
 * Decodes only a bounded stereo PCM window `[startSec, startSec + durationSec]` on demand
 * via fast-seeking FFmpeg. Used for active time-stretched clips, SuperZoom, Beatgrid Editor,
 * Auto-Align Overlap, and chunked mixdown export without ever holding full songs in RAM.
 */
export async function readPcmWindowFromDisk(
  filePath: string,
  startSec: number,
  durationSec: number,
  targetSampleRate = 44100
): Promise<PcmWindowResult> {
  const resolvedPath = path.resolve(filePath);
  const safeStart = Math.max(0, Number.isFinite(startSec) ? startSec : 0);
  const safeDuration = Math.max(0.05, Number.isFinite(durationSec) ? durationSec : 1);

  // Fast coarse input seek + accurate 0.25s post-input trim for sample accuracy across MP3/AAC/WAV
  const coarseSeek = Math.max(0, safeStart - 0.25);
  const fineTrim = safeStart - coarseSeek;

  const args: string[] = ['-v', 'error'];
  if (coarseSeek > 0.001) {
    args.push('-ss', coarseSeek.toFixed(6));
  }
  args.push('-i', resolvedPath);
  if (fineTrim > 0.0001) {
    args.push('-ss', fineTrim.toFixed(6));
  }
  args.push(
    '-t',
    safeDuration.toFixed(6),
    '-vn',
    '-sn',
    '-dn',
    '-f',
    'f32le',
    '-ac',
    '2',
    '-ar',
    String(targetSampleRate),
    'pipe:1'
  );

  const ffmpeg = resolveFfmpegPath();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(ffmpeg, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderrBuf = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString('utf8')).slice(-2000);
    });
    proc.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      totalBytes += chunk.length;
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg window decode failed (${code}): ${stderrBuf.trim()}`));
      }
    });
  });

  // 2 channels * 4 bytes/sample = 8 bytes per stereo frame
  const frameCount = Math.floor(totalBytes / 8);
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);

  if (frameCount > 0) {
    const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
    const aligned =
      combined.byteOffset % 4 === 0
        ? new Float32Array(combined.buffer, combined.byteOffset, frameCount * 2)
        : (() => {
            const ab = new ArrayBuffer(frameCount * 8);
            new Uint8Array(ab).set(combined.subarray(0, frameCount * 8));
            return new Float32Array(ab);
          })();

    for (let i = 0; i < frameCount; i++) {
      left[i] = aligned[i * 2];
      right[i] = aligned[i * 2 + 1];
    }
  }

  return {
    sampleRate: targetSampleRate,
    channels: 2,
    frameCount,
    leftBytes: float32ToUint8(left),
    rightBytes: float32ToUint8(right),
  };
}

/**
 * Decodes a temporary mono 22.05 kHz buffer for precision Beatgrid Editor operations
 * (re-detect BPM, detect around playhead, or auto-align beat offset) in Node.js without
 * retaining PCM audio in Chromium RAM.
 */
async function decodeMonoForBeatAnalysis(filePath: string): Promise<AudioBuffer> {
  const resolvedPath = path.resolve(filePath);
  const ffmpeg = resolveFfmpegPath();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = MAX_BPM_ANALYSIS_SEC * ANALYSIS_SAMPLE_RATE * 4;

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(
      ffmpeg,
      [
        '-v',
        'error',
        '-i',
        resolvedPath,
        '-t',
        String(MAX_BPM_ANALYSIS_SEC),
        '-vn',
        '-sn',
        '-dn',
        '-f',
        'f32le',
        '-ac',
        '1',
        '-ar',
        String(ANALYSIS_SAMPLE_RATE),
        'pipe:1',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    let stderrBuf = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString('utf8')).slice(-1500);
    });
    proc.stdout.on('data', (chunk: Buffer) => {
      if (totalBytes < maxBytes) {
        const remaining = maxBytes - totalBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        totalBytes += slice.length;
      }
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Beat analysis decode failed (${code}): ${stderrBuf.trim()}`));
    });
  });

  const sampleCount = Math.floor(totalBytes / 4);
  const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
  const ab = new ArrayBuffer(sampleCount * 4);
  new Uint8Array(ab).set(combined.subarray(0, sampleCount * 4));
  const mono = new Float32Array(ab);
  return createPseudoAudioBuffer(mono, ANALYSIS_SAMPLE_RATE, sampleCount / ANALYSIS_SAMPLE_RATE);
}

export async function detectBeatOffsetFromDisk(
  filePath: string,
  bpm: number,
  options?: { centerSec?: number; ignoreTrackStart?: boolean }
): Promise<number> {
  const pseudo = await decodeMonoForBeatAnalysis(filePath);
  return detectBeatOffsetForBuffer(pseudo, bpm, options);
}

export async function detectBpmFromDisk(
  filePath: string,
  centerSec?: number
): Promise<{ bpm: number; beatOffsetSec: number }> {
  const pseudo = await decodeMonoForBeatAnalysis(filePath);
  if (typeof centerSec === 'number' && Number.isFinite(centerSec)) {
    const res = detectBpmAndOffsetAroundTime(pseudo, centerSec);
    return { bpm: res.bpm, beatOffsetSec: res.beatOffsetSec };
  }
  return detectBpmAndOffset(pseudo);
}

export async function persistManualTrackMetaOnDisk(
  filePath: string,
  patch: {
    bpm?: number;
    beatOffsetSec?: number;
    manualBeatgrid?: boolean;
    musicalKey?: string;
    camelotCode?: string;
  }
): Promise<void> {
  try {
    const resolvedPath = path.resolve(filePath);
    const stat = await fs.promises.stat(resolvedPath);
    await updateCachedTrackBeatMeta(
      path.basename(resolvedPath),
      stat.size,
      Math.round(stat.mtimeMs),
      patch
    );
  } catch {
    // Non-fatal
  }
}

async function readArtistFromDiskPath(
  filePath: string,
  fileSize: number,
  fileName: string
): Promise<string | undefined> {
  if (fileSize < 12) return undefined;
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const handle = fh;
    const reader: AudioByteReader = {
      size: fileSize,
      async read(offset: number, length: number): Promise<Uint8Array> {
        if (offset >= fileSize || length <= 0) return new Uint8Array(0);
        const toRead = Math.min(length, fileSize - offset);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, offset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      },
    };
    return await extractArtistFromReader(reader, fileName);
  } catch {
    return undefined;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

/**
 * Recursively scans a Windows DJ Folder on disk and attaches any disk-cached BPM/Key analysis
 * plus embedded Artist metadata tags.
 */
export async function scanDjFolderOnDisk(folderPath: string): Promise<{
  folderPath: string;
  folderName: string;
  files: DesktopFolderFileEntry[];
}> {
  const resolvedRoot = path.resolve(folderPath);
  const folderName = path.basename(resolvedRoot) || resolvedRoot;
  const results: DesktopFolderFileEntry[] = [];

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile() && isAllowedAudioPath(entry.name)) {
        try {
          const stat = await fs.promises.stat(fullPath);
          const fileSize = stat.size;
          const lastModified = Math.round(stat.mtimeMs);
          const [cached, artist] = await Promise.all([
            readTrackDiskCache(entry.name, fileSize, lastModified),
            readArtistFromDiskPath(fullPath, fileSize, entry.name),
          ]);
          results.push({
            filePath: fullPath,
            mediaUrl: buildMediaUrl(fullPath),
            fileName: entry.name,
            relativePath: relPath,
            fileSize,
            lastModified,
            artist,
            analysis: cached
              ? {
                  bpm: cached.bpm,
                  beatOffsetSec: cached.beatOffsetSec,
                  manualBeatgrid: cached.manualBeatgrid,
                  musicalKey: cached.musicalKey,
                  camelotCode: cached.camelotCode,
                  duration: cached.duration,
                  analyzedAt: cached.analyzedAt,
                }
              : undefined,
          });
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  await walk(resolvedRoot, '');
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return {
    folderPath: resolvedRoot,
    folderName,
    files: results,
  };
}
