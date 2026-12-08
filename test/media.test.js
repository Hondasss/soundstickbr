import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runFfmpeg, probeMedia } from '../src/media/ffmpeg.js';
import { parseWebp } from '../src/media/webp.js';
import { buildSoundSticker } from '../src/media/builder.js';
import { normalizeTiktokUrl, normalizeYoutubeUrl, parseTimestamp } from '../src/media/youtube.js';
import { normalizeGifUrl } from '../src/media/gif.js';

test('media pipeline: video with audio -> animated 512x512 WebP + Opus 48kHz + EXIF sound-sha256', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-media-'));
  const inputVideo = path.join(tmpDir, 'sample.mp4');
  const outDir = path.join(tmpDir, 'out_video');
  try {
    // Sintetizar video de 3 s con audio 440 Hz
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-shortest',
      inputVideo
    ]);

    const res = await buildSoundSticker({
      visualPath: inputVideo,
      outDir,
      options: {
        title: 'Prueba Video',
        packName: 'Pack Test',
        publisher: 'Tester',
        emoji: '🔥',
        visualStartSec: 0,
        visualDurationSec: 2.5,
        fitMode: 'contain',
        maxStickerKb: 500
      }
    });

    assert.equal(res.verified.exifSoundSha256Match, true);
    assert.equal(res.verified.webpUnderBudget, true);
    assert.equal(res.verified.audioUnderLimit, true);
    assert.equal(res.visual.width, 512);
    assert.equal(res.visual.height, 512);
    assert.equal(res.visual.animated, true);
    assert.ok(res.visual.sizeBytes <= 500 * 1024, `WebP excedió 500 KB: ${res.visual.sizeBytes}`);

    // Verificar SHA-256 exacto entre EXIF del WebP y bytes reales del OGG
    const oggBuf = fs.readFileSync(res.oggPath);
    const actualSha = crypto.createHash('sha256').update(oggBuf).digest('base64');
    const webpInfo = parseWebp(fs.readFileSync(res.webpPath));
    assert.equal(webpInfo.exifJson['sound-sha256'], actualSha);
    assert.equal(webpInfo.exifJson['sticker-pack-name'], 'Pack Test');

    // Verificar que el audio es Ogg/Opus 48 kHz mono sin streams extra
    const oggProbe = await probeMedia(res.oggPath);
    assert.equal(oggProbe.hasAudio, true);
    assert.equal(oggProbe.hasVideo, false);
    assert.equal(oggProbe.audio.codec, 'opus');
    assert.equal(oggProbe.audio.sampleRate, 48000);
    assert.equal(oggProbe.audio.channels, 1);

    // Verificar waveform de 64 barras en 0..100
    assert.equal(res.audio.waveform.length, 64);
    assert.equal(Math.max(...res.audio.waveform), 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media pipeline: static PNG + stereo WAV -> 2-frame animated WebP + stereo Opus', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-img-'));
  const inputPng = path.join(tmpDir, 'pic.png');
  const inputWav = path.join(tmpDir, 'sound.wav');
  const outDir = path.join(tmpDir, 'out_img');
  try {
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=0xff4466:s=400x260:d=0.1',
      '-frames:v', '1',
      inputPng
    ]);
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=523:duration=2.4',
      '-f', 'lavfi', '-i', 'sine=frequency=659:duration=2.4',
      '-filter_complex', '[0:a][1:a]amerge=inputs=2[a]',
      '-map', '[a]', '-ac', '2', '-ar', '48000',
      inputWav
    ]);

    const res = await buildSoundSticker({
      visualPath: inputPng,
      audioPath: inputWav,
      outDir,
      options: {
        title: 'Imagen Estéreo',
        fitMode: 'cover',
        stereo: true,
        audioDurationSec: 2.2
      }
    });

    assert.equal(res.visual.sourceKind, 'image');
    assert.equal(res.visual.animated, true);
    assert.equal(res.visual.width, 512);
    assert.equal(res.visual.height, 512);
    assert.equal(res.visual.frames, 2);
    assert.equal(res.audio.channels, 2);
    assert.equal(res.verified.exifSoundSha256Match, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media pipeline: animated GIF + separate audio (loop) & >6s video triggers smart planner', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-edge-'));
  const gifFile = path.join(tmpDir, 'anim.gif');
  const audioFile = path.join(tmpDir, 'clip.wav');
  const longVideo = path.join(tmpDir, 'long.mp4');
  try {
    // GIF corto de 1.2 s
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=200x200:rate=10:duration=1.2',
      gifFile
    ]);
    // Audio más largo de 3.2 s
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3.2',
      '-ar', '48000', '-ac', '1',
      audioFile
    ]);

    const looped = await buildSoundSticker({
      visualPath: gifFile,
      audioPath: audioFile,
      outDir: path.join(tmpDir, 'out_loop'),
      options: {
        syncMode: 'loop',
        audioDurationSec: 3.0,
        fitMode: 'contain'
      }
    });
    assert.equal(looped.visual.animated, true);
    assert.ok(looped.visual.duration >= 2.5, `GIF en loop debe acercarse a 3 s, fue ${looped.visual.duration}`);
    assert.equal(looped.verified.exifSoundSha256Match, true);

    const frozen = await buildSoundSticker({
      visualPath: gifFile,
      audioPath: audioFile,
      outDir: path.join(tmpDir, 'out_freeze'),
      options: {
        syncMode: 'freeze',
        audioDurationSec: 3.0
      }
    });
    assert.equal(frozen.visual.animated, true);
    assert.ok(frozen.visual.duration >= 2.5, `GIF freeze debe acercarse a 3 s, fue ${frozen.visual.duration}`);

    // Video ruidoso de 7 s para ejercitar el planificador de muestreo y ajuste < 500 KB
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=512x512:rate=20:duration=7',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-shortest',
      longVideo
    ]);
    const planned = await buildSoundSticker({
      visualPath: longVideo,
      outDir: path.join(tmpDir, 'out_long'),
      options: {
        visualDurationSec: 7,
        audioDurationSec: 7,
        maxStickerKb: 500
      }
    });
    assert.equal(planned.visual.animated, true);
    assert.ok(planned.visual.sizeBytes <= 500 * 1024, `Video largo debe caber en 500 KB, fue ${planned.visual.sizeBytes}`);
    assert.equal(planned.verified.exifSoundSha256Match, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('youtube: only accepts http(s) YouTube links', () => {
  assert.equal(normalizeYoutubeUrl('https://www.youtube.com/watch?v=abc123'), 'https://www.youtube.com/watch?v=abc123');
  assert.equal(normalizeYoutubeUrl(' https://youtu.be/abc123 '), 'https://youtu.be/abc123');
  assert.ok(normalizeYoutubeUrl('https://music.youtube.com/watch?v=abc123'));
  assert.equal(normalizeYoutubeUrl('https://evil.com/?u=youtube.com'), null);
  assert.equal(normalizeYoutubeUrl('https://youtube.com.evil.com/watch?v=x'), null);
  assert.equal(normalizeYoutubeUrl('file:///C:/secret.txt'), null);
  assert.equal(normalizeYoutubeUrl('--exec calc'), null);
  assert.equal(normalizeYoutubeUrl('https://user:pass@youtube.com/watch?v=x'), null);
});

test('tiktok: only accepts http(s) TikTok links', () => {
  assert.equal(normalizeTiktokUrl('https://www.tiktok.com/@user/video/7300000000000000000'), 'https://www.tiktok.com/@user/video/7300000000000000000');
  assert.ok(normalizeTiktokUrl(' https://vm.tiktok.com/ZMabc123/ '));
  assert.ok(normalizeTiktokUrl('https://vt.tiktok.com/ZSabc123/'));
  assert.ok(normalizeTiktokUrl('https://m.tiktok.com/v/7300000000000000000.html'));
  assert.equal(normalizeTiktokUrl('https://www.youtube.com/watch?v=abc123'), null);
  assert.equal(normalizeTiktokUrl('https://evil.com/?u=tiktok.com'), null);
  assert.equal(normalizeTiktokUrl('https://tiktok.com.evil.com/@u/video/1'), null);
  assert.equal(normalizeTiktokUrl('file:///etc/passwd'), null);
  assert.equal(normalizeTiktokUrl('--exec calc'), null);
  assert.equal(normalizeTiktokUrl('https://user:pass@www.tiktok.com/@u/video/1'), null);
});

test('gif: only accepts https Giphy/Tenor links (pasted from Teams)', () => {
  assert.ok(normalizeGifUrl('https://media3.giphy.com/media/v1.Y2lk/hSKmTGxFrdP6Hfh5ff/giphy.gif'));
  assert.ok(normalizeGifUrl('https://i.giphy.com/hSKmTGxFrdP6Hfh5ff.gif'));
  assert.ok(normalizeGifUrl('https://media.tenor.com/abc/cat.gif'));
  assert.equal(normalizeGifUrl('http://media3.giphy.com/media/x/giphy.gif'), null);
  assert.equal(normalizeGifUrl('https://giphy.com.evil.com/x.gif'), null);
  assert.equal(normalizeGifUrl('https://evil.com/?u=media.giphy.com'), null);
  assert.equal(normalizeGifUrl('https://127.0.0.1/x.gif'), null);
  assert.equal(normalizeGifUrl('https://media.giphy.com:8443/x.gif'), null);
  assert.equal(normalizeGifUrl('file:///etc/passwd'), null);
});

test('youtube: parses optional timestamps', () => {
  assert.equal(parseTimestamp(''), null);
  assert.equal(parseTimestamp('83'), 83);
  assert.equal(parseTimestamp('1:23'), 83);
  assert.equal(parseTimestamp('1:02:03'), 3723);
  assert.equal(parseTimestamp('12.5'), 12.5);
  assert.ok(Number.isNaN(parseTimestamp('1:2:3:4')));
  assert.ok(Number.isNaN(parseTimestamp('abc')));
  assert.ok(Number.isNaN(parseTimestamp('-5')));
});
