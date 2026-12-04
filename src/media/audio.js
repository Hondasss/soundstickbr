import fs from 'node:fs';
import crypto from 'node:crypto';
import { LIMITS } from '../config.js';
import { tr } from '../i18n.js';
import { runFfmpeg, runFfmpegToBuffer, probeMedia } from './ffmpeg.js';

export const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';

/**
 * Reduce PCM mono s16le a `bars` barras de intensidad normalizadas a 0..100.
 */
export function waveformFromPcm(pcm, bars = 64) {
  const samples = Math.floor(pcm.length / 2);
  const levels = new Array(bars).fill(0);
  if (samples === 0) return Uint8Array.from(levels);

  const perBar = Math.max(1, Math.floor(samples / bars));
  for (let bar = 0; bar < bars; bar++) {
    const from = bar * perBar;
    const to = Math.min(samples, from + perBar);
    let sum = 0;
    for (let i = from; i < to; i++) {
      sum += Math.abs(pcm.readInt16LE(i * 2));
    }
    levels[bar] = to > from ? sum / (to - from) : 0;
  }
  const peak = Math.max(...levels) || 1;
  return Uint8Array.from(levels.map((v) => Math.min(100, Math.round((v / peak) * 100))));
}

export async function computeWaveform(audioPath, bars = 64, sampleRate = 8000) {
  const pcm = await runFfmpegToBuffer([
    '-i', audioPath,
    '-vn',
    '-f', 's16le',
    '-ac', '1',
    '-ar', String(sampleRate),
    '-'
  ]);
  return waveformFromPcm(pcm, bars);
}

/**
 * Codifica cualquier archivo de audio/video en un Ogg/Opus limpio a 48 kHz
 * compatible con WhatsApp Sound Stickers (`audio/ogg; codecs=opus`, < 950 KB).
 */
export async function encodeStickerAudio(
  inputPath,
  outputOggPath,
  {
    startSec = 0,
    durationSec = null,
    stereo = false,
    volume = 1.0,
    fadeMs = 8,
    leadMs = 0,
    maxBytes = LIMITS.MAX_AUDIO_BYTES
  } = {}
) {
  const probe = await probeMedia(inputPath);
  if (!probe.hasAudio) {
    throw new Error(tr('El archivo seleccionado no contiene pista de audio.', 'The selected file has no audio track.'));
  }

  const sourceDur = probe.audio?.duration || probe.duration || 0;
  const safeStart = Math.max(0, Number(startSec) || 0) + Math.max(0, (Number(leadMs) || 0) / 1000);
  const availDur = sourceDur > 0 ? Math.max(0.2, sourceDur - safeStart) : LIMITS.DEFAULT_MAX_DURATION_SECONDS;

  let targetDur = durationSec && Number(durationSec) > 0
    ? Math.min(Number(durationSec), LIMITS.MAX_DURATION_SECONDS)
    : Math.min(availDur, LIMITS.DEFAULT_MAX_DURATION_SECONDS);
  if (sourceDur > 0) {
    targetDur = Math.min(targetDur, Math.max(0.2, availDur));
  }
  targetDur = Math.max(0.2, targetDur);

  const channels = stereo && (probe.audio?.channels || 1) >= 2 ? 2 : 1;
  const clampedVol = Math.max(0.1, Math.min(4.0, Number(volume) || 1.0));
  const fadeSec = Math.min(0.05, Math.max(0, (Number(fadeMs) || 0) / 1000));

  const filters = ['aresample=48000:first_pts=0'];
  if (Math.abs(clampedVol - 1.0) > 0.01) {
    filters.push(`volume=${clampedVol.toFixed(2)}`);
  }
  if (fadeSec > 0 && targetDur > fadeSec * 3) {
    const fadeOutStart = Math.max(0, targetDur - fadeSec);
    filters.push(`afade=t=in:st=0:d=${fadeSec.toFixed(4)}`);
    filters.push(`afade=t=out:st=${fadeOutStart.toFixed(4)}:d=${fadeSec.toFixed(4)}`);
  }

  // Etapa 1: decodificar a PCM limpio (elimina carátulas Theora y timestamps negativos)
  const wavPath = `${outputOggPath}.tmp.wav`;
  try {
    const wavArgs = [];
    if (safeStart > 0) {
      wavArgs.push('-ss', safeStart.toFixed(3));
    }
    wavArgs.push(
      '-i', inputPath,
      '-vn',
      '-map', '0:a:0',
      '-af', filters.join(','),
      '-ac', String(channels),
      '-ar', '48000',
      '-c:a', 'pcm_s16le',
      '-t', targetDur.toFixed(3),
      wavPath
    );
    await runFfmpeg(wavArgs);

    // Etapa 2: codificar a Ogg/Opus ajustando bitrate si supera el límite de 950 KB
    const attempts = channels === 2
      ? [
          { ch: 2, kbps: 64, app: 'audio' },
          { ch: 2, kbps: 48, app: 'audio' },
          { ch: 1, kbps: 32, app: 'audio' },
          { ch: 1, kbps: 24, app: 'audio' },
          { ch: 1, kbps: 16, app: 'voip' }
        ]
      : [
          { ch: 1, kbps: 32, app: 'audio' },
          { ch: 1, kbps: 24, app: 'audio' },
          { ch: 1, kbps: 16, app: 'voip' },
          { ch: 1, kbps: 12, app: 'voip' }
        ];

    let usedAttempt = attempts[0];
    let finalBytes = 0;

    for (const attempt of attempts) {
      usedAttempt = attempt;
      await runFfmpeg([
        '-i', wavPath,
        '-vn',
        '-ac', String(attempt.ch),
        '-ar', '48000',
        '-c:a', 'libopus',
        '-b:a', `${attempt.kbps}k`,
        '-vbr', 'on',
        '-application', attempt.app,
        '-map_metadata', '-1',
        outputOggPath
      ]);
      finalBytes = fs.statSync(outputOggPath).size;
      if (finalBytes <= maxBytes) break;
    }

    if (finalBytes > maxBytes) {
      throw new Error(
        tr(`El audio pesa ${(finalBytes / 1024).toFixed(1)} KB y supera el límite de WhatsApp (${Math.round(maxBytes / 1024)} KB). Recorta la duración.`, `The audio is ${(finalBytes / 1024).toFixed(1)} KB and exceeds WhatsApp's limit (${Math.round(maxBytes / 1024)} KB). Make it shorter.`)
      );
    }

    const oggBuf = fs.readFileSync(outputOggPath);
    const sha256Base64 = crypto.createHash('sha256').update(oggBuf).digest('base64');
    const outProbe = await probeMedia(outputOggPath);
    const actualDuration = outProbe.duration > 0 ? outProbe.duration : targetDur;
    const seconds = Math.max(1, Math.round(actualDuration));
    const waveform = await computeWaveform(wavPath, 64);

    return {
      oggPath: outputOggPath,
      sizeBytes: oggBuf.length,
      duration: Number(actualDuration.toFixed(3)),
      seconds,
      channels: usedAttempt.ch,
      kbps: usedAttempt.kbps,
      mimetype: AUDIO_MIMETYPE,
      sha256Base64,
      waveform: Array.from(waveform),
      waveformBytes: waveform
    };
  } finally {
    fs.rmSync(wavPath, { force: true });
  }
}
