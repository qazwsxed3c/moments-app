// server.mjs — HTTP-сервер «Лучшие моменты».
// Статика из public/, рабочие данные в data/jobs/<jobId>/.
// Запуск: node server.mjs [--port 8787] [--host 127.0.0.1] [--lan]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { findTools, ensureDir, runFile, sanitizeName } from './lib/tools.mjs';
import { probeVideo, analyzeVideo } from './lib/analysis.mjs';
import { exportClips } from './lib/export.mjs';
import { zipFiles } from './lib/zip.mjs';
import { loadVideoFromUrl } from './lib/urlfetch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
const DEMO_PATH = path.join(__dirname, 'demo', 'demo.mp4');
const MAX_UPLOAD = 8 * 1024 * 1024 * 1024; // 8 ГБ
const MAX_JSON_BODY = 1024 * 1024; // 1 МБ

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.zip': 'application/zip',
};

// --- аргументы командной строки ---
let port = 8787;
let host = '127.0.0.1';
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = parseInt(argv[i + 1], 10) || port, i++;
    else if (argv[i] === '--host' && argv[i + 1]) host = argv[i + 1], i++;
    else if (argv[i] === '--lan') host = '0.0.0.0';
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const jobs = new Map(); // jobId -> job
const runAsync = (fn) => { fn().catch((e) => console.error('Фоновая задача:', e)); };

const newJobId = () => crypto.randomBytes(5).toString('hex');
const jobDirOf = (job) => path.join(JOBS_DIR, job.jobId);

function json(res, status, obj) {
  if (res.headersSent || res.destroyed) return;
  try {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  } catch {
    /* клиент отвалился */
  }
}

function readJsonBody(req, limit = MAX_JSON_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, 'Слишком большое тело запроса'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, 'Некорректный JSON'));
      }
    });
    req.on('error', (e) => {
      if (!done) { done = true; reject(e); }
    });
  });
}

function getJob(req, res, id) {
  if (!/^[0-9a-f]{10}$/.test(id)) {
    json(res, 404, { error: 'Задание не найдено' });
    return null;
  }
  const job = jobs.get(id);
  if (!job) {
    json(res, 404, { error: 'Задание не найдено' });
    return null;
  }
  return job;
}

// --- обработчики ---

async function handleUpload(req, res) {
  let filename = 'video.mp4';
  try {
    const raw = req.headers['x-filename'] || '';
    filename = raw ? decodeURIComponent(raw) : 'video.mp4';
  } catch {
    filename = 'video.mp4';
  }
  filename = sanitizeName(path.basename(filename || 'video.mp4')) || 'video.mp4';
  let ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, '');
  if (!ext || ext.length > 10) ext = '.mp4';

  const jobId = newJobId();
  const jobDir = path.join(JOBS_DIR, jobId);
  ensureDir(jobDir);
  const srcName = 'source' + ext;
  const srcPath = path.join(jobDir, srcName);
  const job = {
    jobId, filename, meta: null, status: 'idle',
    progress: null, analysis: null, error: null,
    exports: {}, srcName,
  };
  jobs.set(jobId, job);

  const clen = parseInt(req.headers['content-length'] || '0', 10);
  if (clen > MAX_UPLOAD) {
    jobs.delete(jobId);
    fs.rmSync(jobDir, { recursive: true, force: true });
    return json(res, 413, { error: 'Файл слишком большой (максимум 8 ГБ)' });
  }

  let bytes = 0;
  let aborted = false;
  let finished = false;
  const ws = fs.createWriteStream(srcPath);

  const fail = (status, message) => {
    if (finished) return;
    finished = true;
    try { ws.destroy(); } catch {}
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch {}
    jobs.delete(jobId);
    json(res, status, { error: message });
  };

  ws.on('error', (e) => fail(500, 'Ошибка записи файла: ' + e.message));
  req.on('data', (c) => {
    if (aborted || finished) return;
    bytes += c.length;
    if (bytes > MAX_UPLOAD) {
      aborted = true;
      req.destroy();
      fail(413, 'Файл слишком большой (максимум 8 ГБ)');
      return;
    }
    if (!ws.write(c)) req.pause();
  });
  ws.on('drain', () => req.resume());
  req.on('end', () => {
    if (aborted || finished) return;
    ws.end();
  });
  req.on('error', () => {
    if (!finished && !aborted) fail(500, 'Соединение прервано при загрузке');
  });

  ws.on('finish', async () => {
    if (aborted || finished) return;
    try {
      if (bytes === 0) throw new HttpError(400, 'Пустой файл');
      const meta = await probeVideo(srcPath);
      job.meta = meta;
      try {
        fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ jobId, filename, meta }, null, 2));
      } catch {}
      finished = true;
      json(res, 200, { jobId, filename, meta });
    } catch (e) {
      fail(e instanceof HttpError ? e.status : 500, String((e && e.message) || e));
    }
  });
}

