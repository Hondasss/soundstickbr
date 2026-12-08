import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { tr } from '../i18n.js';
import { runFfmpeg } from './ffmpeg.js';

const execFileAsync = promisify(execFile);

// yt-dlp es opcional: solo hace falta para la herramienta «Sacarlo de YouTube».
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const MAX_FILESIZE = '500M';
const DEFAULT_TIMEOUT_MS = 15 * 60_000;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be'
]);

export async function checkYtDlp() {
  try {
    const { stdout } = await execFileAsync(YTDLP_BIN, ['--version'], { timeout: 10_000 });
    return { ok: true, version: stdout.trim() };
  } catch {
    return { ok: false };
  }
}

// TikTok: enlaces normales y cortos (vm./vt. redirigen al video; yt-dlp los resuelve)
const TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com'
]);

function normalizeUrlForHosts(raw, hosts) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!hosts.has(url.hostname.toLowerCase())) return null;
  return url.toString();
}

/** Devuelve la URL normalizada si es un enlace de YouTube por http(s); si no, null. */
export function normalizeYoutubeUrl(raw) {
  return normalizeUrlForHosts(raw, YOUTUBE_HOSTS);
}

/** Devuelve la URL normalizada si es un enlace de TikTok por http(s); si no, null. */
export function normalizeTiktokUrl(raw) {
  return normalizeUrlForHosts(raw, TIKTOK_HOSTS);
}

/** Acepta «83», «83.5», «1:23» o «1:02:03». Vacío → null. Inválido → NaN. */
export function parseTimestamp(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!/^\d{1,3}(:\d{1,2}){0,2}(\.\d+)?$/.test(text)) return NaN;
  return text.split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
}

function formatArgs(format) {
  if (format === 'mp3') {
    return ['-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0'];
  }
  // H.264 + AAC en MP4 para que el navegador lo pueda previsualizar
  return ['-f', 'bv*+ba/b', '-S', 'res:1080,vcodec:h264,acodec:aac,ext:mp4:m4a', '--merge-output-format', 'mp4'];
}

/** Recorta con FFmpeg local (más preciso y fiable que pedirle el tramo a YouTube). */
async function trimLocally(inputPath, format, start, end) {
  const from = start ?? 0;
  const outPath = inputPath.replace(/(\.\w+)$/, '.clip$1');
  const args = ['-ss', String(from), '-i', inputPath];
  if (end !== null) args.push('-t', String(end - from));
  if (format === 'mp3') {
    args.push('-vn', '-c:a', 'libmp3lame', '-q:a', '2');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart');
  }
  args.push(outPath);
  await runFfmpeg(args, { timeoutMs: 10 * 60_000 });
  fs.rmSync(inputPath, { force: true });
  return outPath;
}

/** Traduce los fallos típicos de yt-dlp a algo que el usuario pueda resolver. */
function explainFailure(stderr, site = 'YouTube') {
  const lastError = stderr.split(/\r?\n/).reverse().find((l) => l.startsWith('ERROR:')) || stderr.trim().split(/\r?\n/).pop() || '';
  if (/403|Forbidden|Sign in to confirm|nsig|PO Token|Requested format is not available/i.test(stderr)) {
    return tr(
      `${site} rechazó la descarga. Casi siempre se arregla actualizando yt-dlp: winget upgrade yt-dlp.yt-dlp (Windows), brew upgrade yt-dlp (macOS) o pipx upgrade yt-dlp (Linux).`,
      `${site} refused the download. Updating yt-dlp almost always fixes it: winget upgrade yt-dlp.yt-dlp (Windows), brew upgrade yt-dlp (macOS) or pipx upgrade yt-dlp (Linux).`
    );
  }
  if (/Private video|Video unavailable|age|members-only/i.test(lastError)) {
    return tr(`Este video no se puede descargar: ${lastError.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').slice(0, 200)}`, `This video can’t be downloaded: ${lastError.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').slice(0, 200)}`);
  }
  return tr(`No se pudo descargar: ${lastError.slice(0, 300)}`, `Could not download it: ${lastError.slice(0, 300)}`);
}

/**
 * Descarga un video de YouTube (o TikTok, con `site`) como MP3 o MP4 dentro de `outDir`.
 * `start`/`end` (segundos, opcionales) recortan el resultado a ese tramo.
 */
export async function downloadFromYoutube({ url, format, start = null, end = null, outDir, onProgress, timeoutMs = DEFAULT_TIMEOUT_MS, site = 'YouTube' }) {
  const result = await runYtDlp({ url, format, outDir, onProgress, timeoutMs, site });
  if (start === null && end === null) return result;
  return { ...result, filePath: await trimLocally(result.filePath, format, start, end) };
}

function runYtDlp({ url, format, outDir, onProgress, timeoutMs, site }) {
  const args = [
    '--no-config', // nunca leer configuraciones del usuario (podrían ejecutar comandos)
    '--no-playlist',
    '--newline',
    '--no-mtime',
    '--max-filesize', MAX_FILESIZE,
    '-o', path.join(outDir, '%(title).80B [%(id)s].%(ext)s'),
    ...formatArgs(format)
  ];
  if (process.env.FFMPEG_PATH) args.push('--ffmpeg-location', process.env.FFMPEG_PATH);
  args.push('--', url);

  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      finish(reject, new Error(tr(`La descarga de ${site} tardó demasiado.`, `The ${site} download took too long.`)));
    }, timeoutMs);

    let buffered = '';
    proc.stdout.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop();
      for (const line of lines) {
        const m = /\[download\]\s+([\d.]+)%/.exec(line);
        if (m) onProgress?.(Math.min(100, Number(m[1])));
      }
    });
    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    proc.on('error', (err) => {
      finish(
        reject,
        err.code === 'ENOENT'
          ? Object.assign(new Error(tr('yt-dlp no está instalado.', 'yt-dlp is not installed.')), { statusCode: 501 })
          : err
      );
    });
    proc.on('close', (code) => {
      if (code !== 0) {
        finish(reject, new Error(explainFailure(stderr, site)));
        return;
      }
      const wanted = format === 'mp3' ? /\.mp3$/i : /\.mp4$/i;
      const file = fs.readdirSync(outDir).find((name) => wanted.test(name));
      if (!file) {
        finish(reject, new Error(tr(`No se descargó nada. ¿Es un directo, o pesa más de ${MAX_FILESIZE}B?`, `Nothing was downloaded. Is it a live stream, or bigger than ${MAX_FILESIZE}B?`)));
        return;
      }
      const filePath = path.join(outDir, file);
      const title = file.replace(/ \[[\w-]{6,}\]\.\w+$/, '').replace(/\.\w+$/, '');
      finish(resolve, { filePath, fileName: file.replace(/ \[[\w-]{6,}\](\.\w+)$/, '$1'), title });
    });
  });
}
