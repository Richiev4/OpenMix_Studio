import fs from 'fs';
import path from 'path';
import ffmpegStatic from 'ffmpeg-static';

let cachedPath: string | null = null;

/**
 * Resolves the bundled FFmpeg binary path reliably in both development
 * and packaged Electron (`app.asar.unpacked`) builds.
 */
export function resolveFfmpegPath(): string {
  if (cachedPath && fs.existsSync(cachedPath)) {
    return cachedPath;
  }

  const raw = typeof ffmpegStatic === 'string' ? ffmpegStatic : '';
  if (!raw) {
    throw new Error('Bundled FFmpeg binary could not be located.');
  }

  // Packaged Electron apps unpack native binaries into app.asar.unpacked
  const unpacked = raw.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
  if (fs.existsSync(unpacked)) {
    cachedPath = unpacked;
    return unpacked;
  }

  if (fs.existsSync(raw)) {
    cachedPath = raw;
    return raw;
  }

  // Fallback for Windows path normalization edge cases
  const resourcesFallback = path.join(
    process.resourcesPath ?? '',
    'app.asar.unpacked',
    'node_modules',
    'ffmpeg-static',
    process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  );
  if (fs.existsSync(resourcesFallback)) {
    cachedPath = resourcesFallback;
    return resourcesFallback;
  }

  throw new Error(`Bundled FFmpeg executable not found at: ${unpacked}`);
}