async function handleUrl(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return json(res, e.status, { error: e.message });
  }
  const url = String(body.url || '').trim();
  if (!url) return json(res, 400, { error: 'Укажите ссылку на видео' });
  let parsed;
  try { parsed = new URL(url); } catch { return json(res, 400, { error: 'Некорректная ссылка' }); }
  if (!/^https?:$/.test(parsed.protocol)) {
    return json(res, 400, { error: 'Поддерживаются только ссылки http(s)' });
  }

  const jobId = newJobId();
  const jobDir = path.join(JOBS_DIR, jobId);
  ensureDir(jobDir);
  const job = {
    jobId, filename: 'Видео из интернета', meta: null, status: 'downloading',
    progress: { percent: 0, message: 'Начинаем скачивание…' }, analysis: null, error: null,
    exports: {}, srcName: null,
  };
  jobs.set(jobId, job);

  runAsync(async () => {
    try {
      const { srcName, displayName } = await loadVideoFromUrl(jobDir, url, (p) => {
        job.progress = { percent: Number(p.percent) || 0, message: p.message || 'Скачиваем видео…' };
      });
      job.srcName = srcName;
      job.filename = displayName;
      const meta = await probeVideo(path.join(jobDir, srcName));
      job.meta = meta;
      job.status = 'idle';
      job.progress = { percent: 100, message: 'Видео готово' };
      try {
        fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ jobId, filename: job.filename, meta }, null, 2));
      } catch {}
    } catch (e) {
      job.status = 'error';
      job.error = String((e && e.message) || e);
    }
  });
  return json(res, 200, { jobId, status: 'downloading' });
}

async function handleAnalyze(req, res, job) {
  if (job.status === 'analyzing') {
    return json(res, 409, { error: 'Анализ уже выполняется' });
  }
  if (!job.meta) return json(res, 400, { error: 'Видео не загружено' });

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return json(res, e.status, { error: e.message });
  }
  const clipLength = body.clipLength ?? 20;
  const count = body.count ?? 5;
  const focus = body.focus ?? 'balanced';
  if (!Number.isFinite(clipLength) || clipLength < 1 || clipLength > 86400) {
    return json(res, 400, { error: 'clipLength должен быть числом от 1 до 86400 секунд' });
  }
  if (!Number.isInteger(count) || count < 1 || count > 8) {
    return json(res, 400, { error: 'count должен быть целым числом от 1 до 8' });
  }
  if (!['balanced', 'audio', 'scenes'].includes(focus)) {
    return json(res, 400, { error: 'focus должен быть balanced, audio или scenes' });
  }

  const srcPath = path.join(jobDirOf(job), job.srcName);
  job.status = 'analyzing';
  job.error = null;
  job.analysis = null;
  job.progress = { percent: 0, step: 'audio', message: 'Начало анализа…' };

  runAsync(async () => {
    try {
      const analysis = await analyzeVideo(jobDirOf(job), srcPath, { clipLength, count, focus }, (p) => {
        job.progress = { percent: p.percent, step: p.step, message: p.message };
      });
      job.analysis = analysis;
      job.status = 'ready';
      job.progress = { percent: 100, step: 'score', message: 'Готово' };
      try {
        fs.writeFileSync(path.join(jobDirOf(job), 'analysis.json'), JSON.stringify(analysis));
      } catch {}
    } catch (e) {
      job.status = 'error';
      job.error = String((e && e.message) || e);
    }
  });
  return json(res, 200, { status: 'analyzing' });
}

