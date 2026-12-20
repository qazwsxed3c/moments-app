// test/pipeline.test.mjs — интеграционный тест (нужен ffmpeg/ffprobe).
// Создаёт 12с тестовый ролик, прогоняет probeVideo → analyzeVideo → exportClips → zipFiles,
// проверяет ZIP собственным мини-ридером. Запуск: node test/pipeline.test.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { findTools, runFile } from '../lib/tools.mjs';
import { probeVideo, analyzeVideo } from '../lib/analysis.mjs';
import { exportClips } from '../lib/export.mjs';
import { zipFiles } from '../lib/zip.mjs';

const tools = findTools();
if (!tools.ffmpeg || !tools.ffprobe) {
  console.error('pipeline FAIL: ffmpeg/ffprobe не найдены (задайте FFMPEG_PATH/FFPROBE_PATH)');
  process.exit(1);
}

function readErr(r) {
  try {
    return fs.readFileSync(r.stderrPath, 'utf8').trim().slice(-600);
  } catch {
    return '(нет лога)';
  }
}

/** Независимая реализация CRC32 для проверки zip.mjs. */
function crc32x(buf) {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : c >>> 1;
    t[n] = c >>> 0;
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = (t[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** Мини-ридер ZIP: сигнатуры, EOCD, центральный каталог, данные и CRC первого файла. */
function checkZip(zipPath, files) {
  const buf = fs.readFileSync(zipPath);
  assert.ok(buf.length > 22, 'ZIP не пустой');
  assert.equal(buf.toString('latin1', 0, 4), 'PK\x03\x04', 'сигнатура локального заголовка');
  const eocdPos = buf.length - 22;
  assert.equal(buf.toString('latin1', eocdPos, eocdPos + 4), 'PK\x05\x06', 'EOCD в конце');
  const count = buf.readUInt16LE(eocdPos + 10);
  assert.equal(count, files.length, 'число записей в EOCD');
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  let pos = cdOffset;
  const entries = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.toString('latin1', pos, pos + 4), 'PK\x01\x02', 'запись центрального каталога');
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    entries.push({ method, crc, compSize, uncompSize, localOff, name });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  for (const e of entries) {
    const file = files.find((f) => f.name === e.name);
    assert.ok(file, `в архиве есть запись для ${e.name}`);
    assert.equal(buf.toString('latin1', e.localOff, e.localOff + 4), 'PK\x03\x04', 'локальный заголовок');
    const nameLen = buf.readUInt16LE(e.localOff + 26);
    const extraLen = buf.readUInt16LE(e.localOff + 28);
    const dataStart = e.localOff + 30 + nameLen + extraLen;
    const comp = buf.subarray(dataStart, dataStart + e.compSize);
    const data = e.method === 8 ? zlib.inflateRawSync(comp) : comp;
    assert.equal(data.length, e.uncompSize, `размер данных ${e.name}`);
    assert.equal(crc32x(data), e.crc, `CRC32 файла ${e.name}`);
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    const shaSrc = crypto.createHash('sha256').update(fs.readFileSync(file.path)).digest('hex');
    assert.equal(sha, shaSrc, `содержимое ${e.name} побайтово совпадает с исходным`);
  }
}

let tmp = null;

async function main() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moments-pipe-'));
  const src = path.join(tmp, 'src.mp4');

  // 1. Тестовый ролик 12с: 2с тишина/тёмный, 4с громкий, 3с тихо, 3с средне.
  const segs = [
    { d: 2, color: 0x101010, vol: 0 },
    { d: 4, color: 0xC03030, vol: 0.8 },
    { d: 3, color: 0x505050, vol: 0.08 },
    { d: 3, color: 0x304070, vol: 0.35 },
  ];
  const args = ['-y'];
  for (const s of segs) {
    args.push('-f', 'lavfi', '-i', `color=c=0x${s.color.toString(16).padStart(6, '0')}:s=640x360:d=${s.d}:r=24,format=yuv420p`);
  }
  for (const s of segs) {
    // В этой сборке ffmpeg у anullsrc нет опции d — длительность задаём входной опцией -t.
    args.push('-f', 'lavfi', '-t', String(s.d), '-i',
      s.vol === 0 ? 'anullsrc=r=44100:cl=mono' : `sine=frequency=${300 + s.vol * 300}`);
  }
  const fc = '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v];' +
    '[4:a]volume=0[a4];[5:a]volume=0.8[a5];[6:a]volume=0.08[a6];[7:a]volume=0.35[a7];' +
    '[a4][a5][a6][a7]concat=n=4:v=0:a=1[a]';
  args.push('-filter_complex', fc, '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-crf', '26', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-shortest', 'src.mp4');
  let r = await runFile(tools.ffmpeg, args, { cwd: tmp, timeoutMs: 180000 });
  assert.equal(r.code, 0, 'генерация тестового видео: ' + readErr(r));
  assert.ok(fs.existsSync(src), 'src.mp4 создан');
  console.log('  [1/5] тестовый ролик создан');

  // 2. probeVideo.
  const meta = await probeVideo(src);
  assert.equal(meta.hasAudio, true, 'hasAudio=true');
  assert.ok(meta.duration >= 11.5 && meta.duration <= 13, `длительность ≈ 12с (${meta.duration})`);
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 360);
  assert.ok(meta.fps > 20 && meta.fps < 30, `fps ≈ 24 (${meta.fps})`);
  console.log('  [2/5] probeVideo OK:', JSON.stringify({ duration: meta.duration, hasAudio: meta.hasAudio, fps: meta.fps }));

  // 3. analyzeVideo: кандидаты перекрывают громкий сегмент 2–6с.
  let lastPct = 0;
  const analysis = await analyzeVideo(tmp, src, { clipLength: 6, count: 2, focus: 'balanced' }, (p) => {
    lastPct = p.percent;
  });
  assert.equal(analysis.hasAudio, true);
  assert.ok(analysis.bins.length > 10, 'есть бины');
  assert.ok(analysis.candidates.length >= 1, 'есть кандидаты');
  const top = analysis.candidates[0];
  const ov = Math.max(0, Math.min(top.end, 6) - Math.max(top.start, 2));
  assert.ok(ov >= 2, `лучший кандидат перекрывает громкий сегмент 2–6с (получено [${top.start}, ${top.end}])`);
  assert.equal(lastPct, 100, 'прогресс дошёл до 100%');
  assert.ok(!fs.existsSync(path.join(tmp, 'audio.wav')), 'временный WAV удалён');
  console.log(`  [3/5] analyzeVideo OK: кандидат [${top.start}–${top.end}] scorePct=${top.scorePct} reasons=${top.reasons.join(', ')}`);

  // 4. exportClips: original + vertical (encode, fast); проверка длительности и размеров.
  const files1 = (await exportClips(tmp, src, meta, [{ start: top.start, end: top.end, title: 'Лучший момент' }],
    { format: 'original', mode: 'encode', quality: 'fast' })).files;
  const files2 = (await exportClips(tmp, src, meta, [{ start: top.start, end: top.end, title: 'Вертикаль' }],
    { format: 'vertical', mode: 'encode', quality: 'fast' })).files;
  const all = files1.concat(files2);
  assert.equal(all.length, 2);
  for (const f of all) {
    assert.ok(fs.existsSync(f.path), `файл ${f.name} существует`);
    assert.ok(f.size > 1000, `файл ${f.name} не пустой`);
    const pm = await probeVideo(f.path);
    const want = top.end - top.start;
    assert.ok(Math.abs(pm.duration - want) < 0.6, `длительность ${f.name}: ${pm.duration} ≈ ${want} ±0.6с`);
  }
  const vm = await probeVideo(files2[0].path);
  assert.equal(vm.width, 1080, 'vertical: ширина 1080');
  assert.equal(vm.height, 1920, 'vertical: высота 1920');
  const ar = await runFile(tools.ffprobe, ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=sample_aspect_ratio,display_aspect_ratio', '-of', 'json',
    path.relative(tmp, files2[0].path)], { cwd: tmp, timeoutMs: 30000 });
  assert.equal(ar.code, 0, 'vertical: ffprobe aspect ratio: ' + readErr(ar));
  const [aspect] = JSON.parse(fs.readFileSync(ar.stdoutPath, 'utf8')).streams;
  assert.equal(aspect.sample_aspect_ratio, '1:1', 'vertical: квадратные пиксели');
  assert.equal(aspect.display_aspect_ratio, '9:16', 'vertical: пропорции без округления SAR');
  console.log('  [4/5] exportClips OK:', all.map((f) => `${f.name} (${f.size} б, ${f.duration.toFixed(2)}с)`).join('; '));

  // 5. zipFiles + мини-ридер.
  const zipPath = path.join(tmp, 'best-moments.zip');
  await zipFiles(all, zipPath);
  checkZip(zipPath, all);
  console.log('  [5/5] zipFiles OK: архив читается, CRC и содержимое совпадают');
}

main()
  .then(() => console.log('pipeline OK'))
  .catch((e) => {
    console.error('pipeline FAIL:', e && e.message);
    process.exitCode = 1;
  })
  .finally(() => {
    if (tmp) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  });
