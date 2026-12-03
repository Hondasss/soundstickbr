import crypto from 'node:crypto';

/**
 * Utilidades de contenedor RIFF/WebP y metadatos EXIF de WhatsApp (tag 0x5741 "WA").
 *
 * Soporta:
 *  - Lectura de dimensiones, animación, cuadros, duración y JSON EXIF (big-endian y little-endian).
 *  - Creación e inyección de EXIF WhatsApp con `sticker-pack-*`, `emojis` y `sound-sha256`.
 *  - Conversión de un WebP estático (512x512) en WebP animado válido (2 cuadros por defecto)
 *    para que los stickers de imagen fija con audio se reproduzcan en Android, iOS y Web.
 */

function makeChunk(fourcc, data) {
  const hdr = Buffer.alloc(8);
  hdr.write(fourcc, 0, 4, 'ascii');
  hdr.writeUInt32LE(data.length, 4);
  return data.length % 2 === 1
    ? Buffer.concat([hdr, data, Buffer.from([0x00])])
    : Buffer.concat([hdr, data]);
}

function wrapRiffWebp(chunks) {
  const parts = [Buffer.from('WEBP', 'ascii')];
  for (const c of chunks) {
    parts.push(makeChunk(c.id, c.data));
  }
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

export function readWebpChunks(buffer) {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < 12 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return null;
  }

  const chunks = [];
  let pos = 12;
  while (pos + 8 <= buffer.length) {
    const id = buffer.toString('ascii', pos, pos + 4);
    const size = buffer.readUInt32LE(pos + 4);
    const dataStart = pos + 8;
    if (dataStart + size > buffer.length) break;
    chunks.push({ id, data: buffer.subarray(dataStart, dataStart + size) });
    pos = dataStart + size + (size & 1);
  }
  return chunks;
}

