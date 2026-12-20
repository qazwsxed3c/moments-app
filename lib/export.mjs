// lib/export.mjs — нарезка клипов через ffmpeg (encode/copy, original/vertical/square).
// Все аргументы ffmpeg — относительные имена при cwd=jobDir (без кириллицы/пробелов в argv).
import fs from 'node:fs';
import path from 'node:path';
import { findTools, runFile, ensureDir, slugify, supportsFilter, escapeDrawtext } from './tools.mjs';
import { probeVideo } from './analysis.mjs';

const PRESETS = { fast: 'veryfast', balanced: 'medium', best: 'slow' };
const CRFS = { fast: 24, balanced: 20, best: 18 };
const FONT_PATHS = [
  'C:/Windows/Fonts/arialbd.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
];

/** clip-01-00m12s-название.mp4 (slugify названия; если пусто — только индекс). */
function clipName(index, startSec, title) {
  const nn = String(index).padStart(2, '0');
  if (!title) return `clip-${nn}.mp4`;
  let m = Math.floor(startSec / 60);
  let s = Math.round(startSec % 60);
  if (s === 60) { s = 0; m++; }
  const tm = `${String(m).padStart(2, '0')}m${String(s).padStart(2, '0')}s`;
  return `clip-${nn}-${tm}-${slugify(title)}.mp4`;
}

/** drawtext-часть фильтра с экранированием и шрифтом (если есть). */
function drawtextPart(title) {
  const esc = escapeDrawtext(title);
  const fontPath = FONT_PATHS.find((file) => fs.existsSync(file));
  const font = fontPath ? `fontfile='${fontPath.replace(':', '\\:')}':` : '';
  return `drawtext=${font}text='${esc}':fontcolor=white:fontsize=64:borderw=3:bordercolor=black@0.6:x=(w-text_w)/2:y=h-text_h-60`;
}

/** Видеофильтр для формата. */
function buildVf(format, title, useDrawtext) {
  if (format === 'original') {
    return title && useDrawtext ? drawtextPart(title) : null;
  }
  const dim = format === 'vertical' ? '1080:1920' : '1080:1080';
  let vf = `split[bg][fg];[bg]scale=${dim}:force_original_aspect_ratio=increase,crop=${dim},boxblur=20:5[bgb];` +
    `[fg]scale=${dim}:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2[fgv];` +
    `[bgb][fgv]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p`;
  if (title && useDrawtext) vf += ',' + drawtextPart(title);
  return vf;
}

/**
 * exportClips(jobDir, source, meta, clips, options, onProgress) → { files }.
 * options: { format: 'original'|'vertical'|'square', mode: 'encode'|'copy',
 *            quality: 'fast'|'balanced'|'best', title? }.
 * clips: [{ start, end, title }]. onProgress({ done, total, message }).
 */
export async function exportClips(jobDir, source, meta, clips, options = {}, onProgress = () => {}) {
  const tools = findTools();
  if (!tools.ffmpeg) {
    throw new Error('ffmpeg не найден: экспорт невозможен — установите ffmpeg или задайте FFMPEG_PATH');
  }
  const format = ['original', 'vertical', 'square'].includes(options.format) ? options.format : 'original';
  const quality = ['fast', 'balanced', 'best'].includes(options.quality) ? options.quality : 'balanced';
  const requestedMode = ['encode', 'copy'].includes(options.mode) ? options.mode : 'encode';
  // Вертикаль/квадрат требуют перекодирования (видеофильтр).
  const mode = format === 'original' ? requestedMode : 'encode';

  const exportsDir = path.join(jobDir, 'exports');
  ensureDir(exportsDir);
  const srcAbs = path.resolve(source);
  const srcName = path.basename(srcAbs);
  const hasAudio = !!meta.hasAudio;

  const files = [];
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const start = Math.max(0, c.start);
    const end = Math.min(meta.duration || 0, c.end);
    const dur = Math.max(0.1, end - start);
    const title = String(c.title || options.title || '').trim();
    const name = clipName(i + 1, start, title);
    const dest = path.join(exportsDir, name);
    const relDest = path.join('exports', name);

    onProgress({ done: i, total: clips.length, message: `Экспорт клипа ${i + 1} из ${clips.length}…` });

    let args;
    if (mode === 'copy') {
      args = ['-y', '-ss', String(start), '-i', srcName, '-t', String(dur), '-c', 'copy',
        '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', relDest];
    } else {
      args = ['-y', '-ss', String(start), '-t', String(dur), '-i', srcName, '-map', '0:v:0'];
      if (hasAudio) args.push('-map', '0:a?');
      args.push('-c:v', 'libx264', '-preset', PRESETS[quality], '-crf', String(CRFS[quality]));
      if (hasAudio) args.push('-c:a', 'aac', '-b:a', '128k');
      args.push('-movflags', '+faststart', '-pix_fmt', 'yuv420p');
      if (format !== 'original' || title) {
        const useDt = await supportsFilter(tools.ffmpeg, 'drawtext');
        const vf = buildVf(format, title, useDt);
        if (vf) args.push('-vf', vf);
      }
      args.push(relDest);
    }

    const r = await runFile(tools.ffmpeg, args, { cwd: jobDir, timeoutMs: 30 * 60 * 1000 });
    if (r.code !== 0 || !fs.existsSync(dest)) {
      let stderr = '';
      try { stderr = fs.readFileSync(r.stderrPath, 'utf8'); } catch {}
      try { fs.unlinkSync(r.stdoutPath); } catch {}
      try { fs.unlinkSync(r.stderrPath); } catch {}
      const first = stderr.split(/\r?\n/).filter((l) => l.trim()).slice(-2).join(' ');
      throw new Error(`Экспорт клипа ${i + 1} не удался: ${first.slice(0, 300)}`);
    }
    try { fs.unlinkSync(r.stdoutPath); } catch {}
    try { fs.unlinkSync(r.stderrPath); } catch {}

    let probed = null;
    try {
      probed = await probeVideo(dest);
    } catch {
      /* длительность возьмём из запроса */
    }
    const size = fs.statSync(dest).size;
    files.push({ name, path: dest, size, duration: probed && probed.duration > 0 ? probed.duration : dur });
    onProgress({ done: i + 1, total: clips.length, message: `Клип ${i + 1} готов` });
  }
  return { files };
}
