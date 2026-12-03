import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exec } from 'node:child_process';
import {
  APP_VERSION,
  DATA_DIR,
  SERVER_HOST,
  SERVER_PORT,
  cleanupStaleTmp,
  ensureDataDirs
} from './config.js';
import { checkFfmpeg } from './media/ffmpeg.js';
import { StickerLibrary } from './storage/library.js';
import { WhatsAppClient } from './whatsapp/client.js';
import { createRequestHandler } from './api/routes.js';

export function createApp({ autoConnect = false, libraryDir = undefined } = {}) {
  ensureDataDirs();
  const library = new StickerLibrary(libraryDir);
  const whatsapp = new WhatsAppClient({ library });
  const router = createRequestHandler({ whatsapp, library });
  const server = http.createServer(router.handler);

  if (autoConnect && whatsapp.hasSavedAuth()) {
    void whatsapp.connect();
  }

  return {
    server,
    whatsapp,
    library,
    async stop() {
      router.close();
      await whatsapp.disconnect();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function isLoopbackHost(host) {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

// Solo iniciar servidor si se ejecuta directamente (`node src/server.js`)
const isMain = Boolean(
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
);

if (isMain) {
  const shouldOpenBrowser = process.env.OPEN_BROWSER === '1' && process.env.NO_BROWSER !== '1';
  const browserHost = SERVER_HOST === '0.0.0.0' || SERVER_HOST === '::' ? '127.0.0.1' : SERVER_HOST;
  const url = `http://${browserHost}:${SERVER_PORT}`;

  ensureDataDirs();
  cleanupStaleTmp();

  const ffmpeg = await checkFfmpeg();
  if (!ffmpeg.ok) {
    console.warn('');
    console.warn('⚠️  No se encontró FFmpeg/FFprobe en el PATH. Sin FFmpeg no se pueden crear stickers.');
    console.warn('    Windows:  winget install -e --id Gyan.FFmpeg');
    console.warn('    macOS:    brew install ffmpeg');
    console.warn('    Linux:    sudo apt install ffmpeg   (o el gestor de tu distribución)');
    console.warn('');
  } else {
    console.log(`🎬 ${ffmpeg.ffmpeg}`);
  }

  const app = createApp({ autoConnect: true });

  app.server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error('');
      console.error(`❌ El puerto ${SERVER_PORT} ya está en uso.`);
      console.error('   Probablemente SoundStick Studio ya está abierto en otra ventana.');
      console.error(`   Ábrelo en ${url} o usa otro puerto: PORT=4000 npm start`);
      console.error('');
      if (shouldOpenBrowser) openBrowser(url);
    } else {
      console.error('❌ No se pudo iniciar el servidor:', err.message);
    }
    process.exit(1);
  });

  app.server.listen(SERVER_PORT, SERVER_HOST, () => {
    console.log('');
    console.log('======================================================');
    console.log(`  🔊 SoundStick Studio v${APP_VERSION}`);
    console.log(`  🌐 Abre en tu navegador: ${url}`);
    console.log(`  📁 Datos locales: ${DATA_DIR}`);
    console.log('  ⏹  Pulsa Ctrl+C para cerrar');
    console.log('======================================================');
    console.log('');
    if (!isLoopbackHost(SERVER_HOST)) {
      console.warn(`⚠️  Escuchando en ${SERVER_HOST}: cualquier equipo de tu red podrá usar esta app`);
      console.warn('    (y enviar mensajes desde tu WhatsApp vinculado). No hay contraseña.');
      console.warn('    Si no lo necesitas, arranca sin HOST para usar solo 127.0.0.1.');
      console.warn('');
    }
    if (shouldOpenBrowser) {
      openBrowser(url);
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nCerrando SoundStick Studio…');
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    try {
      await app.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
