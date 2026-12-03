// Se carga con `node --import ./test/setup.js --test ...` antes que cualquier test.
// Aísla las pruebas en una carpeta de datos temporal para no tocar nunca `data/`
// (sesión de WhatsApp, contactos ni biblioteca reales del usuario).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.SOUNDSTICK_DATA_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soundstick-test-data-'));
  process.env.SOUNDSTICK_DATA_DIR = dir;
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignorar
    }
  });
}
