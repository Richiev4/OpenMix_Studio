import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { dialog, type BrowserWindow } from 'electron';
import { resolveFfmpegPath } from './ffmpegPath';

export type DesktopExportFormat = 'wav16' | 'wav24' | 'mp3' | 'aac' | 'webm';

interface ExportSession {
  id: string;
  outputPath: string;
  format: DesktopExportFormat;
  bitrateKbps: number;
  sampleRate: number;
  channels: number;
  normalize: boolean;
  totalDurationSec: number;
  tempPcmPath: string | null;
  tempWriteStream: fs.WriteStream | null;
  ffmpegProc: ChildProcess | null;
  ffmpegStderr: string;
  ffmpegExitPromise: Promise<void> | null;
  maxPeak: number;
  writtenFrames: number;
  cancelled: boolean;
}

const activeSessions = new Map<string, ExportSession>();

function getFormatMeta(format: DesktopExportFormat): {
  extension: string;
  filterName: string;
} {
  switch (format) {
    case 'wav24':
      return { extension: 'wav', filterName: 'WAV 24-bit Lossless Audio' };
    case 'wav16':
      return { extension: 'wav', filterName: 'WAV 16-bit Audio' };
    case 'mp3':
      return { extension: 'mp3', filterName: 'MP3 Audio' };
    case 'aac':
      return { extension: 'm4a', filterName: 'AAC (M4A) Audio' };
    case 'webm':
      return { extension: 'webm', filterName: 'WebM Opus Audio' };
  }
}

function buildCodecArgs(format: DesktopExportFormat, bitrateKbps: number): string[] {
  switch (format) {
    case 'wav24':
      return ['-c:a', 'pcm_s24le', '-rf64', 'auto'];
    case 'wav16':
      return ['-c:a', 'pcm_s16le', '-rf64', 'auto'];
    case 'mp3':
      return ['-c:a', 'libmp3lame', '-b:a', `${bitrateKbps}k`];
    case 'aac':
      return ['-c:a', 'aac', '-b:a', `${bitrateKbps}k`, '-movflags', '+faststart'];
    case 'webm':
      return ['-c:a', 'libopus', '-b:a', `${bitrateKbps}k`];
  }
}

export async function chooseDesktopExportPath(
  win: BrowserWindow | null,
  defaultName: string,
  format: DesktopExportFormat
): Promise<{ outputPath: string; extension: string } | null> {
  const meta = getFormatMeta(format);
  const cleanName = (defaultName.trim() || 'openmix-mixdown').replace(/[^a-zA-Z0-9 _-]/g, '-');
  const defaultFile = `${cleanName}.${meta.extension}`;

  const opts: Electron.SaveDialogOptions = {
    title: 'Save Master Mixdown',
    defaultPath: defaultFile,
    filters: [{ name: meta.filterName, extensions: [meta.extension] }],
  };

  const result = win
    ? await dialog.showSaveDialog(win, opts)
    : await dialog.showSaveDialog(opts);

  if (result.canceled || !result.filePath) {
    return null;
  }

  let finalPath = result.filePath;
  if (!finalPath.toLowerCase().endsWith(`.${meta.extension}`)) {
    finalPath = `${finalPath}.${meta.extension}`;
  }

  return { outputPath: finalPath, extension: meta.extension };
}

