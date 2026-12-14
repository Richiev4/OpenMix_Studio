/**
 * Lightweight, zero-dependency audio metadata tag reader.
 * Reads only header/footer/container metadata slices to extract the embedded Artist tag
 * without decoding audio or loading full files into memory.
 *
 * Supported formats:
 *  - MP3 (ID3v2.2 / ID3v2.3 / ID3v2.4 TPE1/TP1/TPE2 + ID3v1 footer)
 *  - M4A / MP4 / AAC (ISO BMFF moov -> udta -> meta -> ilst -> ©ART / aART)
 *  - FLAC (VORBIS_COMMENT ARTIST / ALBUMARTIST)
 *  - OGG Vorbis / Opus (Vorbis comment header ARTIST / ALBUMARTIST)
 *  - WAV (RIFF LIST/INFO IART + embedded id3/ID3 chunk)
 *  - AIFF (FORM AUTH + embedded ID3 chunk)
 */

export interface AudioByteReader {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

const MAX_TAG_READ_BYTES = 512 * 1024;
const MAX_FRAME_TEXT_BYTES = 64 * 1024;

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint24BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readSynchsafe32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f)
  );
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  const end = Math.min(bytes.length, offset + length);
  let out = '';
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function decodeText(bytes: Uint8Array, encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'latin1'): string {
  if (bytes.length === 0) return '';
  try {
    const label = encoding === 'latin1' ? 'iso-8859-1' : encoding;
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }
}

function sanitizeTagString(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  // ID3v2.4 multi-value frames separate values with NUL; join non-empty segments cleanly
  const parts = raw
    .split('\0')
    .map((p) => p.replace(/[\u0000-\u001f\u007f]/g, ' ').trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const joined = parts.join(', ').replace(/\s+/g, ' ').trim();
  return joined.length > 0 ? joined : undefined;
}

function removeUnsync(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  let j = 0;
  for (let i = 0; i < bytes.length; i++) {
    out[j++] = bytes[i];
    if (bytes[i] === 0xff && i + 1 < bytes.length && bytes[i + 1] === 0x00) {
      i += 1;
    }
  }
  return out.subarray(0, j);
}

function decodeId3TextPayload(payload: Uint8Array): string | undefined {
  if (payload.length < 2) return undefined;
  const encodingByte = payload[0];
  const body = payload.subarray(1);

  if (encodingByte === 0) {
    return sanitizeTagString(decodeText(body, 'latin1'));
  }
  if (encodingByte === 1) {
    if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) {
      return sanitizeTagString(decodeText(body.subarray(2), 'utf-16le'));
    }
    if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) {
      return sanitizeTagString(decodeText(body.subarray(2), 'utf-16be'));
    }
    return sanitizeTagString(decodeText(body, 'utf-16le'));
  }
  if (encodingByte === 2) {
    return sanitizeTagString(decodeText(body, 'utf-16be'));
  }
  if (encodingByte === 3) {
    return sanitizeTagString(decodeText(body, 'utf-8'));
  }
  return sanitizeTagString(decodeText(payload, 'utf-8'));
}

/**
 * Parses an ID3v2 tag starting at `baseOffset` inside `reader`.
 * Skips oversized non-text frames (e.g. embedded APIC cover art) via direct offset jumps.
 */
