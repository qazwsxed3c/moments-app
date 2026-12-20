// lib/analysis.mjs — probeVideo (ffprobe) и analyzeVideo (звук → сцены → фрагменты).
// Все вызовы ffmpeg/ffprobe — через runFile с файловым выводом и cwd=jobDir,
// в аргументы передаются только относительные имена (без кириллицы/пробелов).
import fs from 'node:fs';
import path from 'node:path';
import { findTools, runFile } from './tools.mjs';
import { MEDIA_INPUT } from './policy.mjs';
import { buildScoreBins, pickHighlights } from './highlight.mjs';

function clamp01(x) {
  return Math.min(1, Math.max(0, x));
}

function parseRate(s) {
  if (!s) return 0;
  const m = String(s).split('/');
  const num = parseFloat(m[0]) || 0;
  const den = parseFloat(m[1]) || 0;
  if (!den) return num;
  return num / den;
}

/**
 * probeVideo(file) — метаданные через ffprobe (JSON в файл).
 * Возвращает { duration, width, height, fps, hasAudio, videoCodec, audioCodec, sizeBytes }.
 */
export async function probeVideo(file) {
  const tools = findTools();
  if (!tools.ffprobe) {
    throw new Error('ffmpeg не найден: ffprobe недоступен — установите ffmpeg или задайте FFPROBE_PATH');
  }
  const abs = path.resolve(file);
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  const r = await runFile(
    tools.ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...MEDIA_INPUT, base],
    { cwd: dir, timeoutMs: 120000 },
  );
  let stdout = '';
  let stderr = '';
  try { stdout = fs.readFileSync(r.stdoutPath, 'utf8'); } catch {}
  try { stderr = fs.readFileSync(r.stderrPath, 'utf8'); } catch {}
  try { fs.unlinkSync(r.stdoutPath); } catch {}
  try { fs.unlinkSync(r.stderrPath); } catch {}
  if (r.code !== 0 || !stdout.trim()) {
    const first = stderr.split(/\r?\n/).find((l) => l.trim()) || '';
    throw new Error(`ffprobe не смог прочитать файл: ${first.slice(0, 300)}`);
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error('ffprobe вернул некорректный JSON');
  }
  const video = (data.streams || []).find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = (data.streams || []).find((s) => s.codec_type === 'audio');
  const formatDur = parseFloat(data.format && data.format.duration) || 0;
  const streamDur = parseFloat(video && video.duration) || 0;
  const fps = parseRate(video && video.avg_frame_rate) || parseRate(video && video.r_frame_rate) || 0;
  const sizeBytes = (data.format && data.format.size && parseInt(data.format.size, 10)) || fs.statSync(abs).size || 0;
  return {
    duration: +(formatDur || streamDur).toFixed(3),
    width: video ? video.width : 0,
    height: video ? video.height : 0,
    fps: +fps.toFixed(3),
    hasAudio: !!audio,
    videoCodec: (video && video.codec_name) || '',
    audioCodec: (audio && audio.codec_name) || '',
    sizeBytes,
  };
}

/** Разбор заголовка WAV: смещение data-чанка и sampleRate. */
function parseWavHeader(fd) {
  const head = Buffer.alloc(12);
  if (fs.readSync(fd, head, 0, 12, 0) < 12) throw new Error('слишком короткий файл');
  if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('нет сигнатуры RIFF/WAVE');
  }
  let pos = 12;
  let dataOffset = -1;
  let sampleRate = 0;
  while (true) {
    const hdr = Buffer.alloc(8);
    const got = fs.readSync(fd, hdr, 0, 8, pos);
    if (got < 8) break;
    const id = hdr.toString('ascii', 0, 4);
    const size = hdr.readUInt32LE(4);
    if (id === 'fmt ') {
      const fb = Buffer.alloc(Math.min(size, 64));
      fs.readSync(fd, fb, 0, fb.length, pos + 8);
      sampleRate = fb.readUInt32LE(4);
      pos += 8 + size + (size & 1);
    } else if (id === 'data') {
      dataOffset = pos + 8;
      break;
    } else {
      pos += 8 + size + (size & 1);
    }
    if (pos > 1 << 20) break; // защита от мусора в заголовке
  }
  return { dataOffset, sampleRate };
}

