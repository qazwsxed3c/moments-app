import fs from 'node:fs';
import path from 'node:path';
import { runFile } from './tools.mjs';

function stamp(value) {
  const n = Math.max(0, Math.round(Number(value) * 100));
return new Date(n * 10).toISOString().slice(11, 22);
}

function captionAss(words) {
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Arial,100,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,6,2,5,10,10,10,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const events = words.filter(w => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start).map(w => {
    const word = String(w.word || '').trim().toUpperCase().replace(/[{}\\\r\n]/g, '');
    return `Dialogue: 0,${stamp(w.start)},${stamp(w.end)},Caption,,0,0,0,,{\\an5\\pos(540,864)\\fscx115\\fscy115\\t(0,100,\\fscx100\\fscy100)\\fad(40,60)}${word}`;
  }).join('\n');
  return header + events + '\n';
}

export async function makeCaptions(jobDir, srcName, start, dur, index, ffmpeg) {
  const py = process.env.MOMENTS_WHISPER_PYTHON || path.join(process.env.LOCALAPPDATA || '', 'MomentsWhisper', 'Scripts', 'python.exe');
  if (!fs.existsSync(py)) throw new Error('Whisper не установлен');
  const base = `caption-${index}`, wav = `${base}.wav`, json = `${base}.json`, ass = `${base}.ass`;
  const audio = await runFile(ffmpeg, ['-y', '-ss', String(start), '-t', String(dur), '-i', srcName, '-vn', '-ac', '1', '-ar', '16000', wav], { cwd: jobDir, timeoutMs: 600000 });
  if (audio.code !== 0) throw new Error('Audio extraction failed: ' + fs.readFileSync(audio.stderrPath, 'utf8').slice(-1500));
  const result = await runFile(py, ['-m', 'whisper', wav, '--model', 'base', '--output_format', 'json', '--output_dir', '.', '--word_timestamps', 'True', '--fp16', 'False'], { cwd: jobDir, timeoutMs: 1800000 });
  if (result.code !== 0) throw new Error('Whisper failed: ' + fs.readFileSync(result.stderrPath, 'utf8').slice(-1500));
  const data = JSON.parse(fs.readFileSync(path.join(jobDir, json), 'utf8'));
  fs.writeFileSync(path.join(jobDir, ass), captionAss((data.segments || []).flatMap(s => s.words || [])), 'utf8');
  return ass;
}