async function parseId3v2Artist(
  reader: AudioByteReader,
  baseOffset: number,
  maxBound?: number
): Promise<string | undefined> {
  const header = await reader.read(baseOffset, 10);
  if (header.length < 10 || readAscii(header, 0, 3) !== 'ID3') return undefined;

  const versionMajor = header[3];
  if (versionMajor < 2 || versionMajor > 4) return undefined;
  const flags = header[5];
  const hasUnsync = (flags & 0x80) !== 0;
  const hasExtHeader = (flags & 0x40) !== 0;
  const tagSize = readSynchsafe32(header, 6);
  if (tagSize <= 0) return undefined;

  const tagEnd = Math.min(
    maxBound ?? reader.size,
    baseOffset + 10 + tagSize
  );

  // If the entire ID3v2 header uses global unsynchronization (rare ID3v2.3), read up to cap and de-unsync
  if (hasUnsync && versionMajor < 4) {
    const raw = await reader.read(baseOffset + 10, Math.min(tagSize, MAX_TAG_READ_BYTES));
    const clean = removeUnsync(raw);
    return parseId3v2FramesFromBuffer(clean, versionMajor, hasExtHeader);
  }

  let cursor = baseOffset + 10;

  if (hasExtHeader && versionMajor >= 3) {
    const extHead = await reader.read(cursor, 4);
    if (extHead.length < 4) return undefined;
    const extSize =
      versionMajor === 4 ? readSynchsafe32(extHead, 0) : readUint32BE(extHead, 0) + 4;
    if (extSize > 0 && cursor + extSize < tagEnd) {
      cursor += extSize;
    }
  }

  let fallbackAlbumArtist: string | undefined;
  const frameHeaderLen = versionMajor === 2 ? 6 : 10;
  let guard = 0;

  while (cursor + frameHeaderLen <= tagEnd && guard++ < 512) {
    const fh = await reader.read(cursor, frameHeaderLen);
    if (fh.length < frameHeaderLen) break;

    // Padding reached
    if (fh[0] === 0x00) break;

    let frameId: string;
    let frameSize: number;
    let frameFlags1 = 0;

    if (versionMajor === 2) {
      frameId = readAscii(fh, 0, 3);
      frameSize = readUint24BE(fh, 3);
    } else {
      frameId = readAscii(fh, 0, 4);
      if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
      const syncSize = readSynchsafe32(fh, 4);
      const rawSize = readUint32BE(fh, 4);
      if (versionMajor === 4) {
        // Some older taggers mistakenly write non-synchsafe sizes in ID3v2.4; validate bounds
        const looksSynchsafe =
          (fh[4] & 0x80) === 0 &&
          (fh[5] & 0x80) === 0 &&
          (fh[6] & 0x80) === 0 &&
          (fh[7] & 0x80) === 0;
        frameSize = looksSynchsafe ? syncSize : rawSize;
        if (cursor + frameHeaderLen + frameSize > tagEnd && rawSize <= tagEnd - cursor - frameHeaderLen) {
          frameSize = rawSize;
        }
      } else {
        frameSize = rawSize;
      }
      frameFlags1 = fh[9];
    }

    if (frameSize <= 0 || cursor + frameHeaderLen + frameSize > tagEnd + 16) {
      break;
    }

    const dataOffset = cursor + frameHeaderLen;
    const isPrimaryArtist = frameId === 'TPE1' || frameId === 'TP1';
    const isFallbackArtist = frameId === 'TPE2' || frameId === 'TP2';

    if ((isPrimaryArtist || (isFallbackArtist && !fallbackAlbumArtist)) && frameSize <= MAX_FRAME_TEXT_BYTES) {
      let payload = await reader.read(dataOffset, frameSize);
      // ID3v2.4 data length indicator adds a 4-byte synchsafe prefix
      if (versionMajor === 4 && (frameFlags1 & 0x01) !== 0 && payload.length > 4) {
        payload = payload.subarray(4);
      }
      // ID3v2.4 per-frame unsynchronization flag
      if (versionMajor === 4 && (hasUnsync || (frameFlags1 & 0x02) !== 0)) {
        payload = removeUnsync(payload);
      }
      const value = decodeId3TextPayload(payload);
      if (value) {
        if (isPrimaryArtist) return value;
        fallbackAlbumArtist = value;
      }
    }

    cursor += frameHeaderLen + frameSize;
  }

  return fallbackAlbumArtist;
}