/**
 * Читает s16le WAV чанками (8000 байт), аккумулирует RMS по окнам 0.25с.
 * Не держит в памяти гигантские массивы: потоковая обработка + перенос
 * остатка на границе чанка.
 */
function wavToAudioBins(wavPath, duration, onProgress) {
  const fd = fs.openSync(wavPath, 'r');
  let dataOffset = -1;
  let sampleRate = 16000;
  try {
    const h = parseWavHeader(fd);
    dataOffset = h.dataOffset;
    if (h.sampleRate) sampleRate = h.sampleRate;
  } catch (e) {
    try { fs.closeSync(fd); } catch {}
    throw new Error(`Некорректный WAV: ${e.message}`);
  }
  if (dataOffset < 0) {
    try { fs.closeSync(fd); } catch {}
    throw new Error('WAV без data-чанка');
  }
  const winSamples = Math.max(1, Math.round(sampleRate * 0.25)); // 0.25 с
  const totalBytes = fs.fstatSync(fd).size - dataOffset;
  let carry = Buffer.alloc(0);
  let sum = 0;
  let n = 0;
  const rms = [];
  let processed = 0;
  let lastPct = -1;

  const feed = (chunk) => {
    const all = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const usable = all.length - (all.length % 2);
    for (let i = 0; i < usable; i += 2) {
      const v = all.readInt16LE(i) / 32768;
      sum += v * v;
      n++;
      if (n === winSamples) {
        rms.push(Math.sqrt(sum / n));
        sum = 0;
        n = 0;
      }
    }
    carry = all.subarray(usable);
  };

  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(wavPath, {
      fd,
      start: dataOffset,
      autoClose: false,
      highWaterMark: 8000,
    });
    stream.on('data', (chunk) => {
      processed += chunk.length;
      const pct = totalBytes > 0 ? Math.min(100, Math.round((processed / totalBytes) * 100)) : 100;
      if (pct >= lastPct + 5) {
        lastPct = pct;
        onProgress(pct);
      }
      feed(chunk);
    });
    stream.on('end', () => {
      if (n > 0) rms.push(Math.sqrt(sum / Math.max(1, n)));
      try { fs.closeSync(fd); } catch {}
      resolve(buildAudioBins(rms, duration));
    });
    stream.on('error', (e) => {
      try { fs.closeSync(fd); } catch {}
      reject(e);
    });
  });
}

/** RMS → dB → norm/speech с перцентильной нормализацией. */
function buildAudioBins(rms, duration) {
  const db = rms.map((r) => (r > 1e-9 ? 20 * Math.log10(r) : -100));
  const expected = Math.max(1, Math.ceil(duration / 0.25));
  while (db.length < expected) db.push(-100);
  const sorted = [...db].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))];
  const floor = pct(0.15); // 15-й перцентиль
  let ceil = Math.max(floor + 12, pct(0.95)); // 95-й перцентиль
  if (ceil - floor < 0.5) ceil = floor + 12;
  const audioBins = [];
  for (let i = 0; i < expected; i++) {
    const d = db[i];
    const norm = clamp01((d - floor) / (ceil - floor));
    const speech = d > floor + 7 ? 1 : 0;
    audioBins.push({ t: +(i * 0.25).toFixed(2), norm: +norm.toFixed(4), speech });
  }
  return audioBins;
}

/** Разбор scenes.txt: пары pts_time:... и lavfi.scene_score=... */
function parseScenes(text) {
  const cuts = [];
  let t = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/pts_time:([0-9.]+)/);
    if (m) t = parseFloat(m[1]);
    const s = line.match(/lavfi\.scene_score=([0-9.]+)/);
    if (s && t !== null) {
      cuts.push({ t: +t.toFixed(3), score: +Math.min(1, Math.max(0, parseFloat(s[1]))).toFixed(3) });
      t = null;
    }
  }
  return cuts;
}

/**
 * Полный анализ видео.
 * source должен лежать внутри jobDir (используются относительные пути + cwd).
 * Шаги: 'audio' (0→45%), 'scenes' (45→75%), 'score' (75→100%).
 * Возвращает { duration, hasAudio, binDuration, bins, cuts, candidates }.
 */