async function handleThumb(req, res, job, query) {
  const duration = job.meta ? job.meta.duration : 0;
  let t = parseFloat(query.get('t') || '0');
  if (!Number.isFinite(t)) t = 0;
  t = Math.min(Math.max(t, 0), Math.max(0, duration));
  let w = parseInt(query.get('w') || '320', 10);
  if (!Number.isFinite(w)) w = 320;
  w = Math.min(Math.max(w, 16), 1920);

  const thumbsDir = path.join(jobDirOf(job), 'thumbs');
  ensureDir(thumbsDir);
  const name = `t_${Math.round(t * 1000)}_${w}.jpg`;
  const thumbPath = path.join(thumbsDir, name);

  if (!fs.existsSync(thumbPath)) {
    const tools = findTools();
    if (tools.ffmpeg && job.meta) {
      try {
        const r = await runFile(
          tools.ffmpeg,
          ['-y', '-ss', String(t), '-i', job.srcName, '-frames:v', '1', '-vf', `scale=${w}:-2`, '-q:v', '4', path.join('thumbs', name)],
          { cwd: jobDirOf(job), timeoutMs: 60000 },
        );
        try { fs.unlinkSync(r.stdoutPath); } catch {}
        try { fs.unlinkSync(r.stderrPath); } catch {}
      } catch {
        /* fallback ниже */
      }
    }
  }

  if (fs.existsSync(thumbPath)) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return fs.createReadStream(thumbPath).pipe(res);
  }
  // SVG-заглушка.
  const h = Math.round((w * 9) / 16);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#3a3f47"/>` +
    `<text x="50%" y="50%" fill="#9aa4b2" font-family="Arial" font-size="${Math.max(14, Math.round(w / 16))}" ` +
    `text-anchor="middle" dominant-baseline="middle">Кадр недоступен</text></svg>`;
  res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
  res.end(svg);
}

async function handleExport(req, res, job) {
  if (!job.meta) return json(res, 400, { error: 'Видео не загружено' });
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return json(res, e.status, { error: e.message });
  }
  const clips = body.clips;
  if (!Array.isArray(clips) || clips.length < 1 || clips.length > 20) {
    return json(res, 400, { error: 'clips должен быть массивом из 1–20 элементов' });
  }
  const dur = job.meta.duration || 0;
  const clean = [];
  for (const c of clips) {
    const start = Number(c && c.start);
    const end = Number(c && c.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return json(res, 400, { error: 'У клипа должны быть числовые start и end' });
    }
    if (start < -0.01 || end > dur + 0.5 || end - start < 0.5) {
      return json(res, 400, { error: `Клип [${start}, ${end}] вне границ видео (0–${(dur || 0).toFixed(1)}с)` });
    }
    clean.push({
      start: Math.max(0, start),
      end: Math.min(dur, end),
      title: typeof c.title === 'string' ? c.title.slice(0, 120) : '',
    });
  }
  const format = ['original', 'vertical', 'square'].includes(body.format) ? body.format : 'original';
  const mode = ['encode', 'copy'].includes(body.mode) ? body.mode : 'encode';
  const quality = ['fast', 'balanced', 'best'].includes(body.quality) ? body.quality : 'balanced';

  const exportId = crypto.randomBytes(4).toString('hex');
  const exp = {
    status: 'running',
    progress: { done: 0, total: clean.length, message: 'Подготовка…' },
    files: [],
    zip: null,
  };
  job.exports[exportId] = exp;

  runAsync(async () => {
    try {
      const { files } = await exportClips(
        jobDirOf(job),
        path.join(jobDirOf(job), job.srcName),
        job.meta,
        clean,
        { format, mode, quality },
        (p) => { exp.progress = { done: p.done, total: p.total, message: p.message }; },
      );
      const zipName = 'best-moments.zip';
      const zipPath = path.join(jobDirOf(job), 'exports', zipName);
      await zipFiles(files, zipPath);
      exp.files = files.map((f) => ({
        name: f.name,
        url: `/api/download/${job.jobId}/${encodeURIComponent(f.name)}`,
        size: f.size,
        duration: +(f.duration || 0).toFixed(3),
      }));
      exp.zip = {
        name: zipName,
        url: `/api/download/${job.jobId}/${zipName}`,
        size: fs.statSync(zipPath).size,
      };
      exp.status = 'done';
    } catch (e) {
      exp.status = 'error';
      exp.error = String((e && e.message) || e);
    }
  });
  return json(res, 200, { exportId });
}