function parseId3v2FramesFromBuffer(
  buf: Uint8Array,
  versionMajor: number,
  hasExtHeader: boolean
): string | undefined {
  let cursor = 0;
  if (hasExtHeader && versionMajor >= 3 && buf.length >= 4) {
    const extSize =
      versionMajor === 4 ? readSynchsafe32(buf, 0) : readUint32BE(buf, 0) + 4;
    if (extSize > 0 && extSize < buf.length) {
      cursor += extSize;
    }
  }

  let fallbackAlbumArtist: string | undefined;
  const frameHeaderLen = versionMajor === 2 ? 6 : 10;

  while (cursor + frameHeaderLen <= buf.length) {
    if (buf[cursor] === 0x00) break;
    const frameId = readAscii(buf, cursor, versionMajor === 2 ? 3 : 4);
    const frameSize =
      versionMajor === 2
        ? readUint24BE(buf, cursor + 3)
        : versionMajor === 4
        ? readSynchsafe32(buf, cursor + 4)
        : readUint32BE(buf, cursor + 4);

    if (frameSize <= 0 || cursor + frameHeaderLen + frameSize > buf.length) break;

    const payload = buf.subarray(cursor + frameHeaderLen, cursor + frameHeaderLen + frameSize);
    if (frameId === 'TPE1' || frameId === 'TP1') {
      const value = decodeId3TextPayload(payload);
      if (value) return value;
    } else if ((frameId === 'TPE2' || frameId === 'TP2') && !fallbackAlbumArtist) {
      fallbackAlbumArtist = decodeId3TextPayload(payload);
    }

    cursor += frameHeaderLen + frameSize;
  }

  return fallbackAlbumArtist;
}

async function parseId3v1Artist(reader: AudioByteReader): Promise<string | undefined> {
  if (reader.size < 128) return undefined;
  const tail = await reader.read(reader.size - 128, 128);
  if (tail.length < 128 || readAscii(tail, 0, 3) !== 'TAG') return undefined;
  return sanitizeTagString(decodeText(tail.subarray(33, 63), 'latin1'));
}

function parseVorbisCommentBlock(bytes: Uint8Array): string | undefined {
  if (bytes.length < 8) return undefined;
  let offset = 0;
  const vendorLen = readUint32LE(bytes, offset);
  offset += 4 + vendorLen;
  if (offset + 4 > bytes.length) return undefined;

  const commentCount = readUint32LE(bytes, offset);
  offset += 4;

  let fallbackAlbumArtist: string | undefined;
  const limit = Math.min(commentCount, 512);

  for (let i = 0; i < limit; i++) {
    if (offset + 4 > bytes.length) break;
    const len = readUint32LE(bytes, offset);
    offset += 4;
    if (offset + len > bytes.length) break;

    const entry = decodeText(bytes.subarray(offset, offset + len), 'utf-8');
    offset += len;

    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim().toUpperCase();
    const val = sanitizeTagString(entry.slice(eq + 1));
    if (!val) continue;

    if (key === 'ARTIST') return val;
    if ((key === 'ALBUMARTIST' || key === 'ALBUM ARTIST') && !fallbackAlbumArtist) {
      fallbackAlbumArtist = val;
    }
  }

  return fallbackAlbumArtist;
}

async function parseFlacArtist(reader: AudioByteReader): Promise<string | undefined> {
  let offset = 4; // skip 'fLaC'
  let guard = 0;

  while (offset + 4 <= reader.size && guard++ < 64) {
    const hdr = await reader.read(offset, 4);
    if (hdr.length < 4) break;
    const isLast = (hdr[0] & 0x80) !== 0;
    const blockType = hdr[0] & 0x7f;
    const blockLen = readUint24BE(hdr, 1);
    offset += 4;

    if (blockType === 4 && blockLen > 0 && blockLen <= MAX_TAG_READ_BYTES) {
      const commentData = await reader.read(offset, blockLen);
      const artist = parseVorbisCommentBlock(commentData);
      if (artist) return artist;
    }

    offset += blockLen;
    if (isLast) break;
  }

  return undefined;
}

