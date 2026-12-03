import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { proto } from '@whiskeysockets/baileys';
import {
  installSoundStickerCodec,
  attachSoundToSticker,
  detachSoundFromSticker,
  inspectSoundStickerWire,
  getEmbeddedAudio,
  parseRawFields,
  findBytesField
} from '../src/whatsapp/protobuf.js';
import { sendSoundSticker } from '../src/whatsapp/sender.js';
import { runFfmpeg } from '../src/media/ffmpeg.js';
import { buildSoundSticker } from '../src/media/builder.js';

function fake32(seed) {
  return crypto.createHash('sha256').update(seed).digest();
}

function makeSampleStickerAndAudio(tag = 's1') {
  const stickerSha = fake32(`sticker-${tag}`);
  const stickerMessage = proto.Message.StickerMessage.create({
    url: 'https://mmg.whatsapp.net/o1/v/t62.15575-24/fake_sticker',
    fileSha256: stickerSha,
    fileEncSha256: fake32(`sticker-enc-${tag}`),
    mediaKey: fake32(`sticker-key-${tag}`),
    mimetype: 'image/webp',
    height: 512,
    width: 512,
    directPath: '/o1/v/t62.15575-24/fake_sticker',
    fileLength: 123456,
    mediaKeyTimestamp: 1764700000,
    isAnimated: true
  });

  const audioMessage = proto.Message.AudioMessage.create({
    url: 'https://mmg.whatsapp.net/o1/v/t62.7114-24/fake_audio',
    mimetype: 'audio/ogg; codecs=opus',
    fileSha256: fake32(`audio-${tag}`),
    fileLength: 18500,
    seconds: 4,
    mediaKey: fake32(`audio-key-${tag}`),
    fileEncSha256: fake32(`audio-enc-${tag}`),
    directPath: '/o1/v/t62.7114-24/fake_audio',
    mediaKeyTimestamp: 1764700000,
    waveform: Uint8Array.from({ length: 64 }, (_, i) => (i * 3) % 101)
  });

  return { stickerSha, stickerMessage, audioMessage };
}

test('protobuf: regular sticker without pending audio is untouched', () => {
  installSoundStickerCodec(proto);
  installSoundStickerCodec(proto); // idempotente

  const { stickerMessage } = makeSampleStickerAndAudio('plain');
  const encoded = Buffer.from(proto.Message.encode({ stickerMessage }).finish());
  const fields = parseRawFields(encoded);

  assert.ok(findBytesField(fields, 26), 'Debe tener campo 26 top-level');
  assert.equal(findBytesField(fields, 134), null, 'No debe envolver en 134 si no tiene audio');
});