export async function analyzeVideo(jobDir, source, settings = {}, onProgress = () => {}) {
  const tools = findTools();
  if (!tools.ffmpeg) {
    throw new Error('ffmpeg не найден: анализ невозможен — установите ffmpeg или задайте FFMPEG_PATH');
  }
  const { clipLength = 20, clipMin, clipMax, count = 5, focus = 'balanced' } = settings;
  const srcAbs = path.resolve(source);
  const srcName = path.basename(srcAbs);

  const meta = await probeVideo(srcAbs);
  const duration = meta.duration;
  if (!(duration > 0)) throw new Error('Не удалось определить длительность видео');

  // Шаг 1: audio (0→45%).
  onProgress({ percent: 0, step: 'audio', message: 'Анализ звука…' });
  let audioBins;
  if (meta.hasAudio) {
    const wavName = 'audio.wav';
    const wavPath = path.join(jobDir, wavName);
    const r = await runFile(
      tools.ffmpeg,
      ['-y', ...MEDIA_INPUT, '-i', srcName, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', wavName],
      { cwd: jobDir, timeoutMs: 60 * 60 * 1000 },
    );
    if (r.code !== 0) {
      try { fs.unlinkSync(r.stdoutPath); } catch {}
      try { fs.unlinkSync(r.stderrPath); } catch {}
      throw new Error('Не удалось извлечь звук из видео');
    }
    try {
      audioBins = await wavToAudioBins(wavPath, duration, (pct) => {
        onProgress({ percent: Math.round((45 * pct) / 100), step: 'audio', message: 'Анализ звука…' });
      });
    } finally {
      try { fs.unlinkSync(wavPath); } catch {}
      try { fs.unlinkSync(r.stdoutPath); } catch {}
      try { fs.unlinkSync(r.stderrPath); } catch {}
    }
  } else {
    const expected = Math.max(1, Math.ceil(duration / 0.25));
    audioBins = [];
    for (let i = 0; i < expected; i++) {
      audioBins.push({ t: +(i * 0.25).toFixed(2), norm: 0, speech: 0 });
    }
    onProgress({ percent: 45, step: 'audio', message: 'Без звуковой дорожки' });
  }

  // Шаг 2: scenes (45→75%).
  onProgress({ percent: 45, step: 'scenes', message: 'Поиск смен сцен…' });
  const scenesName = 'scenes.txt';
  const scenesPath = path.join(jobDir, scenesName);
  let cuts = [];
  const rc = await runFile(
    tools.ffmpeg,
    ['-y', ...MEDIA_INPUT, '-i', srcName, '-an', '-vf', "select='gt(scene,0.22)',metadata=print:file=" + scenesName, '-vsync', 'vfr', '-f', 'null', 'NUL'],
    { cwd: jobDir, timeoutMs: 60 * 60 * 1000 },
  );
  try { fs.unlinkSync(rc.stdoutPath); } catch {}
  try { fs.unlinkSync(rc.stderrPath); } catch {}
  if (rc.code !== 0) throw new Error('Не удалось проанализировать видеодорожку');
  if (fs.existsSync(scenesPath)) {
    try {
      cuts = parseScenes(fs.readFileSync(scenesPath, 'utf8'));
    } catch {
      cuts = [];
    }
  }

  // Шаг 3: score (75→100%).
  onProgress({ percent: 75, step: 'score', message: 'Подбор фрагментов…' });
  const binsRes = buildScoreBins({ duration, binDuration: 0.5, audioBins, sceneCuts: cuts, focus });
  const picked = pickHighlights({
    duration,
    binDuration: 0.5,
    bins: binsRes.bins,
    cuts,
    hasAudio: meta.hasAudio,
    clipLength,
    count,
    clipMin, clipMax, focus,
  });
  onProgress({ percent: 100, step: 'score', message: 'Готово' });

  return {
    duration: +duration.toFixed(3),
    hasAudio: meta.hasAudio,
    binDuration: 0.5,
    bins: binsRes.bins,
    cuts,
    candidates: picked.candidates,
  };
}
