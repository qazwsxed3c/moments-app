// lib/tools.mjs — общие утилиты: поиск ffmpeg/ffprobe, запуск процессов через файлы.
// Важно (песочница Windows): никаких piped stdio — stdout/stderr направляются в файлы
// через дескрипторы (fs.openSync). Весь обмен с ffmpeg/ffprobe идёт через файлы.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const KNOWN_FFMPEG = [
  'C:\\Program Files\\Ocypus Display\\resources\\app.asar.unpacked\\node_modules\\@ffmpeg-installer\\win32-x64\\ffmpeg.exe',
];
const KNOWN_FFPROBE = [
  'C:\\Program Files\\Ocypus Display\\resources\\app.asar.unpacked\\node_modules\\@ffprobe-installer\\win32-x64\\ffprobe.exe',
];

let cachedTools = null;
const filterCache = new Map();

function exists(p) {
  return typeof p === 'string' && p.length > 0 && fs.existsSync(p);
}

// Поиск исполняемого файла в PATH: Windows — «where», Linux/macOS — «command -v».
export function whereSync(name) {
  const outPath = path.join(os.tmpdir(), `moments-where-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  let fd = -1;
  try {
    fd = fs.openSync(outPath, 'w');
  } catch {
    return null;
  }
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'where' : 'sh';
  const args = isWin ? [name] : ['-c', `command -v ${name} 2>/dev/null || true`];
  let first = null;
  try {
    const r = spawnSync(cmd, args, { stdio: ['ignore', fd, fd], windowsHide: true });
    if (!r.error && r.status === 0) {
      const text = fs.readFileSync(outPath, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const l = line.trim();
        if (l) { first = l; break; }
      }
    }
  } catch {
    /* ignore */
  }
  try { fs.closeSync(fd); } catch {}
  try { fs.unlinkSync(outPath); } catch {}
  return first;
}

/**
 * Ищет ffmpeg и ffprobe. Порядок:
 * 1) process.env.FFMPEG_PATH / FFPROBE_PATH;
 * 2) известные пути установки (Ocypus Display);
 * 3) `where ffmpeg` / `where ffprobe` (spawnSync, вывод в файл);
 * 4) C:\ffmpeg\bin\, %LOCALAPPDATA%\Microsoft\WinGet\Links\, Program Files\ffmpeg\bin.
 * Возвращает { ffmpeg, ffprobe } (путь или null).
 */
export function findTools() {
  if (cachedTools) return cachedTools;

  const ffCandidates = [];
  if (process.env.FFMPEG_PATH) ffCandidates.push(process.env.FFMPEG_PATH);
  ffCandidates.push(...KNOWN_FFMPEG);
  const wf = whereSync('ffmpeg');
  if (wf) ffCandidates.push(wf);
  ffCandidates.push(
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    '/opt/homebrew/bin/ffmpeg',
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'ffmpeg', 'bin', 'ffmpeg.exe'),
  );
  let ffmpeg = null;
  for (const c of ffCandidates) {
    if (exists(c)) { ffmpeg = c; break; }
  }

  const fpCandidates = [];
  if (process.env.FFPROBE_PATH) fpCandidates.push(process.env.FFPROBE_PATH);
  fpCandidates.push(...KNOWN_FFPROBE);
  const wp = whereSync('ffprobe');
  if (wp) fpCandidates.push(wp);
  fpCandidates.push(
    '/usr/local/bin/ffprobe',
    '/usr/bin/ffprobe',
    '/opt/homebrew/bin/ffprobe',
    'C:\\ffmpeg\\bin\\ffprobe.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffprobe.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffprobe.exe'),
  );
  let ffprobe = null;
  for (const c of fpCandidates) {
    if (exists(c)) { ffprobe = c; break; }
  }

  cachedTools = { ffmpeg, ffprobe };
  return cachedTools;
}

/**
 * Запускает процесс со stdio на файлы: ['ignore', outFd, errFd].
 * opts: { cwd, timeoutMs, tmpDir }.
 * Возвращает Promise<{ code, stdoutPath, stderrPath, timedOut }>.
 * code === null означает: процесс убит по таймауту или завершился аварийно.
 */
export function runFile(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const tmpDir = opts.tmpDir || os.tmpdir();
    const stdoutPath = path.join(tmpDir, `moments-ff-${tag}-out.txt`);
    const stderrPath = path.join(tmpDir, `moments-ff-${tag}-err.txt`);
    let outFd = -1;
    let errFd = -1;
    let child = null;
    let timer = null;
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      if (outFd >= 0) { try { fs.closeSync(outFd); } catch {} }
      if (errFd >= 0) { try { fs.closeSync(errFd); } catch {} }
      if (timer) clearTimeout(timer);
    };
    const finish = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, timedOut, stdoutPath, stderrPath });
    };

    try {
      outFd = fs.openSync(stdoutPath, 'w');
      errFd = fs.openSync(stderrPath, 'w');
    } catch (e) {
      cleanup();
      reject(e);
      return;
    }

    try {
      const { MOMENTS_ACCESS_TOKEN: _secret, ...workerEnv } = process.env;
      child = spawn(cmd, args, {
        stdio: ['ignore', outFd, errFd],
        cwd: opts.cwd, env: workerEnv,
        windowsHide: true,
      });
    } catch (e) {
      cleanup();
      reject(e);
      return;
    }

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    });
    child.on('close', (code) => finish(code));

    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch {}
      }, opts.timeoutMs);
    }
  });
}

/**
 * runFile + чтение stdout/stderr текстом и удаление временных файлов.
 * Возвращает { code, timedOut, stdout, stderr }.
 */
export async function runFileText(cmd, args, opts = {}) {
  const r = await runFile(cmd, args, opts);
  let stdout = '';
  let stderr = '';
  try { stdout = fs.readFileSync(r.stdoutPath, 'utf8'); } catch {}
  try { stderr = fs.readFileSync(r.stderrPath, 'utf8'); } catch {}
  try { fs.unlinkSync(r.stdoutPath); } catch {}
  try { fs.unlinkSync(r.stderrPath); } catch {}
  return { code: r.code, timedOut: r.timedOut, stdout, stderr };
}

/** Создаёт каталог рекурсивно. */
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** Убирает недопустимые символы из имени файла. */
export function sanitizeName(s) {
  return (
    String(s || '')
      .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200)
  ) || 'video';
}

/** Секунды → «мм:сс». */
export function formatTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

const TRANS = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Транслит + ASCII + дефисы — безопасное имя файла. */
export function slugify(s) {
  let out = String(s || '')
    .toLowerCase()
    .split('')
    .map((ch) => TRANS[ch] ?? ch)
    .join('');
  out = out.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return out.slice(0, 80) || 'clip';
}

/**
 * Проверяет наличие ffmpeg-фильтра по `ffmpeg -filters` (результат кэшируется).
 * Используется для drawtext.
 */
export async function supportsFilter(ffmpegPath, name) {
  if (filterCache.has(name)) return filterCache.get(name);
  let ok = false;
  try {
    const r = await runFileText(ffmpegPath, ['-hide_banner', '-filters']);
    ok = r.stdout.includes(name);
  } catch {
    /* ignore */
  }
  filterCache.set(name, ok);
  return ok;
}

/** Экранирование текста для ffmpeg-фильтра drawtext. */
export function escapeDrawtext(text) {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
}
