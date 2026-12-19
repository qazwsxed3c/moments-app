// lib/urlfetch.mjs — загрузка видео по ссылке из интернета.
// 1) Прямая ссылка на видеофайл — скачиваем потоком через node:http/https (без undici/fetch —
//    стабильнее в песочнице Windows, прогресс по content-length).
// 2) YouTube/VK/соцсети и прочие — через yt-dlp (скачивается автоматически при первом использовании).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { whereSync, sanitizeName, ensureDir } from './tools.mjs';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_BYTES = 8 * 1024 * 1024 * 1024; // 8 ГБ
const MAX_REDIRECTS = 5;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv|avi|ts|flv|m2ts)([?#].*)?$/i;
const EXT_BY_TYPE = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
  'video/x-matroska': '.mkv',
  'video/x-msvideo': '.avi',
  'video/mp2t': '.ts',
  'video/x-flv': '.flv',
};
const EXTRACTOR_HOSTS = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|instagram\.com|vk\.com|vkvideo\.ru|rutube\.ru|dzen\.ru|twitch\.tv|ok\.ru|9gag\.com|reddit\.com)$/i;

function appRoot() {
  return path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
}

/** Один HTTP(S)-запрос; возвращает { res } или следует за редиректом. */
function rawGet(rawUrl, redirectsLeft, timeoutMs = 60000) {
  const url = typeof rawUrl === 'string' ? new URL(rawUrl) : rawUrl;
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: '*/*' } }, (res) => {
      const code = res.statusCode || 0;
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(code) && location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('Слишком много редиректов по ссылке'));
          return;
        }
        let next;
        try { next = new URL(location, url); } catch (e) { reject(new Error('Некорректный редирект')); return; }
        if (!/^https?:$/.test(next.protocol)) { reject(new Error('Редирект на неподдерживаемый протокол')); return; }
        resolve(rawGet(next, redirectsLeft - 1, timeoutMs));
        return;
      }
      resolve({ res });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Сервер не отвечает')));
    req.on('error', reject);
  });
}

/**
 * Скачивает URL в файл, если это прямой видеофайл.
 * Возвращает { isVideo: true, srcName, displayName } или { isVideo: false }.
 */
function downloadDirect(jobDir, url, onProgress) {
  return new Promise((resolve, reject) => {
    rawGet(url, MAX_REDIRECTS).then(async ({ res }) => {
      const code = res.statusCode || 0;
      if (code !== 200 && code !== 206) {
        res.resume();
        return resolve({ isVideo: false, httpStatus: code });
      }
      const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      let pathname = '';
      try { pathname = new URL(url).pathname; } catch {}
      const pathExt = path.extname(pathname).toLowerCase();
      const ext = EXT_BY_TYPE[contentType] || (VIDEO_EXT_RE.test(pathname) ? pathExt : '');
      if (!ext) {
        res.resume();
        return resolve({ isVideo: false, httpStatus: code });
      }

      const srcName = 'source' + ext;
      const dest = path.join(jobDir, srcName);
      const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
      let received = 0;
      let ws;
      try {
        ws = fs.createWriteStream(dest);
      } catch (e) {
        res.resume();
        return reject(new Error(`Не удалось создать файл: ${e.message}`));
      }

      onProgress({ percent: 0, message: 'Скачиваем видео…' });
      const fail = (error) => {
        try { res.destroy(); } catch {}
        try { ws.destroy(); } catch {}
        try { fs.rmSync(dest, { force: true }); } catch {}
        reject(error);
      };
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_BYTES) {
          fail(new Error('Файл по ссылке больше 8 ГБ — лимит загрузки'));
          return;
        }
        if (!ws.write(chunk)) {
          res.pause();
          ws.once('drain', () => res.resume());
        }
        if (total) onProgress({ percent: Math.min(99, Math.round((received / total) * 100)), message: 'Скачиваем видео…' });
      });
      res.on('end', () => {
        ws.end(() => {
          onProgress({ percent: 100, message: 'Видео скачано' });
          let displayName = '';
          try { displayName = decodeURIComponent(path.basename(pathname) || 'video' + ext); } catch { displayName = 'video' + ext; }
          resolve({ isVideo: true, srcName, displayName: sanitizeName(displayName) || 'video' + ext });
        });
      });
      res.on('error', (e) => fail(new Error(`Ошибка при скачивании: ${e.message}`)));
      ws.on('error', (e) => fail(new Error(`Ошибка записи: ${e.message}`)));
    }).catch((error) => {
      reject(error);
    });
  });
}

function ytDlpCandidates() {
  const list = [];
  if (process.env.YTDLP_PATH) list.push(process.env.YTDLP_PATH);
  list.push(path.join(appRoot(), 'tools', 'yt-dlp.exe'));
  const w = whereSync('yt-dlp');
  if (w) list.push(w);
  if (process.env.LOCALAPPDATA) list.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'));
  if (process.env.USERPROFILE) list.push(path.join(process.env.USERPROFILE, 'scoop', 'shims', 'yt-dlp.exe'));
  return list;
}

