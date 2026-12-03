import fs from 'node:fs';
import {
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  proto
} from '@whiskeysockets/baileys';
import { LIMITS } from '../config.js';
import { tr } from '../i18n.js';
import { AUDIO_MIMETYPE, computeWaveform } from '../media/audio.js';
import {
  attachSoundToSticker,
  installSoundStickerCodec,
  inspectSoundStickerWire
} from './protobuf.js';

function ownJidFor(sock, chatJid) {
  const me = sock.user || {};
  return chatJid.endsWith('@lid') && me.lid ? me.lid : me.id;
}

function assert32Bytes(buf, name) {
  if (!buf || Buffer.from(buf).length !== 32) {
    throw new Error(tr(`El campo ${name} subido a WhatsApp no mide 32 bytes.`, `The ${name} field returned by WhatsApp is not 32 bytes long.`));
  }
}

/**
 * Sube el audio Ogg/Opus y el sticker WebP a los servidores multimedia de WhatsApp
 * y envía el Sound Sticker nativo con envoltura Protobuf `134 -> 1 -> 26 -> [Sticker + Audio]`.
 */
export async function sendSoundSticker({
  client,
  chatJid,
  webpPath,
  oggPath,
  seconds = 1,
  waveform = null,
  emoji = '🔊',
  quoted = undefined
}) {
  installSoundStickerCodec(proto);

  const sock = client.getLiveSocket();
  if (!sock) {
    const err = new Error(tr('WhatsApp no está conectado. Vincula tu cuenta primero.', 'WhatsApp is not connected. Link your account first.'));
    err.statusCode = 409;
    throw err;
  }

  const webpBuf = fs.readFileSync(webpPath);
  const oggBuf = fs.readFileSync(oggPath);

  if (webpBuf.length > LIMITS.MAX_STICKER_BYTES_HARD) {
    throw new Error(tr(`El sticker WebP (${Math.round(webpBuf.length / 1024)} KB) supera el límite de WhatsApp.`, `The WebP sticker (${Math.round(webpBuf.length / 1024)} KB) exceeds WhatsApp's limit.`));
  }
  if (oggBuf.length > LIMITS.MAX_AUDIO_BYTES) {
    throw new Error(tr(`El audio Ogg/Opus (${Math.round(oggBuf.length / 1024)} KB) supera el límite de WhatsApp.`, `The Ogg/Opus audio (${Math.round(oggBuf.length / 1024)} KB) exceeds WhatsApp's limit.`));
  }

  // 1. Subir el audio Ogg/Opus como media tipo `audio` (claves "WhatsApp Audio Keys")
  const uploadedAudio = await prepareWAMessageMedia(
    {
      audio: oggBuf,
      mimetype: AUDIO_MIMETYPE,
      ptt: false
    },
    { upload: sock.waUploadToServer }
  );

  // 2. Subir el WebP animado como media tipo `sticker`
  const uploadedSticker = await prepareWAMessageMedia(
    {
      sticker: webpBuf,
      isAnimated: true
    },
    { upload: sock.waUploadToServer }
  );

  const rawAudio = uploadedAudio.audioMessage;
  const rawSticker = uploadedSticker.stickerMessage;

  assert32Bytes(rawAudio?.fileSha256, 'audio.fileSha256');
  assert32Bytes(rawAudio?.fileEncSha256, 'audio.fileEncSha256');
  assert32Bytes(rawAudio?.mediaKey, 'audio.mediaKey');
  if (!rawAudio?.directPath && !rawAudio?.url) {
    throw new Error(tr('WhatsApp no devolvió directPath/url al subir el audio.', 'WhatsApp returned no directPath/url when uploading the audio.'));
  }

  const waveformBytes =
    waveform instanceof Uint8Array && waveform.length === 64
      ? waveform
      : Array.isArray(waveform) && waveform.length === 64
        ? Uint8Array.from(waveform)
        : await computeWaveform(oggPath, 64);

  const safeSeconds = Math.max(1, Math.round(Number(seconds) || Number(rawAudio.seconds) || 1));

  // Construir AudioMessage embebido (ptt SIN definir, mimetype exacto "audio/ogg; codecs=opus")
  const audioPayload = {
    url: rawAudio.url,
    mimetype: AUDIO_MIMETYPE,
    fileSha256: rawAudio.fileSha256,
    fileLength: rawAudio.fileLength || oggBuf.length,
    seconds: safeSeconds,
    mediaKey: rawAudio.mediaKey,
    fileEncSha256: rawAudio.fileEncSha256,
    directPath: rawAudio.directPath,
    mediaKeyTimestamp: rawAudio.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
    waveform: waveformBytes
  };
  if (rawAudio.streamingSidecar) {
    audioPayload.streamingSidecar = rawAudio.streamingSidecar;
  }
  const embeddedAudio = proto.Message.AudioMessage.create(audioPayload);

  // Completar campos del StickerMessage
  rawSticker.width = LIMITS.STICKER_SIZE;
  rawSticker.height = LIMITS.STICKER_SIZE;
  rawSticker.isAnimated = true;
  rawSticker.stickerSentTs = Date.now();
  rawSticker.isAvatar = false;
  rawSticker.isAiSticker = false;
  rawSticker.isLottie = false;

  // Registrar el audio en la caché TTL (1 hora) para encode inicial, deviceSentMessage y reintentos
  attachSoundToSticker(rawSticker.fileSha256, embeddedAudio, emoji || '🔊');

  const waMessage = generateWAMessageFromContent(
    chatJid,
    { stickerMessage: rawSticker },
    {
      quoted,
      userJid: ownJidFor(sock, chatJid)
    }
  );

  // Autoverificación del wire format ANTES de transmitir
  const encodedBytes = Buffer.from(proto.Message.encode(waMessage.message).finish());
  const wireCheck = inspectSoundStickerWire(encodedBytes);
  if (!wireCheck.valid) {
    throw new Error(tr(`Autoverificación Protobuf fallida antes de enviar: ${wireCheck.reason}`, `Protobuf self-check failed before sending: ${wireCheck.reason}`));
  }

  // Recordar mensaje (y su audio) para responder a reintentos Signal (getMessage) y evitar bucles del bot
  client.rememberSentMessage(waMessage.key.id, waMessage.message, {
    fileSha256: rawSticker.fileSha256,
    audioMessage: embeddedAudio,
    emoji: emoji || '🔊'
  });

  // Transmitir con mediatype="sticker"
  await sock.relayMessage(chatJid, waMessage.message, {
    messageId: waMessage.key.id
  });

  return {
    messageId: waMessage.key.id,
    chatJid,
    seconds: safeSeconds,
    webpBytes: webpBuf.length,
    audioBytes: oggBuf.length,
    wireCheck
  };
}
