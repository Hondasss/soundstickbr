import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const protobuf = require('protobufjs/minimal');

/**
 * Codificador/decodificador Protobuf a nivel de cable para WhatsApp Sound Stickers.
 *
 * Estructura oficial verificada (WhatsApp nov-dic 2026 / Baileys #2932):
 *
 *   Message {
 *     134 (audioStickerMessage: FutureProofMessage) {
 *       1 (message: Message) {
 *         26 (stickerMessage: StickerMessage) {
 *           ...campos conocidos de StickerMessage (url, fileSha256, mimetype, width, height, isAnimated...)
 *           24 (varint)       = 0
 *           25 (bytes/utf8)   = emoji asociado (opcional, ej. "🔊")
 *           26 (AudioMessage) = { url, mimetype="audio/ogg; codecs=opus", fileSha256, fileLength,
 *                                 seconds, mediaKey, fileEncSha256, directPath, mediaKeyTimestamp,
 *                                 streamingSidecar?, waveform? }
 *         }
 *       }
 *     }
 *   }
 */

export const AUDIO_STICKER_WRAPPER_FIELD = 134;
export const FUTURE_PROOF_MESSAGE_FIELD = 1;
export const MESSAGE_STICKER_FIELD = 26;
export const STICKER_UNKNOWN_FLAG_FIELD = 24;
export const STICKER_EMOJI_FIELD = 25;
export const STICKER_AUDIO_FIELD = 26;

const WIRE = Object.freeze({ VARINT: 0, FIXED64: 1, BYTES: 2, FIXED32: 5 });
const PATCH_SYMBOL = Symbol.for('soundstick.baileys-sound-sticker-codec-v1');
const AUDIO_TTL_MS = 60 * 60 * 1000; // 1 hora para cubrir reintentos Signal de descifrado
const MAX_PENDING = 300;

/** fileSha256 (base64) -> { audioMessage, emoji, expiresAt } */
const pendingAudioStickers = new Map();
/** WeakMap de StickerMessage decodificado -> AudioMessage embebido */
const decodedEmbeddedAudios = new WeakMap();

function shaKey(fileSha256) {
  if (!fileSha256) return null;
  if (typeof fileSha256 === 'string') return fileSha256;
  return Buffer.from(fileSha256).toString('base64');
}

function pruneExpired() {
  const now = Date.now();
  for (const [k, v] of pendingAudioStickers.entries()) {
    if (v.expiresAt <= now) pendingAudioStickers.delete(k);
  }
  while (pendingAudioStickers.size > MAX_PENDING) {
    const oldest = pendingAudioStickers.keys().next().value;
    if (oldest === undefined) break;
    pendingAudioStickers.delete(oldest);
  }
}

export function attachSoundToSticker(fileSha256, audioMessage, emoji = '🔊') {
  const key = shaKey(fileSha256);
  if (!key) throw new Error('fileSha256 requerido para asociar audio al sticker');
  pruneExpired();
  pendingAudioStickers.set(key, {
    audioMessage,
    emoji: emoji ? String(emoji).trim().slice(0, 16) : '',
    expiresAt: Date.now() + AUDIO_TTL_MS
  });
}

export function detachSoundFromSticker(fileSha256) {
  const key = shaKey(fileSha256);
  if (key) pendingAudioStickers.delete(key);
}

export function getPendingSoundEntry(fileSha256) {
  const key = shaKey(fileSha256);
  if (!key) return null;
  const entry = pendingAudioStickers.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    pendingAudioStickers.delete(key);
    return null;
  }
  return entry;
}

export function getEmbeddedAudio(stickerMessage) {
  return stickerMessage ? decodedEmbeddedAudios.get(stickerMessage) || null : null;
}

// =========================================================================
// Lector Protobuf sin esquema (para inspección y autoverificación)
// =========================================================================

function readVarint(buffer, pos) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    const byte = buffer[pos++];
    if (byte === undefined) throw new Error('Fin inesperado del buffer protobuf');
    result |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [result, pos];
    shift += 7n;
    if (shift > 70n) throw new Error('Varint demasiado largo');
  }
}

export function parseRawFields(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 0) throw new Error('Número de campo protobuf inválido (0)');

    if (wire === WIRE.VARINT) {
      let val;
      [val, pos] = readVarint(buf, pos);
      fields.push({ field, type: 'varint', value: val.toString() });
    } else if (wire === WIRE.FIXED64 || wire === WIRE.FIXED32) {
      const size = wire === WIRE.FIXED64 ? 8 : 4;
      if (pos + size > buf.length) throw new Error('Fin inesperado en fixed');
      fields.push({ field, type: wire === WIRE.FIXED64 ? 'fixed64' : 'fixed32', length: size });
      pos += size;
    } else if (wire === WIRE.BYTES) {
      let len;
      [len, pos] = readVarint(buf, pos);
      const size = Number(len);
      if (pos + size > buf.length) throw new Error('Fin inesperado en bytes');
      fields.push({
        field,
        type: 'bytes',
        length: size,
        payload: buf.subarray(pos, pos + size)
      });
      pos += size;
    } else {
      throw new Error(`Wire type no soportado: ${wire}`);
    }
  }
  return fields;
}