/** Скачивает файл без разбора типа (для yt-dlp.exe). */
function downloadAnyFile(url, dest, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    rawGet(url, MAX_REDIRECTS, timeoutMs).then(({ res }) => {
      const code = res.statusCode || 0;
      if (code !== 200 && code !== 206) {
        res.resume();
        return reject(new Error(`HTTP ${code}`));
      }
      const tmp = dest + '.part';
      const ws = fs.createWriteStream(tmp);
      res.on('data', (chunk) => ws.write(chunk));
      res.on('end', () => ws.end(() => { fs.renameSync(tmp, dest); resolve(dest); }));
      res.on('error', (e) => { try { ws.destroy(); } catch {} reject(e); });
      ws.on('error', (e) => { try { res.destroy(); } catch {} reject(e); });
    }).catch(reject);
  });
}

async function ensureYtDlp() {
  for (const candidate of ytDlpCandidates()) {
    try { if (candidate && fs.existsSync(candidate)) return candidate; } catch {}
  }
  const toolsDir = path.join(appRoot(), 'tools');
  ensureDir(toolsDir);
  const dest = path.join(toolsDir, 'yt-dlp.exe');
  const url = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe';
  try {
    return await downloadAnyFile(url, dest);
  } catch (error) {
    throw new Error(`yt-dlp недоступен, автоматическая установка не удалась (${error.message}). Скачайте yt-dlp.exe вручную в папку tools/ или задайте YTDLP_PATH.`);
  }
}

export { ensureYtDlp };

/** Скачивает через yt-dlp с парсингом прогресса из stdout-файла. */
function runYtDlp(ytDlp, jobDir, url, onProgress) {
  return new Promise((resolve, reject) => {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const outPath = path.join(jobDir, `ytdlp-${tag}.txt`);
    const errPath = path.join(jobDir, `ytdlp-${tag}.err.txt`);
    let outFd = -1;
    let errFd = -1;
    try {
      outFd = fs.openSync(outPath, 'w');
      errFd = fs.openSync(errPath, 'w');
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn(ytDlp, [
      '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b',
      '--merge-output-format', 'mp4',
      '--no-playlist',
      '--no-mtime',
      '--newline',
      '-o', 'source.%(ext)s',
      url,
    ], { cwd: jobDir, stdio: ['ignore', outFd, errFd], windowsHide: true });

    let settled = false;
    let lastPct = -1;
    const timer = setInterval(() => {
      try {
        const text = fs.readFileSync(outPath, 'utf8');
        const matches = [...text.matchAll(/(\d{1,3}(?:\.\d+)?)%/g)];
        if (matches.length) {
          const pct = Math.round(parseFloat(matches[matches.length - 1][1]));
          if (pct !== lastPct) {
            lastPct = pct;
            onProgress({ percent: Math.min(99, pct), message: 'Скачиваем через yt-dlp…' });
          }
        }
      } catch {}
    }, 500);

    const cleanup = () => {
      clearInterval(timer);
      try { fs.closeSync(outFd); } catch {}
      try { fs.closeSync(errFd); } catch {}
      try { fs.unlinkSync(outPath); } catch {}
      try { fs.unlinkSync(errPath); } catch {}
    };
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Не удалось запустить yt-dlp: ${error.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        reject(new Error('yt-dlp не смог скачать видео по этой ссылке'));
        return;
      }
      const file = fs.readdirSync(jobDir).find((f) => f.startsWith('source.'));
      if (!file) {
        reject(new Error('yt-dlp завершился, но видеофайл не найден'));
        return;
      }
      onProgress({ percent: 100, message: 'Видео скачано' });
      resolve({ srcName: file, displayName: 'Видео из интернета' });
    });
  });
}

/**
 * Загружает видео по URL в jobDir.
 * Возвращает { srcName, displayName } (файл уже на месте).
 */
export async function loadVideoFromUrl(jobDir, url, onProgress = () => {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Некорректная ссылка');
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new Error('Поддерживаются только ссылки http(s)');
  }

  const isExtractor = EXTRACTOR_HOSTS.test(parsed.hostname);
  if (!isExtractor) {
    let direct;
    try {
      direct = await downloadDirect(jobDir, url, onProgress);
    } catch (error) {
      if (VIDEO_EXT_RE.test(parsed.pathname)) throw error; // ссылка явно на видеофайл — ошибка честная
      direct = { isVideo: false };
    }
    if (direct && direct.isVideo) return direct;
    if (direct && !direct.isVideo && VIDEO_EXT_RE.test(parsed.pathname)) {
      throw new Error(`Не удалось скачать видео по ссылке (HTTP ${direct.httpStatus || 'ошибка'})`);
    }
  }

  const ytDlp = await ensureYtDlp();
  return runYtDlp(ytDlp, jobDir, url, onProgress);
}
