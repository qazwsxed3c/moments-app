// demo/make-demo.mjs — генерирует demo/demo.mp4 (60с, 1280x720, 24fps, x264+aac, ~1–3 МБ)
// одним вызовом ffmpeg: 8 видео-сегментов (lavfi color + drawtext) и 8 аудио-сегментов
// (anullsrc / sine + volume), чередование тишины и громких моментов.
// Совместимо с ffmpeg 2018 (N-92722): color=c=0xNNNNNN:s=...:d=...:r=...;
// у anullsrc в этой сборке нет опции d, поэтому длительность аудио задаётся входной опцией -t.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findTools, runFileText, ensureDir, supportsFilter, escapeDrawtext } from '../lib/tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = __dirname; // demo/demo.mp4 — рядом со скриптом
const OUT = path.join(DEMO_DIR, 'demo.mp4');
const W = 1280;
const H = 720;

// 6с тишина/тёмный → 10с громко+смена сцен → 5с тихо → 8с средне →
// 4с тишина → 10с громко → 6с тихо → 11с громко. Итого 60с.
const SEG = [
  { d: 6, color: 0x101010, text: 'Тишина', freq: 0, vol: 0, flash: false },
  { d: 10, color: 0xD04040, text: 'Громкий момент', freq: 440, vol: 0.85, flash: true },
  { d: 5, color: 0x404040, text: 'Тихо', freq: 300, vol: 0.10, flash: false },
  { d: 8, color: 0x2040A0, text: 'Средний уровень', freq: 500, vol: 0.40, flash: false },
  { d: 4, color: 0x101010, text: 'Пауза', freq: 0, vol: 0, flash: false },
  { d: 10, color: 0x40A040, text: 'Снова громко', freq: 600, vol: 0.85, flash: false },
  { d: 6, color: 0x303030, text: 'Тихо', freq: 350, vol: 0.10, flash: false },
  { d: 11, color: 0xA04040, text: 'Финал', freq: 700, vol: 0.85, flash: false },
];

const tools = findTools();
if (!tools.ffmpeg) {
  console.error('ffmpeg не найден — задайте FFMPEG_PATH.');
  process.exit(1);
}
const hasDrawtext = await supportsFilter(tools.ffmpeg, 'drawtext');
const fontFile = fs.existsSync('C:/Windows/Fonts/arialbd.ttf') ? 'C:/Windows/Fonts/arialbd.ttf' : null;

const args = ['-y'];

// 8 видео-входов: [0:v]..[7:v]
for (const seg of SEG) {
  let vf = `color=c=0x${seg.color.toString(16).padStart(6, '0')}:s=${W}x${H}:d=${seg.d}:r=24,format=yuv420p`;
  if (hasDrawtext) {
    const fontPart = fontFile ? "fontfile='C\\:/Windows/Fonts/arialbd.ttf':" : '';
    // Мигающая подпись внутри громкого сегмента.
    const text = seg.flash
      ? `${escapeDrawtext(seg.text)} %{eif\\:trunc(t/2)+1\\:d}`
      : escapeDrawtext(seg.text);
    vf += `,drawtext=${fontPart}text='${text}':fontcolor=white:fontsize=64:x=(w-text_w)/2:y=(h-text_h)/2`;
  }
  if (seg.flash) {
    // Полнокадровая вспышка каждую секунду — гарантированные «смены сцен» внутри сегмента.
    vf += `,drawbox=x=0:y=0:w=iw:h=ih:color=white@0.5:t=fill:enable='lt(mod(t\\,1)\\,0.25)'`;
  } else {
    // Сдвиг оттенка: движение в кадре (разумный размер файла) без резких смен.
    vf += `,hue=h=120*t`;
  }
  args.push('-f', 'lavfi', '-i', vf);
}

// 8 аудио-входов: [8:a]..[15:a]
// В этой сборке ffmpeg у anullsrc/sine нет опции d — длительность задаём входной опцией -t.
for (const seg of SEG) {
  if (seg.vol === 0) {
    args.push('-f', 'lavfi', '-t', String(seg.d), '-i', 'anullsrc=r=44100:cl=mono');
  } else {
    args.push('-f', 'lavfi', '-t', String(seg.d), '-i', `sine=frequency=${seg.freq}`);
  }
}

const fc = [];
fc.push(`[0:v][1:v][2:v][3:v][4:v][5:v][6:v][7:v]concat=n=8:v=1:a=0[v]`);
const audioInputs = [];
for (let i = 0; i < SEG.length; i++) {
  fc.push(`[${8 + i}:a]volume=${SEG[i].vol}[a${i}]`);
  audioInputs.push(`[a${i}]`);
}
fc.push(`${audioInputs.join('')}concat=n=8:v=0:a=1[a]`);
args.push(
  '-filter_complex', fc.join(';'),
  '-map', '[v]', '-map', '[a]',
  '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '128k',
  '-shortest', 'demo.mp4',
);

ensureDir(DEMO_DIR);
console.log('Генерация demo.mp4 (60с)…');
const r = await runFileText(tools.ffmpeg, args, { cwd: DEMO_DIR, timeoutMs: 15 * 60 * 1000 });
if (r.code !== 0 || !fs.existsSync(OUT)) {
  console.error('Не удалось создать демо-видео.');
  console.error(r.stderr.slice(-1200));
  process.exit(1);
}

// Проверка длительности через ffprobe.
let duration = null;
if (tools.ffprobe) {
  try {
    const pr = await runFileText(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', 'demo.mp4'], { cwd: DEMO_DIR, timeoutMs: 120000 });
    const data = JSON.parse(pr.stdout);
    duration = parseFloat(data.format && data.format.duration) || null;
  } catch {
    /* ниже предупреждение */
  }
}
const sizeMb = fs.statSync(OUT).size / 1024 / 1024;
if (duration === null) {
  console.log(`Демо-видео создано: ${OUT} (${sizeMb.toFixed(1)} МБ). Проверить длительность не удалось (нет ffprobe).`);
} else if (duration < 59.5) {
  console.error(`Ошибка: длительность демо ${duration.toFixed(1)}с < 60с.`);
  process.exit(1);
} else {
  console.log(`Демо-видео создано: ${OUT} (${sizeMb.toFixed(1)} МБ, ${duration.toFixed(1)}с).`);
}
