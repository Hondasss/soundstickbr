import { tr } from '../i18n.js';

// Al copiar un GIF en Teams (o en webs como Giphy) el portapapeles lleva un <img> con el enlace,
// no el archivo. Solo se descargan GIFs de estos servicios, nunca de cualquier dirección:
// así nadie puede usar SoundStick para que tu ordenador visite otras webs.
const GIF_HOST = /^(media\d*\.giphy\.com|i\.giphy\.com|media\d*\.tenor\.com|c\.tenor\.com)$/i;
const ALLOWED_TYPES = new Set(['image/gif', 'image/webp', 'video/mp4']);
const EXT_BY_TYPE = { 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4' };
const MAX_GIF_BYTES = 40 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 30_000;

/** Devuelve la URL si es https y de Giphy/Tenor; si no, null. */
export function normalizeGifUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password || url.port) return null;
  if (!GIF_HOST.test(url.hostname)) return null;
  return url.toString();
}

/** Descarga el GIF (siguiendo redirecciones solo dentro de Giphy/Tenor) con límite de tamaño. */
export async function fetchGif(rawUrl) {
  let url = normalizeGifUrl(rawUrl);
  if (!url) throw Object.assign(new Error(tr('Solo se pueden pegar GIFs de Giphy o Tenor.', 'Only GIFs from Giphy or Tenor can be pasted.')), { statusCode: 400 });

  let res;
  for (let i = 0; ; i++) {
    try {
      res = await fetch(url, {
        redirect: 'manual',
        headers: { Accept: 'image/gif,image/webp;q=0.9,video/mp4;q=0.8' },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch {
      throw Object.assign(new Error(tr('No se pudo descargar el GIF. ¿Hay conexión a internet?', 'Could not download the GIF. Are you online?')), { statusCode: 502 });
    }
    if (res.status < 300 || res.status >= 400) break;
    const next = normalizeGifUrl(new URL(res.headers.get('location') || '', url).toString());
    if (!next || i >= MAX_REDIRECTS) {
      throw Object.assign(new Error(tr('El GIF redirige a una dirección no permitida.', 'The GIF redirects to an address that isn’t allowed.')), { statusCode: 502 });
    }
    url = next;
  }
  if (!res.ok) {
    throw Object.assign(new Error(tr(`El servidor del GIF respondió ${res.status}.`, `The GIF server answered ${res.status}.`)), { statusCode: 502 });
  }

  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_TYPES.has(type)) {
    throw Object.assign(new Error(tr('Ese enlace no es un GIF.', 'That link isn’t a GIF.')), { statusCode: 415 });
  }
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_GIF_BYTES) {
    throw Object.assign(new Error(tr('El GIF es demasiado grande.', 'The GIF is too big.')), { statusCode: 413 });
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_GIF_BYTES) {
      throw Object.assign(new Error(tr('El GIF es demasiado grande.', 'The GIF is too big.')), { statusCode: 413 });
    }
    chunks.push(chunk);
  }

  const base = (new URL(url).pathname.split('/').filter(Boolean).at(-2) || 'gif').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'gif';
  return { buffer: Buffer.concat(chunks), type, fileName: `${base}${EXT_BY_TYPE[type]}` };
}