function handleDownload(req, res, job, rawName) {
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return json(res, 400, { error: 'Некорректное имя файла' });
  }
  const allowed = new Set();
  for (const e of Object.values(job.exports || {})) {
    for (const f of e.files || []) allowed.add(f.name);
    if (e.zip) allowed.add(e.zip.name);
  }
  if (!allowed.has(name) || name.includes('/') || name.includes('\\') || name.includes('..') || /[\u0000-\u001f]/.test(name)) {
    return json(res, 404, { error: 'Файл не найден' });
  }
  const filePath = path.join(jobDirOf(job), 'exports', name);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return json(res, 404, { error: 'Файл не найден' });
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
    'Content-Length': fs.statSync(filePath).size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  return fs.createReadStream(filePath).pipe(res);
}

function handleMedia(req, res, job) {
  const srcPath = path.join(jobDirOf(job), job.srcName);
  if (!fs.existsSync(srcPath)) return json(res, 404, { error: 'Файл не найден' });
  const stat = fs.statSync(srcPath);
  const mime = MIME[path.extname(job.srcName).toLowerCase()] || 'video/mp4';
  const range = req.headers.range;
  if (range) {
    const mm = /^bytes=(\d*)-(\d*)$/.exec(range);
    let start = 0;
    let end = stat.size - 1;
    if (!mm) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    if (mm[1] === '' && mm[2] !== '') {
      // суффиксный диапазон: bytes=-N
      start = Math.max(0, stat.size - parseInt(mm[2], 10));
      end = stat.size - 1;
    } else {
      if (mm[1] !== '') start = parseInt(mm[1], 10);
      if (mm[2] !== '') end = parseInt(mm[2], 10);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    return fs.createReadStream(srcPath, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size });
  return fs.createReadStream(srcPath).pipe(res);
}

async function handleDemo(req, res) {
  if (!fs.existsSync(DEMO_PATH)) {
    return json(res, 400, { error: 'Демо-видео отсутствует. Создайте его: node demo/make-demo.mjs' });
  }
  const jobId = newJobId();
  const jobDir = path.join(JOBS_DIR, jobId);
  ensureDir(jobDir);
  const srcName = 'source.mp4';
  const srcPath = path.join(jobDir, srcName);
  try {
    fs.copyFileSync(DEMO_PATH, srcPath);
  } catch (e) {
    return json(res, 500, { error: 'Не удалось скопировать демо: ' + e.message });
  }
  const job = {
    jobId, filename: 'Демо-видео.mp4', meta: null, status: 'idle',
    progress: null, analysis: null, error: null,
    exports: {}, srcName,
  };
  jobs.set(jobId, job);
  try {
    const meta = await probeVideo(srcPath);
    job.meta = meta;
    try {
      fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({ jobId, filename: job.filename, meta }, null, 2));
    } catch {}
    json(res, 200, { jobId, filename: job.filename, meta });
  } catch (e) {
    jobs.delete(jobId);
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch {}
    json(res, 500, { error: String((e && e.message) || e) });
  }
}

async function handleDelete(req, res, job) {
  const running = job.status === 'analyzing' || job.status === 'downloading' ||
    Object.values(job.exports || {}).some((e) => e.status === 'running');
  if (running) {
    return json(res, 409, { error: 'Идёт анализ или экспорт — удаление невозможно' });
  }
  try {
    fs.rmSync(jobDirOf(job), { recursive: true, force: true });
  } catch {
    /* не критично */
  }
  jobs.delete(job.jobId);
  json(res, 200, { ok: true });
}

