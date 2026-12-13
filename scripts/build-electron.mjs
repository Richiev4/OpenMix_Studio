import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as esbuild from 'esbuild';
import ffmpegStatic from 'ffmpeg-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist-electron');
const buildDir = path.join(rootDir, 'build');

/**
 * Generates a proper multi-resolution Windows .ico (256, 64, 48, 32, 16 px)
 * from the high-res app PNG using bundled ffmpeg-static so Windows Explorer,
 * taskbar, and NSIS installer icons look crisp at every DPI scaling.
 */
function buildWindowsIconFromPng(pngPath, icoPath) {
  if (!fs.existsSync(pngPath)) {
    console.warn(`[build-electron] Warning: source icon PNG not found at ${pngPath}`);
    return;
  }

  const ffmpeg = typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic) ? ffmpegStatic : null;
  const sizes = [256, 64, 48, 32, 16];
  const pngBuffers = [];

  if (ffmpeg) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmix-ico-'));
    try {
      for (const size of sizes) {
        const tmpPng = path.join(tmpDir, `icon-${size}.png`);
        execFileSync(
          ffmpeg,
          [
            '-y',
            '-v',
            'error',
            '-i',
            pngPath,
            '-vf',
            `scale=${size}:${size}:flags=lanczos`,
            tmpPng,
          ],
          { windowsHide: true }
        );
        pngBuffers.push({ size, data: fs.readFileSync(tmpPng) });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    pngBuffers.push({ size: 256, data: fs.readFileSync(pngPath) });
  }

  const count = pngBuffers.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(count, 4); // Image count

  let offset = headerSize;
  for (let i = 0; i < count; i++) {
    const { size, data } = pngBuffers[i];
    const entryOffset = 6 + i * 16;
    const dim = size >= 256 ? 0 : size;
    header.writeUInt8(dim, entryOffset + 0); // Width
    header.writeUInt8(dim, entryOffset + 1); // Height
    header.writeUInt8(0, entryOffset + 2); // Color palette
    header.writeUInt8(0, entryOffset + 3); // Reserved
    header.writeUInt16LE(1, entryOffset + 4); // Color planes
    header.writeUInt16LE(32, entryOffset + 6); // Bits per pixel
    header.writeUInt32LE(data.length, entryOffset + 8); // Image data size
    header.writeUInt32LE(offset, entryOffset + 12); // Offset to image data
    offset += data.length;
  }

  fs.mkdirSync(path.dirname(icoPath), { recursive: true });
  fs.writeFileSync(icoPath, Buffer.concat([header, ...pngBuffers.map((p) => p.data)]));
  console.log(`[build-electron] Generated multi-res Windows icon: ${path.relative(rootDir, icoPath)}`);
}

async function run() {
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(buildDir, { recursive: true });

  const iconPng = path.join(rootDir, 'public', 'assets', 'aistudio', 'OpenMisStudioIcon_e735f337.png');
  const iconIco = path.join(buildDir, 'icon.ico');
  buildWindowsIconFromPng(iconPng, iconIco);

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'electron', 'main.ts')],
    outfile: path.join(outDir, 'main.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron', 'ffmpeg-static'],
    sourcemap: false,
    logLevel: 'info',
  });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'electron', 'preload.ts')],
    outfile: path.join(outDir, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron'],
    sourcemap: false,
    logLevel: 'info',
  });

  console.log('[build-electron] Successfully compiled dist-electron/main.cjs & preload.cjs');
}

run().catch((err) => {
  console.error('[build-electron] Failed:', err);
  process.exit(1);
});