export function findBytesField(fields, fieldNumber) {
  return fields.find((f) => f.field === fieldNumber && f.type === 'bytes') || null;
}

export function findVarintField(fields, fieldNumber) {
  const found = fields.find((f) => f.field === fieldNumber && f.type === 'varint');
  return found ? Number(found.value) : null;
}

/**
 * Verifica que un `proto.Message` codificado tenga exactamente la estructura
 * `134 -> 1 -> 26 (StickerMessage) -> [24=0, 25=emoji?, 26=AudioMessage]`.
 */
export function inspectSoundStickerWire(encodedMessageBytes) {
  const topFields = parseRawFields(encodedMessageBytes);
  const f134 = findBytesField(topFields, AUDIO_STICKER_WRAPPER_FIELD);
  if (!f134) {
    return { valid: false, reason: 'Falta campo top-level 134 (audioStickerMessage)' };
  }

  const fpFields = parseRawFields(f134.payload);
  const f1 = findBytesField(fpFields, FUTURE_PROOF_MESSAGE_FIELD);
  if (!f1) {
    return { valid: false, reason: 'Falta campo 1 (FutureProofMessage.message)' };
  }

  const innerFields = parseRawFields(f1.payload);
  const f26Sticker = findBytesField(innerFields, MESSAGE_STICKER_FIELD);
  if (!f26Sticker) {
    return { valid: false, reason: 'Falta campo 26 (stickerMessage) dentro de 134.1' };
  }

  const stickerFields = parseRawFields(f26Sticker.payload);
  const f24 = findVarintField(stickerFields, STICKER_UNKNOWN_FLAG_FIELD);
  const f25 = findBytesField(stickerFields, STICKER_EMOJI_FIELD);
  const f26Audio = findBytesField(stickerFields, STICKER_AUDIO_FIELD);
  if (!f26Audio) {
    return { valid: false, reason: 'Falta campo 26 (AudioMessage) dentro de StickerMessage' };
  }

  const audioFields = parseRawFields(f26Audio.payload);
  const mimeField = findBytesField(audioFields, 2);
  const mimetype = mimeField ? mimeField.payload.toString('utf8') : null;
  const seconds = findVarintField(audioFields, 5);
  const ptt = findVarintField(audioFields, 6);
  const shaField = findBytesField(audioFields, 3);
  const mediaKeyField = findBytesField(audioFields, 7);
  const encShaField = findBytesField(audioFields, 8);
  const directPathField = findBytesField(audioFields, 9);
  const waveformField = findBytesField(audioFields, 19);

  const hasTopLevelDuplicateSticker = Boolean(findBytesField(topFields, MESSAGE_STICKER_FIELD));
  const valid =
    !hasTopLevelDuplicateSticker &&
    mimetype === 'audio/ogg; codecs=opus' &&
    shaField?.length === 32 &&
    mediaKeyField?.length === 32 &&
    encShaField?.length === 32 &&
    Boolean(directPathField && directPathField.length > 0);

  return {
    valid,
    reason: valid ? 'OK' : 'Campos de AudioMessage incompletos o duplicados',
    wrapperField: AUDIO_STICKER_WRAPPER_FIELD,
    stickerBytes: f26Sticker.length,
    audioBytes: f26Audio.length,
    field24: f24,
    emoji: f25 ? f25.payload.toString('utf8') : null,
    audioMimetype: mimetype,
    audioSeconds: seconds,
    audioPtt: ptt,
    waveformBytes: waveformField ? waveformField.length : 0,
    hasTopLevelDuplicateSticker
  };
}

// =========================================================================
// Parche idempotente sobre `proto.Message.encode` y `proto.Message.decode`
// =========================================================================

function readAllBytesFields(buf, targetFieldNo) {
  const results = [];
  const r = protobuf.Reader.create(buf);
  while (r.pos < r.len) {
    const tag = r.uint32();
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNo === targetFieldNo && wireType === 2) {
      results.push(r.bytes());
    } else {
      r.skipType(wireType);
    }
  }
  return results;
}

