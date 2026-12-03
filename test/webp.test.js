import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildWhatsAppExif,
  parseWhatsAppExif,
  parseWebp,
  injectExifIntoWebp,
  buildAnimatedWebpFromStill
} from '../src/media/webp.js';
import { runFfmpeg } from '../src/media/ffmpeg.js';

test('webp EXIF: builds and parses WhatsApp EXIF with sound-sha256 (LE and BE)', () => {
  const sha = 'abc123def456==';
  const exif = buildWhatsAppExif({
    packName: 'Mi Pack',
    publisher: 'Yo',
    emojis: ['🔊', '😂'],
    soundSha256: sha
  });

  const parsed = parseWhatsAppExif(exif);
  assert.equal(parsed['sticker-pack-name'], 'Mi Pack');
  assert.equal(parsed['sticker-pack-publisher'], 'Yo');
  assert.deepEqual(parsed.emojis, ['🔊', '😂']);
  assert.equal(parsed['sound-sha256'], sha);
  assert.ok(parsed['sticker-pack-id']);

  // Verificar también lectura de TIFF Big-Endian ("MM")
  const js = Buffer.from(JSON.stringify({ 'sticker-pack-name': 'BE Pack', 'sound-sha256': sha }), 'utf8');
  const beHdr = Buffer.alloc(26);
  beHdr.set([0x4d, 0x4d, 0x00, 0x2a], 0);
  beHdr.writeUInt32BE(8, 4);
  beHdr.writeUInt16BE(1, 8);
  beHdr.writeUInt16BE(0x5741, 10);
  beHdr.writeUInt16BE(7, 12);
  beHdr.writeUInt32BE(js.length, 14);
  beHdr.writeUInt32BE(26, 18);
  beHdr.writeUInt32BE(0, 22);
  const parsedBe = parseWhatsAppExif(Buffer.concat([beHdr, js]));
  assert.equal(parsedBe['sticker-pack-name'], 'BE Pack');
  assert.equal(parsedBe['sound-sha256'], sha);
});

test('webp: converts still 512x512 WebP to valid 2-frame animated WebP with EXIF', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-webp-'));
  const stillWebp = path.join(tmpDir, 'still.webp');
  try {
    await runFfmpeg([
      '-f', 'lavfi',
      '-i', 'color=c=0x2288ff@0.8:s=512x512:d=0.1,format=rgba',
      '-frames:v', '1',
      '-c:v', 'libwebp',
      '-q:v', '75',
      stillWebp
    ]);

    const stillBuf = fs.readFileSync(stillWebp);
    const exif = buildWhatsAppExif({
      packName: 'AnimTest',
      publisher: 'Tester',
      emojis: ['🎵'],
      soundSha256: 'TEST_SHA_BASE64'
    });

    // Probar inyección en estático
    const withExif = injectExifIntoWebp(stillBuf, exif);
    const stillParsed = parseWebp(withExif);
    assert.equal(stillParsed.width, 512);
    assert.equal(stillParsed.height, 512);
    assert.equal(stillParsed.hasExif, true);
    assert.equal(stillParsed.exifJson['sound-sha256'], 'TEST_SHA_BASE64');

    // Probar conversión a WebP animado válido (2 cuadros, 4000 ms)
    const animBuf = buildAnimatedWebpFromStill(stillBuf, {
      durationMs: 4000,
      exifBuffer: exif
    });
    const animParsed = parseWebp(animBuf);
    assert.equal(animParsed.animated, true);
    assert.equal(animParsed.width, 512);
    assert.equal(animParsed.height, 512);
    assert.equal(animParsed.frames, 2);
    assert.equal(animParsed.durationMs, 4000);
    assert.equal(animParsed.exifJson['sound-sha256'], 'TEST_SHA_BASE64');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
