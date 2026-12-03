import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { runFfmpeg } from '../src/media/ffmpeg.js';
import { parseWebp } from '../src/media/webp.js';
import { DATA_DIR } from '../src/config.js';

test('HTTP API: health, static UI, probe, build sticker, serve WebP/OGG, patch EXIF & delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-api-'));
  const libDir = path.join(tmpDir, 'library');
  const sampleVideo = path.join(tmpDir, 'clip.mp4');

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=320x320:rate=15:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=600:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-shortest',
    sampleVideo
  ]);

  const app = createApp({ autoConnect: false, libraryDir: libDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & UI HTML
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.ffmpeg.ok, true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('SoundStick Studio'));

    // 2. Probe multipart
    const videoBuf = fs.readFileSync(sampleVideo);
    const probeForm = new FormData();
    probeForm.append('file', new Blob([videoBuf], { type: 'video/mp4' }), 'clip.mp4');
    const probeRes = await fetch(`${base}/api/media/probe`, { method: 'POST', body: probeForm });
    assert.equal(probeRes.status, 200);
    const probeJson = await probeRes.json();
    assert.equal(probeJson.info.hasVideo, true);
    assert.equal(probeJson.info.hasAudio, true);

    // 3. Build sticker via multipart API
    const buildForm = new FormData();
    buildForm.append('visual', new Blob([videoBuf], { type: 'video/mp4' }), 'clip.mp4');
    buildForm.append(
      'options',
      JSON.stringify({
        title: 'API Test Sticker',
        packName: 'Pack API',
        publisher: 'Bot',
        emoji: '🎧',
        visualDurationSec: 1.8
      })
    );
    const buildRes = await fetch(`${base}/api/stickers/build`, { method: 'POST', body: buildForm });
    assert.equal(buildRes.status, 200);
    const buildJson = await buildRes.json();
    assert.equal(buildJson.ok, true);
    const id = buildJson.sticker.id;
    assert.ok(id);

    // 4. Descargar WebP y OGG generados (incluyendo Range 206)
    const webpRes = await fetch(`${base}/api/stickers/${id}/webp`);
    assert.equal(webpRes.status, 200);
    const webpBuf = Buffer.from(await webpRes.arrayBuffer());
    assert.equal(webpBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(webpBuf.subarray(8, 12).toString('ascii'), 'WEBP');

    const oggRes = await fetch(`${base}/api/stickers/${id}/ogg`, {
      headers: { Range: 'bytes=0-15' }
    });
    assert.equal(oggRes.status, 206);
    const oggHead = Buffer.from(await oggRes.arrayBuffer());
    assert.equal(oggHead.subarray(0, 4).toString('ascii'), 'OggS');

    // 5. Actualizar metadatos y comprobar re-etiquetado EXIF preservando sound-sha256
    const patchRes = await fetch(`${base}/api/stickers/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renombrado', packName: 'Nuevo Pack', publisher: 'Autor Demo' })
    });
    assert.equal(patchRes.status, 200);
    const updatedWebp = Buffer.from(await (await fetch(`${base}/api/stickers/${id}/webp`)).arrayBuffer());
    const parsedWebp = parseWebp(updatedWebp);
    assert.equal(parsedWebp.exifJson['sticker-pack-name'], 'Nuevo Pack');
    assert.equal(parsedWebp.exifJson['sound-sha256'], buildJson.sticker.audio.sha256Base64);

    // 6. Rango sufijo ("bytes=-N" = últimos N bytes)
    const fullOgg = Buffer.from(await (await fetch(`${base}/api/stickers/${id}/ogg`)).arrayBuffer());
    const tailRes = await fetch(`${base}/api/stickers/${id}/ogg`, { headers: { Range: 'bytes=-8' } });
    assert.equal(tailRes.status, 206);
    const tail = Buffer.from(await tailRes.arrayBuffer());
    assert.deepEqual(tail, fullOgg.subarray(fullOgg.length - 8));

    // 7. Eliminar de la biblioteca
    const delRes = await fetch(`${base}/api/stickers/${id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const listJson = await (await fetch(`${base}/api/stickers`)).json();
    assert.equal(listJson.stickers.length, 0);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('HTTP API: bloquea peticiones de otras webs (CSRF) y DNS rebinding', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-sec-'));
  const app = createApp({ autoConnect: false, libraryDir: path.join(tmpDir, 'library') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const before = (await (await fetch(`${base}/api/settings`)).json()).settings;

    // POST desde otra web (Origin distinto) -> 403 y sin cambios
    const evil = await rawRequest(port, {
      method: 'POST',
      path: '/api/settings',
      headers: { Origin: 'https://web-maliciosa.example', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ autoBotSelfChat: !before.autoBotSelfChat })
    });
    assert.equal(evil.status, 403);

    // Sec-Fetch-Site cross-site también se rechaza en la API
    const crossSite = await rawRequest(port, {
      path: '/api/status',
      headers: { 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(crossSite.status, 403);

    // Host no local (DNS rebinding) -> 403
    const rebinding = await rawRequest(port, {
      path: '/api/status',
      headers: { Host: `atacante.example:${port}` }
    });
    assert.equal(rebinding.status, 403);

    const after = (await (await fetch(`${base}/api/settings`)).json()).settings;
    assert.equal(after.autoBotSelfChat, before.autoBotSelfChat);

    // La propia interfaz (mismo origen) sí puede escribir
    const sameOrigin = await rawRequest(port, {
      method: 'POST',
      path: '/api/settings',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ packName: 'Pack Seguro' })
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(JSON.parse(sameOrigin.body).settings.packName, 'Pack Seguro');
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP API: ignora options.id del cliente y emite progreso por SSE', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-build-'));
  const sampleVideo = path.join(tmpDir, 'clip.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=160x160:rate=10:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=700:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-shortest',
    sampleVideo
  ]);

  const app = createApp({ autoConnect: false, libraryDir: path.join(tmpDir, 'library') });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;

  const sseAbort = new AbortController();
  try {
    // Escuchar eventos SSE mientras se construye
    const sseRes = await fetch(`${base}/api/events`, { signal: sseAbort.signal });
    const reader = sseRes.body.getReader();
    let sseText = '';
    const sseDone = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          sseText += Buffer.from(value).toString('utf8');
        }
      } catch {
        // abortado
      }
    })();

    const form = new FormData();
    form.append('visual', new Blob([fs.readFileSync(sampleVideo)], { type: 'video/mp4' }), 'clip.mp4');
    form.append('options', JSON.stringify({ id: '../../escapar', progressId: 'test_progress_1' }));
    const res = await fetch(`${base}/api/stickers/build`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.sticker.id, /^stk_[0-9]+_[0-9a-f]+$/);
    // Sin el arreglo, el trabajo se habría creado en data/tmp/../../escapar
    assert.equal(fs.existsSync(path.join(DATA_DIR, '..', 'escapar')), false);

    sseAbort.abort();
    await sseDone;
    assert.ok(sseText.includes('event: progress'), 'Debe emitir eventos de progreso');
    assert.ok(sseText.includes('"id":"test_progress_1"'));
    assert.ok(sseText.includes('"stage":"audio"'));
  } finally {
    sseAbort.abort();
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