async function handleStatic(req, res, pathname) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Метод не поддерживается' });
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return json(res, 400, { error: 'Некорректный путь' });
  }
  if (rel === '/') rel = '/index.html';
  const target = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!target.startsWith(PUBLIC_DIR + path.sep)) {
    return json(res, 404, { error: 'Не найдено' });
  }
  let st = null;
  try { st = fs.statSync(target); } catch {}
  if (!st || !st.isFile()) return json(res, 404, { error: 'Не найдено' });
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  return fs.createReadStream(target).pipe(res);
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;

  if (req.method === 'GET' && p === '/api/health') {
    const tools = findTools();
    return json(res, 200, { ok: true, ffmpeg: !!tools.ffmpeg, ffprobe: !!tools.ffprobe });
  }
  if (req.method === 'POST' && p === '/api/upload') return handleUpload(req, res);
  if (req.method === 'POST' && p === '/api/url') return handleUrl(req, res);
  if (req.method === 'POST' && p === '/api/demo') return handleDemo(req, res);

  let m;
  if (req.method === 'GET' && (m = p.match(/^\/api\/jobs\/([0-9a-f]{10})$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    const out = { jobId: job.jobId, filename: job.filename, meta: job.meta, status: job.status };
    if (job.progress) out.progress = job.progress;
    if (job.analysis) out.analysis = job.analysis;
    if (job.error) out.error = job.error;
    return json(res, 200, out);
  }
  if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([0-9a-f]{10})\/analyze$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    return handleAnalyze(req, res, job);
  }
  if (req.method === 'GET' && (m = p.match(/^\/api\/jobs\/([0-9a-f]{10})\/thumb$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    return handleThumb(req, res, job, u.searchParams);
  }
  if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([0-9a-f]{10})\/export$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    return handleExport(req, res, job);
  }
  if (req.method === 'GET' && (m = p.match(/^\/api\/jobs\/([0-9a-f]{10})\/export\/([0-9a-f]{8})$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    const exp = job.exports[m[2]];
    if (!exp) return json(res, 404, { error: 'Экспорт не найден' });
    return json(res, 200, exp);
  }
  if (req.method === 'GET' && (m = p.match(/^\/api\/download\/([0-9a-f]{10})\/(.+)$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    return handleDownload(req, res, job, m[2]);
  }
  if (req.method === 'DELETE' && (m = p.match(/^\/api\/jobs\/([0-9a-f]{10})$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    return handleDelete(req, res, job);
  }
  if (req.method === 'GET' && (m = p.match(/^\/media\/([0-9a-f]{10})$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    return handleMedia(req, res, job);
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: 'Не найдено' });
  return handleStatic(req, res, p);
}

// --- запуск ---
ensureDir(JOBS_DIR);
const tools = findTools();

// Восстановление джобов после перезапуска: meta.json + analysis.json, исходник source.*.
{
  let restored = 0;
  for (const name of fs.readdirSync(JOBS_DIR)) {
    if (!/^[0-9a-f]{10}$/.test(name)) continue;
    const dir = path.join(JOBS_DIR, name);
    try {
      const metaRaw = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      const srcFile = fs.readdirSync(dir).find((f) => f.startsWith('source.'));
      if (!srcFile) continue;
      let analysis = null;
      try { analysis = JSON.parse(fs.readFileSync(path.join(dir, 'analysis.json'), 'utf8')); } catch {}
      jobs.set(name, {
        jobId: name,
        filename: metaRaw.filename || 'video.mp4',
        meta: metaRaw.meta || null,
        status: analysis ? 'ready' : 'idle',
        progress: analysis ? { percent: 100, step: 'score', message: 'Готово' } : null,
        analysis,
        error: null,
        exports: {},
        srcName: srcFile,
      });
      restored++;
    } catch {
      /* повреждённый джоб пропускаем */
    }
  }
  if (restored) console.log(`Восстановлено джобов после перезапуска: ${restored}`);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    if (!res.headersSent) json(res, 500, { error: String((e && e.message) || e) });
    else try { res.destroy(); } catch {}
    console.error('Ошибка запроса:', e);
  });
});

server.on('error', (e) => {
  console.error('Ошибка сервера:', e.message);
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`Сервер «Лучшие моменты» запущен: http://${host}:${port}`);
  if (!tools.ffmpeg) console.log('Внимание: ffmpeg не найден — анализ, превью и экспорт недоступны.');
  if (!tools.ffprobe) console.log('Внимание: ffprobe не найден — загрузка видео будет недоступна.');
});
