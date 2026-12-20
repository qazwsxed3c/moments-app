// lib/export.mjs — нарезка клипов через ffmpeg (encode, original/vertical/square).
// Все аргументы ffmpeg — относительные имена при cwd=jobDir (без кириллицы/пробелов в argv).
import fs from 'node:fs';
import path from 'node:path';
import { findTools, runFile, ensureDir, slugify, supportsFilter } from './tools.mjs';
import { probeVideo } from './analysis.mjs';
import { MEDIA_INPUT, MAX_EXPORT_BYTES } from './policy.mjs';
import { makeCaptions } from './subtitles.mjs';

const CLIP_MAX_BYTES = 512 * 1024 * 1024;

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
function drawtextPart(titleFile) {
  const fontPath = FONT_PATHS.find((file) => fs.existsSync(file));
  const font = fontPath ? `fontfile='${fontPath.replace(':', '\\:')}':` : '';
  return `drawtext=${font}textfile='${titleFile}':expansion=none:fontcolor=white:fontsize=64:borderw=3:bordercolor=black@0.6:x=(w-text_w)/2:y=h-text_h-60`;
}

/** Видеофильтр для формата. */
function buildVF(format, title, useDrawtext, camera) {
  if (format === 'camera') {
    const num = (v, fallback, min, max) => v == null || v === '' || !Number.isFinite(Number(v)) ? fallback : Math.max(min, Math.min(max, Number(v)));
    const x = num(camera?.x, 1, 0, 99), y = num(camera?.y, 39, 0, 99);
    const w = Math.min(100 - x, num(camera?.w, 22, 1, 100)), h = Math.min(100 - y, num(camera?.h, 22, 1, 100));
    let vf = `split=2[cam][game];[cam]crop=iw*${w/100}:ih*${h/100}:iw*${x/100}:ih*${y/100},scale=1080:864:force_original_aspect_ratio=increase,crop=1080:864,setsar=1[top];[game]scale=1080:1056:force_original_aspect_ratio=increase,crop=1080:1056,setsar=1[bottom];[top][bottom]vstack=inputs=2,format=yuv420p`;
    if (title && useDrawtext) vf += ',' + drawtextPart(title);
    return vf;
  }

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
 * options: { format: 'original'|'vertical'|'square',
 *            quality: 'fast'|'balanced'|'best', title? }.
 * clips: [{ start, end, title }]. onProgress({ done, total, message }).
 */
export async function exportClips(jobDir, source, meta, clips, options = {}, onProgress = () => {}) {
  const tools = findTools();
  if (!tools.ffmpeg) {
    throw new Error('ffmpeg не найден: экспорт невозможен — установите ffmpeg или задайте FFMPEG_PATH');
  }
  const format = ['original', 'vertical', 'square', 'camera'].includes(options.format) ? options.format : 'original';
  const quality = ['fast', 'balanced', 'best'].includes(options.quality) ? options.quality : 'balanced';
  const outputDir = options.outputDir || 'exports';
  const exportsDir = path.join(jobDir, outputDir);
  ensureDir(exportsDir);
  const srcAbs = path.resolve(source);
  const srcName = path.basename(srcAbs);
  const hasAudio = !!meta.hasAudio;

  const files = [];
  let totalBytes = 0;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const start = Math.max(0, c.start);
    const end = Math.min(meta.duration || 0, c.end);
    const dur = Math.max(0.1, end - start);
    const title = String(c.title || options.title || '').trim();
    const name = clipName(i + 1, start, title);
    const dest = path.join(exportsDir, name);
    const relDest = path.join(outputDir, name);

    onProgress({ done: i, total: clips.length, message: `Экспорт клипа ${i + 1} из ${clips.length}…` });

    const args = ['-y', '-ss', String(start), '-t', String(dur), ...MEDIA_INPUT, '-i', srcName, '-map', '0:V:0'];
    if (hasAudio) args.push('-map', '0:a?');
    args.push('-c:v', 'libx264', '-preset', PRESETS[quality], '-crf', String(CRFS[quality]));
    if (hasAudio) args.push('-c:a', 'aac', '-b:a', '128k');
    args.push('-movflags', '+faststart', '-pix_fmt', 'yuv420p');
    // Keep user text outside the filter expression and out of paths interpreted by FFmpeg.
    const useDt = title && await supportsFilter(tools.ffmpeg, 'drawtext');
    const titleFile = useDt ? path.join(outputDir, 'title-' + i + '.txt') : '';
    if (titleFile) fs.writeFileSync(path.join(jobDir, titleFile), title);
    let vf = buildVF(format, titleFile.split(path.sep).join('/'), useDt, options.camera);
    if (format === 'camera' && hasAudio) {
      const ass = await makeCaptions(jobDir, srcName, start, dur, i + 1, tools.ffmpeg);
      vf += `,ass=${ass}`;
    }

    if (vf) args.push('-vf', vf);
    const remaining = Math.min(CLIP_MAX_BYTES, MAX_EXPORT_BYTES - 64 * 1024 - totalBytes);
    if (remaining <= 0) throw new Error('Экспорт превышает 1 ГиБ. Выберите меньше клипов.');
    args.push('-fs', String(remaining), relDest);
    let r;
    try {
      r = await runFile(tools.ffmpeg, args, { cwd: jobDir, timeoutMs: 30 * 60 * 1000 });
    } finally {
      if (titleFile) fs.rmSync(path.join(jobDir, titleFile), { force: true });
    }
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

    const probed = await probeVideo(dest);
    const size = fs.statSync(dest).size;
    if (size >= remaining || probed.duration < dur - Math.max(.25, 2 / (meta.fps || 24))) {
      throw new Error('Клип превысил лимит или не был записан целиком. Укоротите фрагмент или снизьте качество.');
    }
    totalBytes += size;
    files.push({ name, path: dest, size, duration: probed.duration || dur });
    onProgress({ done: i + 1, total: clips.length, message: `Клип ${i + 1} готов` });
  }
  return { files };
}
