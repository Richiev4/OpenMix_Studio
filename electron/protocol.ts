import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { protocol } from 'electron';

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
};

export function isAllowedAudioPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return Boolean(AUDIO_MIME_BY_EXT[ext]);
}

export function buildMediaUrl(filePath: string): string {
  return `media://local/?path=${encodeURIComponent(path.resolve(filePath))}`;
}

/**
 * Must be called before `app.whenReady()` so Chromium treats `media://`
 * as a streamable, range-capable, CORS-safe audio source for Web Audio API.
 */
export function registerMediaProtocolScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'media',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ]);
}

function nodeStreamToWebStream(nodeStream: fs.ReadStream): ReadableStream<Uint8Array> {
  return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
}

/**
 * Registers the `media://` handler after `app.whenReady()`, supporting full HTTP
 * byte-range requests (`206 Partial Content`) so HTML5 `<audio>` elements stream
 * multi-hour audio files straight from disk with instant seeking and tiny RAM usage.
 */
export function registerMediaProtocolHandler(): void {
  protocol.handle('media', async (request) => {
    try {
      const parsed = new URL(request.url);
      const rawPath = parsed.searchParams.get('path');
      if (!rawPath) {
        return new Response('Missing audio file path', { status: 400 });
      }

      const resolvedPath = path.resolve(rawPath);
      if (!isAllowedAudioPath(resolvedPath)) {
        return new Response('Unsupported media file type', { status: 403 });
      }

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(resolvedPath);
      } catch {
        return new Response('Audio file not found', { status: 404 });
      }

      if (!stat.isFile()) {
        return new Response('Target is not a file', { status: 403 });
      }

      const totalSize = stat.size;
      const ext = path.extname(resolvedPath).toLowerCase();
      const contentType = AUDIO_MIME_BY_EXT[ext] ?? 'application/octet-stream';
      const rangeHeader = request.headers.get('range');

      const baseHeaders: Record<string, string> = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      };

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!match) {
          return new Response('Invalid Range header', {
            status: 416,
            headers: {
              ...baseHeaders,
              'Content-Range': `bytes */${totalSize}`,
            },
          });
        }

        let start = match[1] ? Number.parseInt(match[1], 10) : 0;
        let end = match[2] ? Number.parseInt(match[2], 10) : totalSize - 1;

        if (!match[1] && match[2]) {
          // Suffix byte range: bytes=-500
          const suffixLen = Number.parseInt(match[2], 10);
          start = Math.max(0, totalSize - suffixLen);
          end = totalSize - 1;
        }

        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= totalSize ||
          end < start
        ) {
          return new Response('Requested range not satisfiable', {
            status: 416,
            headers: {
              ...baseHeaders,
              'Content-Range': `bytes */${totalSize}`,
            },
          });
        }

        end = Math.min(end, totalSize - 1);
        const chunkSize = end - start + 1;
        const stream = fs.createReadStream(resolvedPath, {
          start,
          end,
          highWaterMark: 256 * 1024,
        });

        return new Response(nodeStreamToWebStream(stream), {
          status: 206,
          headers: {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Content-Length': String(chunkSize),
          },
        });
      }

      const fullStream = fs.createReadStream(resolvedPath, {
        highWaterMark: 256 * 1024,
      });

      return new Response(nodeStreamToWebStream(fullStream), {
        status: 200,
        headers: {
          ...baseHeaders,
          'Content-Length': String(totalSize),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to stream audio file';
      return new Response(msg, { status: 500 });
    }
  });
}