async function parseOggArtist(reader: AudioByteReader): Promise<string | undefined> {
  const head = await reader.read(0, Math.min(reader.size, 128 * 1024));
  if (head.length < 32) return undefined;

  // Locate Vorbis comment header (\x03vorbis) or Opus comment header (OpusTags)
  for (let i = 0; i + 8 < head.length; i++) {
    if (
      head[i] === 0x03 &&
      head[i + 1] === 0x76 && // v
      head[i + 2] === 0x6f && // o
      head[i + 3] === 0x72 && // r
      head[i + 4] === 0x62 && // b
      head[i + 5] === 0x69 && // i
      head[i + 6] === 0x73    // s
    ) {
      const artist = parseVorbisCommentBlock(head.subarray(i + 7));
      if (artist) return artist;
    }
    if (
      head[i] === 0x4f && // O
      head[i + 1] === 0x70 && // p
      head[i + 2] === 0x75 && // u
      head[i + 3] === 0x73 && // s
      head[i + 4] === 0x54 && // T
      head[i + 5] === 0x61 && // a
      head[i + 6] === 0x67 && // g
      head[i + 7] === 0x73    // s
    ) {
      const artist = parseVorbisCommentBlock(head.subarray(i + 8));
      if (artist) return artist;
    }
  }

  return undefined;
}

function parseMp4IlstBytes(ilst: Uint8Array): string | undefined {
  let offset = 0;
  let fallbackAlbumArtist: string | undefined;

  while (offset + 8 <= ilst.length) {
    const atomSize = readUint32BE(ilst, offset);
    if (atomSize < 8 || offset + atomSize > ilst.length) break;

    const b0 = ilst[offset + 4];
    const b1 = ilst[offset + 5];
    const b2 = ilst[offset + 6];
    const b3 = ilst[offset + 7];

    const isArt = b0 === 0xa9 && b1 === 0x41 && b2 === 0x52 && b3 === 0x54; // ©ART
    const isAlbumArt = b0 === 0x61 && b1 === 0x41 && b2 === 0x52 && b3 === 0x54; // aART

    if (isArt || (isAlbumArt && !fallbackAlbumArtist)) {
      let inner = offset + 8;
      const atomEnd = offset + atomSize;
      while (inner + 8 <= atomEnd) {
        const subSize = readUint32BE(ilst, inner);
        const subType = readAscii(ilst, inner + 4, 4);
        if (subSize < 8 || inner + subSize > atomEnd) break;
        if (subType === 'data' && subSize > 16) {
          const dataType = readUint32BE(ilst, inner + 8);
          const payload = ilst.subarray(inner + 16, inner + subSize);
          const text =
            dataType === 2
              ? sanitizeTagString(decodeText(payload, 'utf-16be'))
              : sanitizeTagString(decodeText(payload, 'utf-8'));
          if (text) {
            if (isArt) return text;
            fallbackAlbumArtist = text;
          }
        }
        inner += subSize;
      }
    }

    offset += atomSize;
  }

  return fallbackAlbumArtist;
}

async function readMp4BoxHeader(
  reader: AudioByteReader,
  offset: number,
  endOffset: number
): Promise<{ type: string; headerSize: number; boxSize: number } | null> {
  if (offset + 8 > endOffset) return null;
  const hdr = await reader.read(offset, 16);
  if (hdr.length < 8) return null;

  let boxSize = readUint32BE(hdr, 0);
  const type = readAscii(hdr, 4, 4);
  let headerSize = 8;

  if (boxSize === 1) {
    if (hdr.length < 16) return null;
    const hi = readUint32BE(hdr, 8);
    const lo = readUint32BE(hdr, 12);
    boxSize = hi * 0x100000000 + lo;
    headerSize = 16;
  } else if (boxSize === 0) {
    boxSize = endOffset - offset;
  }

  if (boxSize < headerSize || offset + boxSize > endOffset + 16) return null;
  return { type, headerSize, boxSize: Math.min(boxSize, endOffset - offset) };
}