test('protobuf: sound sticker encodes as 134 -> 1 -> 26 -> [Sticker + 24 + 25 + 26:Audio] and survives retry + decode', () => {
  installSoundStickerCodec(proto);
  const { stickerSha, stickerMessage, audioMessage } = makeSampleStickerAndAudio('sound');

  attachSoundToSticker(stickerSha, audioMessage, '🔊');
  try {
    const msg = {
      stickerMessage,
      messageContextInfo: { messageSecret: fake32('secret') }
    };

    // Primer encode (envío inicial)
    const encoded1 = Buffer.from(proto.Message.encode(msg).finish());
    const check1 = inspectSoundStickerWire(encoded1);
    assert.equal(check1.valid, true, check1.reason);
    assert.equal(check1.wrapperField, 134);
    assert.equal(check1.field24, 0);
    assert.equal(check1.emoji, '🔊');
    assert.equal(check1.audioMimetype, 'audio/ogg; codecs=opus');
    assert.equal(check1.audioSeconds, 4);
    assert.equal(check1.audioPtt, null);
    assert.equal(check1.waveformBytes, 64);
    assert.equal(check1.hasTopLevelDuplicateSticker, false);

    // messageContextInfo (campo 35) debe conservarse en el Message exterior
    const outerFields = parseRawFields(encoded1);
    assert.ok(findBytesField(outerFields, 35), 'messageContextInfo debe preservarse');

    // Segundo encode (simula reintento Signal de descifrado)
    const encoded2 = Buffer.from(proto.Message.encode(msg).finish());
    assert.equal(inspectSoundStickerWire(encoded2).valid, true);

    // Encode anidado dentro de DeviceSentMessage (sincronización con el propio móvil)
    const dsmEncoded = Buffer.from(
      proto.Message.encode({
        deviceSentMessage: {
          destinationJid: '34600000000@s.whatsapp.net',
          message: { stickerMessage }
        }
      }).finish()
    );
    const dsmOuter = parseRawFields(dsmEncoded);
    const dsmField = findBytesField(dsmOuter, 31); // deviceSentMessage = 31
    assert.ok(dsmField, 'Debe contener deviceSentMessage (campo 31)');
    const dsmInnerFields = parseRawFields(dsmField.payload);
    const dsmMsgField = findBytesField(dsmInnerFields, 2); // message = 2
    assert.ok(dsmMsgField, 'DeviceSentMessage debe contener message (campo 2)');
    const dsmWireCheck = inspectSoundStickerWire(dsmMsgField.payload);
    assert.equal(dsmWireCheck.valid, true, 'DeviceSentMessage.message también debe llevar campo 134');

    // Decodificación inversa (recibir un sound sticker)
    const decoded = proto.Message.decode(encoded1);
    assert.ok(decoded.stickerMessage, 'decode debe desempaquetar stickerMessage desde campo 134');
    assert.equal(decoded.stickerMessage.mimetype, 'image/webp');
    const embedded = getEmbeddedAudio(decoded.stickerMessage);
    assert.ok(embedded, 'getEmbeddedAudio debe devolver el AudioMessage embebido');
    assert.equal(embedded.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(embedded.seconds, 4);
    assert.equal(embedded.directPath, '/o1/v/t62.7114-24/fake_audio');
  } finally {
    detachSoundFromSticker(stickerSha);
  }
});

test('sender: full sendSoundSticker flow uploads audio + sticker, verifies wire 134, and relays', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-send-'));
  const sampleVideo = path.join(tmpDir, 'in.mp4');
  try {
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=256x256:rate=12:duration=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=500:duration=1.5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      sampleVideo
    ]);
    const built = await buildSoundSticker({
      visualPath: sampleVideo,
      outDir: path.join(tmpDir, 'built'),
      options: { emoji: '🚀', visualDurationSec: 1.5 }
    });

    const uploads = [];
    const relayed = [];
    const remembered = new Map();

    const mockClient = {
      getLiveSocket: () => ({
        user: { id: '34600000001:1@s.whatsapp.net' },
        waUploadToServer: async (_filePath, { mediaType }) => {
          uploads.push(mediaType);
          return {
            mediaUrl: `https://mmg.whatsapp.net/o1/v/mock_${mediaType}`,
            directPath: `/o1/v/mock_${mediaType}`,
            meta_hmac: undefined,
            ts: Math.floor(Date.now() / 1000)
          };
        },
        relayMessage: async (jid, message, opts) => {
          const rawWire = Buffer.from(proto.Message.encode(message).finish());
          relayed.push({ jid, message, opts, rawWire });
        }
      }),
      rememberSentMessage: (id, msg) => remembered.set(id, msg)
    };

    const res = await sendSoundSticker({
      client: mockClient,
      chatJid: '34699999999@s.whatsapp.net',
      webpPath: built.webpPath,
      oggPath: built.oggPath,
      seconds: built.audio.seconds,
      waveform: built.audio.waveform,
      emoji: built.emoji
    });

    assert.deepEqual(uploads, ['audio', 'sticker']);
    assert.equal(relayed.length, 1);
    assert.equal(relayed[0].jid, '34699999999@s.whatsapp.net');
    assert.ok(relayed[0].message.stickerMessage, 'relayMessage recibe stickerMessage para mediatype="sticker"');
    assert.equal(remembered.has(res.messageId), true);

    const wire = inspectSoundStickerWire(relayed[0].rawWire);
    assert.equal(wire.valid, true, wire.reason);
    assert.equal(wire.wrapperField, 134);
    assert.equal(wire.emoji, '🚀');
    assert.equal(wire.audioMimetype, 'audio/ogg; codecs=opus');
    assert.equal(wire.waveformBytes, 64);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