function spawnFfmpegEncoder(
  args: string[],
  onProgressSec?: (sec: number) => void
): { proc: ChildProcess; exitPromise: Promise<void>; getStderr: () => string } {
  const ffmpeg = resolveFfmpegPath();
  const proc = spawn(ffmpeg, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderrBuf = (stderrBuf + text).slice(-6000);
    if (onProgressSec) {
      const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
      if (m) {
        const sec =
          Number.parseInt(m[1], 10) * 3600 +
          Number.parseInt(m[2], 10) * 60 +
          Number.parseFloat(m[3]);
        if (Number.isFinite(sec)) {
          onProgressSec(sec);
        }
      }
    }
  });

  const exitPromise = new Promise<void>((resolve, reject) => {
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg encoding failed (exit ${code}): ${stderrBuf.trim().slice(-400)}`));
      }
    });
  });

  return { proc, exitPromise, getStderr: () => stderrBuf };
}

export async function startDesktopExportSession(params: {
  sessionId: string;
  outputPath: string;
  format: DesktopExportFormat;
  bitrateKbps: number;
  sampleRate: number;
  channels: number;
  normalize: boolean;
  totalDurationSec: number;
}): Promise<void> {
  // Ensure output directory exists
  await fs.promises.mkdir(path.dirname(params.outputPath), { recursive: true });

  const session: ExportSession = {
    id: params.sessionId,
    outputPath: params.outputPath,
    format: params.format,
    bitrateKbps: params.bitrateKbps,
    sampleRate: params.sampleRate,
    channels: params.channels,
    normalize: params.normalize,
    totalDurationSec: Math.max(0.1, params.totalDurationSec),
    tempPcmPath: null,
    tempWriteStream: null,
    ffmpegProc: null,
    ffmpegStderr: '',
    ffmpegExitPromise: null,
    maxPeak: 0,
    writtenFrames: 0,
    cancelled: false,
  };

  if (params.normalize) {
    // Pass 1 streams raw 32-bit float stereo PCM directly to a temp disk file while tracking peak
    const tempPath = path.join(
      os.tmpdir(),
      `openmix-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.f32`
    );
    session.tempPcmPath = tempPath;
    session.tempWriteStream = fs.createWriteStream(tempPath, { highWaterMark: 1024 * 1024 });
  } else {
    // Single-pass direct stream into FFmpeg stdin -> final file on disk
    const args = [
      '-y',
      '-f',
      'f32le',
      '-ar',
      String(params.sampleRate),
      '-ac',
      String(params.channels),
      '-i',
      'pipe:0',
      ...buildCodecArgs(params.format, params.bitrateKbps),
      params.outputPath,
    ];
    const { proc, exitPromise } = spawnFfmpegEncoder(args);
    session.ffmpegProc = proc;
    session.ffmpegExitPromise = exitPromise;
  }

  activeSessions.set(params.sessionId, session);
}

function writeWithBackpressure(stream: NodeJS.WritableStream, buf: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.removeListener('error', onError);
      stream.removeListener('drain', onDrain);
    };

    stream.once('error', onError);
    const ok = stream.write(buf);
    if (ok) {
      cleanup();
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

export async function writeDesktopExportChunk(
  sessionId: string,
  pcmBytes: Uint8Array
): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (!session || session.cancelled) {
    throw new Error('Export session is not active.');
  }

  const buf = Buffer.from(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);

  if (session.normalize) {
    // Track global peak directly on the incoming f32le chunk without retaining it in RAM
    const sampleCount = Math.floor(buf.byteLength / 4);
    const floatView = new Float32Array(buf.buffer, buf.byteOffset, sampleCount);
    let peak = session.maxPeak;
    for (let i = 0; i < sampleCount; i++) {
      const a = Math.abs(floatView[i]);
      if (a > peak) peak = a;
    }
    session.maxPeak = peak;
    session.writtenFrames += Math.floor(sampleCount / Math.max(1, session.channels));

    if (!session.tempWriteStream) {
      throw new Error('Temporary export stream is closed.');
    }
    await writeWithBackpressure(session.tempWriteStream, buf);
    return;
  }

  if (!session.ffmpegProc || !session.ffmpegProc.stdin) {
    throw new Error('FFmpeg stdin stream is not available.');
  }
  await writeWithBackpressure(session.ffmpegProc.stdin, buf);
}

async function cleanupTempFile(tempPath: string | null): Promise<void> {
  if (!tempPath) return;
  try {
    await fs.promises.unlink(tempPath);
  } catch {
    // Ignore cleanup errors
  }
}

export async function finishDesktopExportSession(
  sessionId: string,
  onEncodeProgress?: (pct: number) => void
): Promise<{ outputPath: string }> {
  const session = activeSessions.get(sessionId);
  if (!session) {
    throw new Error('Export session not found.');
  }

  try {
    if (session.normalize && session.tempWriteStream && session.tempPcmPath) {
      // Close Pass 1 temp file cleanly
      await new Promise<void>((resolve, reject) => {
        session.tempWriteStream!.once('error', reject);
        session.tempWriteStream!.end(() => resolve());
      });
      session.tempWriteStream = null;

      if (session.cancelled) {
        throw new Error('Export cancelled.');
      }

      // Compute peak-normalization gain to -0.5 dBFS
      const targetLinear = Math.pow(10, -0.5 / 20);
      const gain =
        session.maxPeak > 0.00001 ? targetLinear / session.maxPeak : 1.0;

      const filterArgs =
        Math.abs(gain - 1.0) > 0.0005
          ? ['-af', `volume=${gain.toFixed(6)},alimiter=limit=0.995`]
          : [];

      const args = [
        '-y',
        '-f',
        'f32le',
        '-ar',
        String(session.sampleRate),
        '-ac',
        String(session.channels),
        '-i',
        session.tempPcmPath,
        ...filterArgs,
        ...buildCodecArgs(session.format, session.bitrateKbps),
        session.outputPath,
      ];

      const renderedDurSec =
        session.writtenFrames > 0
          ? session.writtenFrames / session.sampleRate
          : session.totalDurationSec;

      const { proc, exitPromise } = spawnFfmpegEncoder(args, (sec) => {
        onEncodeProgress?.(Math.min(0.99, Math.max(0, sec / Math.max(0.1, renderedDurSec))));
      });
      session.ffmpegProc = proc;
      session.ffmpegExitPromise = exitPromise;

      await exitPromise;
      onEncodeProgress?.(1);
      return { outputPath: session.outputPath };
    }

    if (session.ffmpegProc && session.ffmpegProc.stdin && session.ffmpegExitPromise) {
      session.ffmpegProc.stdin.end();
      await session.ffmpegExitPromise;
      onEncodeProgress?.(1);
      return { outputPath: session.outputPath };
    }

    throw new Error('Export session was not properly initialized.');
  } finally {
    await cleanupTempFile(session.tempPcmPath);
    activeSessions.delete(sessionId);
  }
}

export async function cancelDesktopExportSession(sessionId: string): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (!session) return;
  session.cancelled = true;
  try {
    session.tempWriteStream?.destroy();
  } catch {
    // Ignore
  }
  try {
    session.ffmpegProc?.kill('SIGKILL');
  } catch {
    // Ignore
  }
  await cleanupTempFile(session.tempPcmPath);
  activeSessions.delete(sessionId);
}