function extractEmbeddedAudioFromFutureProof(proto, futureProofBytes) {
  try {
    for (const innerBytes of readAllBytesFields(futureProofBytes, FUTURE_PROOF_MESSAGE_FIELD)) {
      for (const stickerBytes of readAllBytesFields(innerBytes, MESSAGE_STICKER_FIELD)) {
        for (const audioBytes of readAllBytesFields(stickerBytes, STICKER_AUDIO_FIELD)) {
          return proto.Message.AudioMessage.decode(audioBytes);
        }
      }
    }
  } catch {
    // Ignorar si no es decodificable
  }
  return null;
}

function extractStickerFromTag134(proto, rawBytes) {
  for (const fpBytes of readAllBytesFields(rawBytes, AUDIO_STICKER_WRAPPER_FIELD)) {
    const fp = proto.Message.FutureProofMessage.decode(fpBytes);
    if (fp?.message?.stickerMessage) {
      const audioMsg = extractEmbeddedAudioFromFutureProof(proto, fpBytes);
      if (audioMsg) {
        decodedEmbeddedAudios.set(fp.message.stickerMessage, audioMsg);
      }
      return fp.message.stickerMessage;
    }
  }
  return null;
}

/**
 * Instala el parche en `proto.Message.encode` y `proto.Message.decode` (una sola vez).
 * Funciona tanto en mensajes directos como dentro de `DeviceSentMessage` y `ephemeralMessage`.
 */
export function installSoundStickerCodec(proto) {
  if (!proto?.Message) throw new Error('proto.Message inválido');
  if (proto.Message.encode[PATCH_SYMBOL]) return;

  const origEncode = proto.Message.encode.bind(proto.Message);
  const patchedEncode = function (message, writer) {
    const stickerMsg = message?.stickerMessage;
    const entry = stickerMsg?.fileSha256 ? getPendingSoundEntry(stickerMsg.fileSha256) : null;

    if (entry) {
      const w = writer || protobuf.Writer.create();

      const stickerBuf = Buffer.from(
        proto.Message.StickerMessage.encode(stickerMsg).finish()
      );
      const audioBuf = Buffer.from(
        proto.Message.AudioMessage.encode(entry.audioMessage).finish()
      );

      const extra = protobuf.Writer.create();
      // Campo 24 = 0 (observado en todos los sound stickers nativos de WhatsApp)
      extra.uint32((STICKER_UNKNOWN_FLAG_FIELD << 3) | 0).uint32(0);
      // Campo 25 = emoji UTF-8 (opcional)
      if (entry.emoji) {
        extra.uint32((STICKER_EMOJI_FIELD << 3) | 2).string(entry.emoji);
      }
      // Campo 26 = AudioMessage
      extra.uint32((STICKER_AUDIO_FIELD << 3) | 2).bytes(audioBuf);

      const stickerWithAudio = Buffer.concat([stickerBuf, Buffer.from(extra.finish())]);

      const innerMessage = protobuf.Writer.create()
        .uint32((MESSAGE_STICKER_FIELD << 3) | 2)
        .bytes(stickerWithAudio)
        .finish();

      const futureProof = protobuf.Writer.create()
        .uint32((FUTURE_PROOF_MESSAGE_FIELD << 3) | 2)
        .bytes(innerMessage)
        .finish();

      // Campo 134 = audioStickerMessage (FutureProofMessage)
      w.uint32((AUDIO_STICKER_WRAPPER_FIELD << 3) | 2).bytes(futureProof);

      // Codificar el resto de campos del Message (ej. messageContextInfo) en el mismo writer
      const rest = Object.assign({}, message);
      delete rest.stickerMessage;
      origEncode(rest, w);

      return w;
    }

    return origEncode(message, writer);
  };
  patchedEncode[PATCH_SYMBOL] = true;
  proto.Message.encode = patchedEncode;

  const origDecode = proto.Message.decode.bind(proto.Message);
  const patchedDecode = function (reader, length, endTag) {
    let rawBytes = null;
    let startPos = 0;

    if (reader instanceof Uint8Array) {
      rawBytes = length === undefined ? reader : reader.subarray(0, length);
    } else if (reader && reader.buf instanceof Uint8Array) {
      startPos = reader.pos;
    }

    const decoded = origDecode(reader, length, endTag);

    if (!decoded.stickerMessage) {
      if (!rawBytes && reader && reader.buf instanceof Uint8Array) {
        rawBytes = reader.buf.subarray(startPos, reader.pos);
      }
      if (rawBytes && rawBytes.length > 0) {
        try {
          const sticker = extractStickerFromTag134(proto, rawBytes);
          if (sticker) {
            decoded.stickerMessage = sticker;
          }
        } catch {
          // Ignorar si no sigue el formato de tag 134
        }
      }
    }

    return decoded;
  };
  patchedDecode[PATCH_SYMBOL] = true;
  proto.Message.decode = patchedDecode;
}