async function findMp4Box(
  reader: AudioByteReader,
  startOffset: number,
  endOffset: number,
  targetType: string
): Promise<{ dataStart: number; boxEnd: number } | null> {
  let cursor = startOffset;
  let guard = 0;
  while (cursor + 8 <= endOffset && guard++ < 256) {
    const box = await readMp4BoxHeader(reader, cursor, endOffset);
    if (!box) break;
    if (box.type === targetType) {
      return {
        dataStart: cursor + box.headerSize,
        boxEnd: cursor + box.boxSize,
      };
    }
    cursor += box.boxSize;
  }
  return null;
}

async function parseMp4Artist(reader: AudioByteReader): Promise<string | undefined> {
  const moov = await findMp4Box(reader, 0, reader.size, 'moov');
  if (!moov) return undefined;

  const udta = await findMp4Box(reader, moov.dataStart, moov.boxEnd, 'udta');
  if (!udta) return undefined;

  const meta = await findMp4Box(reader, udta.dataStart, udta.boxEnd, 'meta');
  if (!meta) return undefined;

  // ISO BMFF `meta` is a FullBox with 4-byte version/flags before child boxes
  const ilst =
    (await findMp4Box(reader, meta.dataStart + 4, meta.boxEnd, 'ilst')) ??
    (await findMp4Box(reader, meta.dataStart, meta.boxEnd, 'ilst'));
  if (!ilst) return undefined;

  const ilstLen = Math.min(ilst.boxEnd - ilst.dataStart, MAX_TAG_READ_BYTES);
  if (ilstLen <= 0) return undefined;
  const ilstBytes = await reader.read(ilst.dataStart, ilstLen);
  return parseMp4IlstBytes(ilstBytes);
}

async function parseWavArtist(reader: AudioByteReader): Promise<string | undefined> {
  let offset = 12; // skip 'RIFF' + size + 'WAVE'
  let guard = 0;

  while (offset + 8 <= reader.size && guard++ < 256) {
    const hdr = await reader.read(offset, 8);
    if (hdr.length < 8) break;
    const chunkId = readAscii(hdr, 0, 4);
    const chunkSize = readUint32LE(hdr, 4);
    const dataOffset = offset + 8;

    if (chunkId === 'LIST' && chunkSize >= 4 && chunkSize <= MAX_TAG_READ_BYTES) {
      const listData = await reader.read(dataOffset, chunkSize);
      if (listData.length >= 4 && readAscii(listData, 0, 4) === 'INFO') {
        let pos = 4;
        while (pos + 8 <= listData.length) {
          const subId = readAscii(listData, pos, 4);
          const subSize = readUint32LE(listData, pos + 4);
          const subStart = pos + 8;
          if (subStart + subSize > listData.length) break;
          if (subId === 'IART') {
            const artist = sanitizeTagString(
              decodeText(listData.subarray(subStart, subStart + subSize), 'utf-8')
            );
            if (artist) return artist;
          }
          pos = subStart + subSize + (subSize % 2);
        }
      }
    } else if ((chunkId === 'id3 ' || chunkId === 'ID3 ') && chunkSize >= 10) {
      const artist = await parseId3v2Artist(reader, dataOffset, dataOffset + chunkSize);
      if (artist) return artist;
    }

    offset = dataOffset + chunkSize + (chunkSize % 2);
  }

  return undefined;
}