export function parseWhatsAppExif(exifBuf) {
  if (!Buffer.isBuffer(exifBuf) || exifBuf.length < 22) return null;
  const bom = exifBuf.toString('ascii', 0, 2);
  const le = bom === 'II';
  const be = bom === 'MM';
  if (!le && !be) return null;

  const readU16 = (off) => (le ? exifBuf.readUInt16LE(off) : exifBuf.readUInt16BE(off));
  const readU32 = (off) => (le ? exifBuf.readUInt32LE(off) : exifBuf.readUInt32BE(off));

  if (readU16(2) !== 42) return null;
  const ifdOff = readU32(4);
  if (ifdOff + 2 > exifBuf.length) return null;

  const count = readU16(ifdOff);
  for (let i = 0; i < count; i++) {
    const entryOff = ifdOff + 2 + i * 12;
    if (entryOff + 12 > exifBuf.length) break;
    const tag = readU16(entryOff);
    if (tag === 0x5741) {
      const length = readU32(entryOff + 4);
      const valOff = readU32(entryOff + 8);
      if (valOff + length <= exifBuf.length) {
        const jsonStr = exifBuf.subarray(valOff, valOff + length).toString('utf8');
        try {
          return JSON.parse(jsonStr);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function parseWebp(buffer) {
  const chunks = readWebpChunks(buffer);
  if (!chunks) return null;

  const info = {
    width: null,
    height: null,
    animated: false,
    hasAlpha: false,
    hasExif: false,
    frames: 0,
    durationMs: 0,
    duration: 0,
    exifJson: null
  };

  for (const c of chunks) {
    if (c.id === 'VP8X' && c.data.length >= 10) {
      info.animated = Boolean(c.data[0] & 0x02);
      info.hasExif = Boolean(c.data[0] & 0x08);
      info.hasAlpha = Boolean(c.data[0] & 0x10);
      info.width = 1 + c.data.readUIntLE(4, 3);
      info.height = 1 + c.data.readUIntLE(7, 3);
    } else if (c.id === 'VP8L' && c.data.length >= 5 && c.data[0] === 0x2f && info.width === null) {
      const b1 = c.data[1];
      const b2 = c.data[2];
      const b3 = c.data[3];
      const b4 = c.data[4];
      info.width = 1 + (b1 | ((b2 & 0x3f) << 8));
      info.height = 1 + ((b2 >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10));
      info.hasAlpha = Boolean(b4 & 0x10);
    } else if (
      c.id === 'VP8 ' &&
      c.data.length >= 10 &&
      c.data[3] === 0x9d &&
      c.data[4] === 0x01 &&
      c.data[5] === 0x2a &&
      info.width === null
    ) {
      info.width = c.data.readUInt16LE(6) & 0x3fff;
      info.height = c.data.readUInt16LE(8) & 0x3fff;
    } else if (c.id === 'ALPH') {
      info.hasAlpha = true;
    } else if (c.id === 'ANIM') {
      info.animated = true;
    } else if (c.id === 'ANMF' && c.data.length >= 16) {
      info.frames++;
      info.durationMs += c.data.readUIntLE(12, 3);
    } else if (c.id === 'EXIF') {
      info.hasExif = true;
      info.exifJson = parseWhatsAppExif(c.data);
    }
  }

  info.duration = info.durationMs / 1000;
  return info;
}

/**
 * Divide un texto de emojis en grafemas (máx. 4), p. ej. "😂🔥" -> ["😂", "🔥"].
 */
export function parseEmojiList(emojiStr) {
  const clean = String(emojiStr || '').trim();
  if (!clean) return ['🔊'];
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const seg = new Intl.Segmenter('es', { granularity: 'grapheme' });
    const list = [...seg.segment(clean)]
      .map((s) => s.segment.trim())
      .filter(Boolean);
    if (list.length > 0) return list.slice(0, 4);
  }
  return [clean];
}

export function deterministicPackId(packName = '', publisher = '') {
  if (!packName && !publisher) return crypto.randomUUID();
  const h = crypto
    .createHash('sha256')
    .update(`soundstick-studio|${packName}|${publisher}`)
    .digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * Construye el bloque EXIF TIFF con el tag 0x5741 ("WA") que usa WhatsApp.
 * Incluye `sound-sha256` cuando el sticker lleva audio adjunto.
 */
export function buildWhatsAppExif({
  packId,
  packName = '',
  publisher = '',
  emojis = ['🔊'],
  soundSha256 = null
} = {}) {
  const cleanPack = String(packName || '').trim().slice(0, 128);
  const cleanPub = String(publisher || '').trim().slice(0, 128);
  const emojiList = Array.isArray(emojis) && emojis.length > 0 ? emojis : ['🔊'];

  const meta = {
    'sticker-pack-id': packId || deterministicPackId(cleanPack, cleanPub),
    'sticker-pack-name': cleanPack,
    'sticker-pack-publisher': cleanPub,
    emojis: emojiList
  };
  if (soundSha256) {
    meta['sound-sha256'] = soundSha256;
  }

  const jsonBytes = Buffer.from(JSON.stringify(meta), 'utf8');
  // TIFF little-endian estándar de WhatsApp Stickers (II*\0 + IFD en offset 8 + 1 entrada tag 0x5741 + next IFD = 0)
  const header = Buffer.alloc(26);
  header.set([0x49, 0x49, 0x2a, 0x00], 0);
  header.writeUInt32LE(8, 4);        // offset al primer IFD
  header.writeUInt16LE(1, 8);        // número de tags = 1
  header.writeUInt16LE(0x5741, 10);  // tag "WA"
  header.writeUInt16LE(7, 12);       // tipo UNDEFINED
  header.writeUInt32LE(jsonBytes.length, 14);
  header.writeUInt32LE(26, 18);      // offset del valor (justo después de nextIFD)
  header.writeUInt32LE(0, 22);       // next IFD = 0

  return Buffer.concat([header, jsonBytes]);
}

export function injectExifIntoWebp(webpBuffer, exifBuffer) {
  const chunks = readWebpChunks(webpBuffer);
  if (!chunks) throw new Error('Buffer no es un archivo WebP válido');

  const info = parseWebp(webpBuffer);
  const filtered = chunks.filter((c) => c.id !== 'EXIF');
  let vp8x = filtered.find((c) => c.id === 'VP8X');

  if (!vp8x) {
    const w = info.width || 512;
    const h = info.height || 512;
    const vp8xData = Buffer.alloc(10);
    let flags = 0x08; // EXIF
    if (info.hasAlpha) flags |= 0x10;
    if (info.animated) flags |= 0x02;
    if (filtered.some((c) => c.id === 'ICCP')) flags |= 0x20;
    if (filtered.some((c) => c.id === 'XMP ')) flags |= 0x04;
    vp8xData[0] = flags;
    vp8xData.writeUIntLE(w - 1, 4, 3);
    vp8xData.writeUIntLE(h - 1, 7, 3);
    filtered.unshift({ id: 'VP8X', data: vp8xData });
  } else {
    vp8x.data = Buffer.from(vp8x.data);
    vp8x.data[0] |= 0x08;
  }

  filtered.push({ id: 'EXIF', data: exifBuffer });
  return wrapRiffWebp(filtered);
}

/**
 * Envuelve un WebP estático (512x512) en un WebP animado válido (`VP8X` + `ANIM` + `ANMF`).
 * Usa 2 cuadros cuando ambos caben en `maxBytes` (máxima compatibilidad en Android/iOS/Web); si no, 1 cuadro.
 */
export function buildAnimatedWebpFromStill(
  stillWebpBuffer,
  { durationMs = 3000, exifBuffer = null, maxBytes = 500 * 1024 } = {}
) {
  const chunks = readWebpChunks(stillWebpBuffer);
  if (!chunks) throw new Error('WebP estático inválido');

  const info = parseWebp(stillWebpBuffer);
  const width = info.width || 512;
  const height = info.height || 512;

  // Extraer el payload de imagen (ALPH + VP8  o bien VP8L)
  const frameChunks = chunks.filter((c) => c.id === 'ALPH' || c.id === 'VP8 ' || c.id === 'VP8L');
  if (frameChunks.length === 0) {
    throw new Error('No se encontró bitstream de imagen (VP8/VP8L) dentro del WebP');
  }

  const hasAlpha = frameChunks.some((c) => c.id === 'ALPH') || info.hasAlpha;
  const framePayload = Buffer.concat(frameChunks.map((c) => makeChunk(c.id, c.data)));

  const totalMs = Math.max(1000, Math.min(30_000, Math.round(durationMs)));
  const useTwoFrames = framePayload.length * 2 + (exifBuffer ? exifBuffer.length : 0) + 256 <= maxBytes;
  const durations = useTwoFrames
    ? [Math.floor(totalMs / 2), totalMs - Math.floor(totalMs / 2)]
    : [totalMs];

  const vp8xData = Buffer.alloc(10);
  vp8xData[0] = 0x02 | (hasAlpha ? 0x10 : 0) | (exifBuffer ? 0x08 : 0);
  vp8xData.writeUIntLE(width - 1, 4, 3);
  vp8xData.writeUIntLE(height - 1, 7, 3);

  const animData = Buffer.alloc(6); // bgra=0 (transparente), loop=0 (infinito)

  const outChunks = [
    { id: 'VP8X', data: vp8xData },
    { id: 'ANIM', data: animData }
  ];

  for (const dur of durations) {
    const hdr = Buffer.alloc(16);
    hdr.writeUIntLE(0, 0, 3);          // frame X / 2
    hdr.writeUIntLE(0, 3, 3);          // frame Y / 2
    hdr.writeUIntLE(width - 1, 6, 3);  // frame width - 1
    hdr.writeUIntLE(height - 1, 9, 3); // frame height - 1
    hdr.writeUIntLE(Math.max(16, Math.min(0xffffff, dur)), 12, 3);
    hdr[15] = 0x02;                    // sin blending, sin dispose
    outChunks.push({ id: 'ANMF', data: Buffer.concat([hdr, framePayload]) });
  }

  if (exifBuffer) {
    outChunks.push({ id: 'EXIF', data: exifBuffer });
  }

  return wrapRiffWebp(outChunks);
}