async function parseAiffArtist(reader: AudioByteReader): Promise<string | undefined> {
  let offset = 12; // skip 'FORM' + size + 'AIFF'/'AIFC'
  let guard = 0;

  while (offset + 8 <= reader.size && guard++ < 256) {
    const hdr = await reader.read(offset, 8);
    if (hdr.length < 8) break;
    const chunkId = readAscii(hdr, 0, 4);
    const chunkSize = readUint32BE(hdr, 4);
    const dataOffset = offset + 8;

    if (chunkId === 'AUTH' && chunkSize > 0 && chunkSize <= MAX_FRAME_TEXT_BYTES) {
      const data = await reader.read(dataOffset, chunkSize);
      const artist = sanitizeTagString(decodeText(data, 'latin1'));
      if (artist) return artist;
    } else if ((chunkId === 'ID3 ' || chunkId === 'id3 ') && chunkSize >= 10) {
      const artist = await parseId3v2Artist(reader, dataOffset, dataOffset + chunkSize);
      if (artist) return artist;
    }

    offset = dataOffset + chunkSize + (chunkSize % 2);
  }

  return undefined;
}

/**
 * Extracts the embedded Artist metadata tag using a random-access byte reader.
 * Returns `undefined` if no artist tag is present or the format has no readable metadata.
 */
export async function extractArtistFromReader(
  reader: AudioByteReader,
  fileName?: string
): Promise<string | undefined> {
  if (!reader || reader.size < 12) return undefined;

  try {
    const head = await reader.read(0, 16);
    if (head.length < 12) return undefined;

    const magic4 = readAscii(head, 0, 4);
    const magic3 = magic4.slice(0, 3);
    const boxType = readAscii(head, 4, 4);
    const riffForm = readAscii(head, 8, 4);

    // 1. ID3v2 header at start of file (MP3, AAC, or ID3-wrapped FLAC)
    if (magic3 === 'ID3') {
      const id3Artist = await parseId3v2Artist(reader, 0);
      if (id3Artist) return id3Artist;

      // Some FLAC files are prefixed with an ID3v2 block before `fLaC`
      const id3Size = 10 + readSynchsafe32(head, 6);
      if (id3Size + 4 <= reader.size) {
        const afterId3 = await reader.read(id3Size, 4);
        if (afterId3.length === 4 && readAscii(afterId3, 0, 4) === 'fLaC') {
          const flacReader: AudioByteReader = {
            size: reader.size - id3Size,
            read: (off, len) => reader.read(id3Size + off, len),
          };
          const flacArtist = await parseFlacArtist(flacReader);
          if (flacArtist) return flacArtist;
        }
      }
      return parseId3v1Artist(reader);
    }

    // 2. FLAC
    if (magic4 === 'fLaC') {
      return parseFlacArtist(reader);
    }

    // 3. OGG (Vorbis / Opus)
    if (magic4 === 'OggS') {
      return parseOggArtist(reader);
    }

    // 4. MP4 / M4A / AAC container
    if (boxType === 'ftyp' || boxType === 'moov' || boxType === 'mdat' || boxType === 'free') {
      return parseMp4Artist(reader);
    }

    // 5. WAV (RIFF ... WAVE)
    if (magic4 === 'RIFF' && riffForm === 'WAVE') {
      return parseWavArtist(reader);
    }

    // 6. AIFF (FORM ... AIFF/AIFC)
    if (magic4 === 'FORM' && (riffForm === 'AIFF' || riffForm === 'AIFC')) {
      return parseAiffArtist(reader);
    }

    // 7. Raw MP3 without ID3v2 header: check ID3v1 footer
    if (
      (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) ||
      (fileName && /\.mp3$/i.test(fileName))
    ) {
      return parseId3v1Artist(reader);
    }

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Browser helper: extracts the embedded Artist tag from a Web `File` object using `File.slice`.
 */
export async function readAudioFileArtist(file: File): Promise<string | undefined> {
  const reader: AudioByteReader = {
    size: file.size,
    async read(offset: number, length: number): Promise<Uint8Array> {
      if (offset >= file.size || length <= 0) return new Uint8Array(0);
      const end = Math.min(file.size, offset + length);
      const buf = await file.slice(offset, end).arrayBuffer();
      return new Uint8Array(buf);
    },
  };
  return extractArtistFromReader(reader, file.name);
}
