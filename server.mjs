// server.mjs — HTTP-сервер «Лучшие моменты».
// Статика из public/, рабочие данные в data/jobs/<jobId>/.
// Запуск: node server.mjs [--port 8787] [--host 127.0.0.1] [--lan]
import http from 'node:http';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { findTools, ensureDir, runFile, sanitizeName } from './lib/tools.mjs';
import { probeVideo, analyzeVideo } from './lib/analysis.mjs';
import { exportClips } from './lib/export.mjs';
import { zipFiles } from './lib/zip.mjs';
import { loadVideoFromUrl } from './lib/urlfetch.mjs';

import { checkAccess, isLoopbackHost, VIDEO_MIME, MEDIA_INPUT, MAX_UPLOAD, MAX_MEDIA_SECONDS, MAX_EXPORT_BYTES } from './lib/policy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
const DEMO_PATH = path.join(__dirname, 'demo', 'demo.mp4');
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
let port = Number(process.env.PORT) || 8787;
let host = '127.0.0.1';
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = parseInt(argv[i + 1], 10) || port, i++;
    else if (argv[i] === '--host' && argv[i + 1]) host = argv[i + 1], i++;
    else if (argv[i] === '--lan') host = '0.0.0.0';
  }
}

const accessToken = process.env.MOMENTS_ACCESS_TOKEN || '';
if ((!isLoopbackHost(host) || accessToken) && accessToken.length < 24) {
  console.error('Для сетевого доступа задайте MOMENTS_ACCESS_TOKEN (не менее 24 символов). Для локального запуска не используйте --lan.');
  process.exit(1);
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
const fileNamePattern = /^(?:clip-[a-z0-9-]+\.mp4|best-moments\.zip)$/;
const exportIdPattern = /^[a-f0-9]{8}$/;
const busyStatus = new Set(['uploading', 'downloading', 'analyzing', 'deleting']);
const thumbnailTasks = new Map(), thumbnailsRunning = new Set();

function jobBusy(job) {
  return busyStatus.has(job.status) || Object.values(job.exports).some((e) => e.status === 'running');
}

function requireCapacity({ newJob = false, reserve = 2 * 1024 ** 3 } = {}) {
  if (newJob && jobs.size >= 24) throw new HttpError(409, 'Достигнут лимит в 24 проекта. Удалите ненужные проекты.');
  if ([...jobs.values()].filter(jobBusy).length >= 2) throw new HttpError(429, 'Уже обрабатываются два проекта. Дождитесь окончания.');
  const disk = fs.statfsSync(JOBS_DIR);
  const inFlight = [...jobs.values()].reduce((sum, job) => sum + (job.reserveBytes || 0), 0);
  if (disk.bavail * disk.bsize < reserve + inFlight) throw new HttpError(507, 'Мало места на диске. Удалите ненужные проекты.');
  return reserve;
}
function atomicJson(file, data) {
  const part = file + '.part';
  fs.writeFileSync(part, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(part, file);
}

async function requireVideo(file) {
  let m;
  try { m = await probeVideo(file); }
  catch { throw new HttpError(415, 'Не удалось прочитать видео. Попробуйте обычный MP4 или WebM.'); }
  if (!m.videoCodec || !m.width || !m.height) throw new HttpError(415, 'В файле нет видеодорожки');
  if (m.width * m.height > 3840 * 2160 || m.width > 4096 || m.height > 4096) {
    throw new HttpError(422, 'Разрешение выше поддерживаемого 4K');
  }
  if (m.duration < .5 || m.duration > MAX_MEDIA_SECONDS || !Number.isFinite(m.duration)) {
    throw new HttpError(422, 'Поддерживаются видео от 0,5 секунды до 8 часов');
  }
  return m;
}

function trackMeta(job, meta) {
  atomicJson(path.join(jobDirOf(job), 'meta.json'), {
    jobId: job.jobId, filename: job.filename, meta, createdAt: job.createdAt,
  });
  job.meta = meta;
  job.status = 'idle';
  job.reserveBytes = 0;
  try { fs.rmSync(path.join(jobDirOf(job), '.pending-ingest'), { force: true }); } catch {}
}

function summary(job) {
  return { jobId: job.jobId, filename: job.filename, status: job.status, meta: job.meta, createdAt: job.createdAt };
}
function startJob(filename, status, srcName = null) {
  const reserveBytes = requireCapacity({ newJob: true, reserve: MAX_UPLOAD + 128 * 1024 ** 2 });
  const jobId = newJobId();
  const job = { jobId, filename, status, srcName, meta: null, progress: null, analysis: null, error: null,
    exports: {}, createdAt: Date.now(), reserveBytes };
  ensureDir(jobDirOf(job));
  fs.writeFileSync(path.join(jobDirOf(job), '.pending-ingest'), '1', { mode: 0o600 });
  jobs.set(jobId, job);
  return job;
}


function json(res, status, obj) {
  if (res.headersSent || res.destroyed) return;
  try {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(status === 413 ? { Connection: 'close' } : {}) });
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
        const body = JSON.parse(text);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Ожидался JSON-объект');
        resolve(body);
      } catch {
        reject(new HttpError(400, 'Некорректный JSON'));
      }
    });
    req.on('error', (e) => {
      if (!done) { done = true; reject(e); }
    });
    req.on('close', () => { if (!done) { done = true; reject(new HttpError(400, 'Соединение прервано')); } });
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
  const ext = path.extname(filename).toLowerCase();
  if (!Object.hasOwn(VIDEO_MIME, ext)) { req.resume(); return json(res, 415, { error: 'Выберите видеофайл (например, MP4 или WebM)' }); }
  if (Number(req.headers['content-length'] || 0) > MAX_UPLOAD) {
    req.resume();
    return json(res, 413, { error: 'Видео превышает лимит загрузки' });
  }
  const srcName = 'source' + ext;
  const job = startJob(filename, 'uploading', srcName);
  const { jobId } = job, jobDir = jobDirOf(job), srcPath = path.join(jobDir, srcName);

  let bytes = 0;
  let aborted = false;
  let finished = false;
  const ws = fs.createWriteStream(srcPath);

  const fail = (status, message) => {
    if (finished) return;
    finished = true;
    const cleanup = () => fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    if (ws.closed) cleanup();
    else { ws.once('close', cleanup); ws.destroy(); }
    jobs.delete(jobId);
    json(res, status, { error: message });
  };

  ws.on('error', (e) => fail(500, 'Ошибка записи файла: ' + e.message));
  req.on('data', (c) => {
    if (aborted || finished) return;
    bytes += c.length;
    if (bytes > MAX_UPLOAD) {
      aborted = true;
      req.pause();
      res.once('finish', () => req.destroy());
      fail(413, 'Видео превышает лимит загрузки');
      return;
    }
    if (!ws.write(c)) req.pause();
  });
  ws.on('drain', () => req.resume());
  req.on('end', () => {
    if (aborted || finished) return;
    ws.end();
  });
  req.on('error', () => { if (!finished && !aborted) fail(400, 'Соединение прервано при загрузке'); });
  req.on('close', () => { if (!req.complete && !finished) fail(400, 'Соединение прервано при загрузке'); });

  ws.on('finish', async () => {
    if (aborted || finished) return;
    try {
      if (bytes === 0) throw new HttpError(400, 'Пустой файл');
      const meta = await requireVideo(srcPath);
      trackMeta(job, meta);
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

  const job = startJob('Видео из интернета', 'downloading');
  const { jobId } = job, jobDir = jobDirOf(job);
  job.progress = { percent: 0, message: 'Начинаем скачивание…' };

  runAsync(async () => {
    try {
      const { srcName, displayName } = await loadVideoFromUrl(jobDir, url, (p) => {
        job.progress = { percent: Number(p.percent) || 0, message: p.message || 'Скачиваем видео…' };
      });
      job.srcName = srcName;
      job.filename = displayName;
      const meta = await requireVideo(path.join(jobDir, srcName));
      trackMeta(job, meta);
      job.progress = { percent: 100, message: 'Видео готово' };
    } catch (e) {
      job.status = 'error';
      job.error = String((e && e.message) || e);
      if (job.srcName) await fs.promises.rm(path.join(jobDir, job.srcName), { force: true }).catch(() => {});
      job.srcName = null;
      job.reserveBytes = 0;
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
  const clipLength = body.clipLength ?? 20; const clipMin = body.clipMin ?? Math.min(86400, Math.max(6, Math.round(clipLength * 0.75))); const clipMax = body.clipMax ?? Math.min(86400, Math.max(8, Math.round(clipLength * 1.25)));
  if (!Number.isFinite(clipMin) || !Number.isFinite(clipMax) || clipMin < 1 || clipMax > 86400 || clipMin > clipMax) return json(res, 400, { error: 'Неверный диапазон длины клипа' });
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

  if (jobBusy(job)) throw new HttpError(409, 'Дождитесь окончания текущей обработки.');
  job.reserveBytes = requireCapacity();
  const srcPath = path.join(jobDirOf(job), job.srcName);
  job.status = 'analyzing';
  job.error = null;
  job.progress = { percent: 0, step: 'audio', message: 'Начало анализа…' };

  runAsync(async () => {
    try {
      const analysis = await analyzeVideo(jobDirOf(job), srcPath, { clipLength, clipMin, clipMax, count, focus }, (p) => {
        job.progress = { percent: p.percent, step: p.step, message: p.message };
      });
      analysis.runId = crypto.randomUUID();
      atomicJson(path.join(jobDirOf(job), 'analysis.json'), analysis);
      job.analysis = analysis;
      job.status = 'ready';
      job.progress = { percent: 100, step: 'score', message: 'Готово' };
    } catch (e) {
      job.status = 'error';
      job.error = String((e && e.message) || e);
    } finally { job.reserveBytes = 0; }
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
  const name = `t_${Math.round(t * 1000)}_${w}.jpg`;
  const thumbPath = path.join(thumbsDir, name);

  if (job.meta && !fs.existsSync(thumbPath) && thumbnailTasks.size < 24 && job.status !== 'deleting') {
    if (!thumbnailTasks.has(thumbPath)) {
      const queued = (async () => {
        while (thumbnailsRunning.size >= 2) await Promise.race(thumbnailsRunning);
        if (!jobs.has(job.jobId) || job.status === 'deleting') return;
        const generate = (async () => {
          const tools = findTools();
          if (!tools.ffmpeg) return;
          ensureDir(thumbsDir);
          const baked = fs.readdirSync(thumbsDir).filter((f) => /^t_[0-9_]+\.jpg$/.test(f));
          if (baked.length >= 100) {
            baked.sort((a, b) => (fs.statSync(path.join(thumbsDir, a), { throwIfNoEntry: false })?.mtimeMs || 0) -
              (fs.statSync(path.join(thumbsDir, b), { throwIfNoEntry: false })?.mtimeMs || 0));
            for (const f of baked.slice(0, 12)) fs.rmSync(path.join(thumbsDir, f), { force: true });
          }
          const temp = 'part-' + name;
          const r = await runFile(tools.ffmpeg,
            ['-y', '-ss', String(t), ...MEDIA_INPUT, '-i', job.srcName, '-frames:v', '1',
              '-vf', `scale=${w}:-2`, '-q:v', '4', path.join('thumbs', temp)],
            { cwd: jobDirOf(job), timeoutMs: 30000 });
          for (const f of [r.stdoutPath, r.stderrPath]) { try { fs.rmSync(f, { force: true }); } catch {} }
          const tempPath = path.join(thumbsDir, temp);
          if (r.code === 0 && fs.existsSync(tempPath)) fs.renameSync(tempPath, thumbPath);
          else fs.rmSync(tempPath, { force: true });
        })().catch(() => {});
        thumbnailsRunning.add(generate);
        try { await generate; } finally { thumbnailsRunning.delete(generate); }
      })().finally(() => thumbnailTasks.delete(thumbPath));
      thumbnailTasks.set(thumbPath, queued);
    }
    await thumbnailTasks.get(thumbPath);
  }

  if (fs.existsSync(thumbPath)) {
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' });
    return streamFile(thumbPath, res);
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
    const start = c?.start, end = c?.end;
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return json(res, 400, { error: 'У клипа должны быть числовые начало и конец' });
    }
    const a = Math.max(0, start), b = Math.min(dur, end);
    if (start < -0.001 || end > dur + 0.001 || b - a < 0.5 - 1e-8) {
      return json(res, 400, { error: 'Клип должен быть не короче 0,5 секунды и внутри видео' });
    }
    clean.push({ start: a, end: b, title: typeof c.title === 'string' ? c.title.slice(0, 120) : '' });
  }
  if (jobBusy(job)) throw new HttpError(409, 'Дождитесь окончания текущей обработки.');
  if (Object.values(job.exports).filter((e) => e.status === 'done').length >= 16) {
    throw new HttpError(409, 'Достигнут лимит 16 экспортов этого проекта.');
  }
  job.reserveBytes = requireCapacity({ reserve: 2 * MAX_EXPORT_BYTES + 128 * 1024 ** 2 });
  for (const [id, exp] of Object.entries(job.exports)) if (exp.status === 'error') delete job.exports[id];
  const format = ['original', 'vertical', 'square', 'camera'].includes(body.format) ? body.format : 'original';
  const quality = ['fast', 'balanced', 'best'].includes(body.quality) ? body.quality : 'balanced';

  const exportId = crypto.randomBytes(4).toString('hex');
  const outputDir = path.join('exports', exportId);
  const exp = {
    exportId, createdAt: Date.now(), format, status: 'running',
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
        { format, quality, outputDir, camera: body.camera },
        (p) => { exp.progress = { done: p.done, total: p.total, message: p.message }; },
      );
      const zipName = 'best-moments.zip';
      const zipPath = path.join(jobDirOf(job), outputDir, zipName);
      await zipFiles(files, zipPath);
      exp.files = files.map((f) => ({
        name: f.name,
        url: `/api/download/${job.jobId}/${exportId}/${encodeURIComponent(f.name)}`,
        size: f.size,
        duration: +(f.duration || 0).toFixed(3),
      }));
      exp.zip = {
        name: zipName,
        url: `/api/download/${job.jobId}/${exportId}/${zipName}`,
        size: fs.statSync(zipPath).size,
      };
      atomicJson(path.join(jobDirOf(job), outputDir, 'result.json'), { ...exp, status: 'done' });
      exp.status = 'done';
    } catch (e) {
      await fs.promises.rm(path.join(jobDirOf(job), outputDir), { recursive: true, force: true }).catch(() => {});
      exp.status = 'error';
      exp.error = String((e && e.message) || e);
    } finally { job.reserveBytes = 0; }
  });
  return json(res, 200, { exportId });
}

function streamFile(file, res, options) {
  const stream = fs.createReadStream(file, options);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  return stream.pipe(res);
}

function handleDownload(req, res, job, exportId, rawName) {
  let name;
  try { name = decodeURIComponent(rawName); }
  catch { return json(res, 400, { error: 'Некорректное имя файла' }); }
  if (!fileNamePattern.test(name)) return json(res, 404, { error: 'Файл не найден' });
  if (exportId) {
    const exp = job.exports[exportId];
    if (exp?.status !== 'done' || (exp.zip?.name !== name && !exp.files.some((f) => f.name === name))) {
      return json(res, 404, { error: 'Файл не найден' });
    }
  }
  // Existing local installs retain links from the older, unversioned exports directory.
  const file = path.join(jobDirOf(job), 'exports', exportId || '', name);
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) return json(res, 404, { error: 'Файл не найден' });
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(name)] || 'application/octet-stream',
    'Content-Length': st.size, 'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  return streamFile(file, res);
}

function handleMedia(req, res, job) {
  if (!job.meta || !job.srcName) return json(res, 404, { error: 'Видео не готово' });
  const srcPath = path.join(jobDirOf(job), job.srcName);
  if (!fs.existsSync(srcPath)) return json(res, 404, { error: 'Файл не найден' });
  const stat = fs.statSync(srcPath);
  const mime = VIDEO_MIME[path.extname(job.srcName).toLowerCase()] || 'application/octet-stream';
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
      'Cache-Control': 'private, no-store',
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    return streamFile(srcPath, res, { start, end });
  }
  res.writeHead(200, { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': stat.size, 'Cache-Control': 'private, no-store' });
  return streamFile(srcPath, res);
}

async function handleDemo(req, res) {
  if (!fs.existsSync(DEMO_PATH)) {
    return json(res, 400, { error: 'Демо-видео отсутствует. Создайте его: node demo/make-demo.mjs' });
  }
  const job = startJob('Демо-видео.mp4', 'uploading', 'source.mp4');
  const { jobId } = job, jobDir = jobDirOf(job), srcPath = path.join(jobDir, job.srcName);
  try {
    await fs.promises.copyFile(DEMO_PATH, srcPath);
    trackMeta(job, await requireVideo(srcPath));
    json(res, 200, summary(job));
  } catch (e) {
    jobs.delete(jobId);
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch {}
    json(res, 500, { error: String((e && e.message) || e) });
  }
}

async function handleDelete(req, res, job) {
  if (jobBusy(job)) return json(res, 409, { error: 'Дождитесь окончания обработки перед удалением' });
  const previous = job.status;
  job.status = 'deleting';
  try { await fs.promises.rm(jobDirOf(job), { recursive: true, force: true, maxRetries: 3 }); }
  catch (e) { job.status = previous; throw e; }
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
  return streamFile(target, res);
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;

  if (req.method === 'GET' && p === '/api/health') {
    const tools = findTools();
    const ready = !!tools.ffmpeg && !!tools.ffprobe;
    return json(res, ready ? 200 : 503, { ok: ready, ffmpeg: !!tools.ffmpeg, ffprobe: !!tools.ffprobe });
  }
  const access = checkAccess(req, accessToken);
  if (access === 401) res.setHeader('WWW-Authenticate', 'Basic realm="Moments", charset="UTF-8"');
  if (access !== 200) return json(res, access, { error: 'Нет доступа к приложению' });
  if (req.method === 'GET' && p === '/api/jobs') {
    return json(res, 200, [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map(summary));
  }
  if (req.method === 'POST' && p === '/api/upload') return handleUpload(req, res);
  if (req.method === 'POST' && p === '/api/url') return handleUrl(req, res);
  if (req.method === 'POST' && p === '/api/demo') return handleDemo(req, res);

  let m;
  if (req.method === 'GET' && (m = p.match(/^\/api\/jobs\/([0-9a-f]{10})$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    const out = { ...summary(job), exports: Object.values(job.exports).sort((a, b) => b.createdAt - a.createdAt) };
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
  if (req.method === 'GET' && (m = p.match(/^\/api\/download\/([0-9a-f]{10})\/(?:(?<exportId>[0-9a-f]{8})\/)?(?<name>[^/]+)$/))) {
    const job = getJob(req, res, m[1]);
    if (!job) return;
    return handleDownload(req, res, job, m.groups.exportId, m.groups.name);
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
      if (!fs.existsSync(path.join(dir, 'meta.json')) && fs.existsSync(path.join(dir, '.pending-ingest'))) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        continue;
      }
      const metaRaw = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      const srcFile = fs.readdirSync(dir).find((f) => f.startsWith('source.'));
      if (!srcFile) continue;
      let analysis = null;
      try { analysis = JSON.parse(fs.readFileSync(path.join(dir, 'analysis.json'), 'utf8')); } catch {}
      const exports = {};
      const exportRoot = path.join(dir, 'exports');
      if (fs.existsSync(exportRoot)) {
        for (const id of fs.readdirSync(exportRoot).filter((id) => exportIdPattern.test(id))) {
          try {
            const entry = JSON.parse(fs.readFileSync(path.join(exportRoot, id, 'result.json'), 'utf8'));
            if (entry.status === 'done' && entry.exportId === id && Array.isArray(entry.files)) exports[id] = entry;
          } catch {
            // Keep completed results; only a new-style directory without a manifest is incomplete.
            const output = path.join(exportRoot, id);
            if (!fs.existsSync(path.join(output, 'result.json'))) {
              try { fs.rmSync(output, { recursive: true, force: true, maxRetries: 3 }); } catch {}
            }
          }
        }
      }
      jobs.set(name, {
        jobId: name,
        filename: metaRaw.filename || 'video.mp4',
        meta: metaRaw.meta || null,
        status: analysis ? 'ready' : 'idle',
        progress: analysis ? { percent: 100, step: 'score', message: 'Готово' } : null,
        analysis,
        error: null,
        exports, createdAt: metaRaw.createdAt || fs.statSync(dir).mtimeMs,
        srcName: srcFile,
      });
      restored++;
    } catch {
      /* повреждённый джоб пропускаем */
    }
  }
  if (restored) console.log(`Восстановлено джобов после перезапуска: ${restored}`);
}

const server = http.createServer({ requestTimeout: 15 * 60 * 1000, headersTimeout: 30000 }, (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  handle(req, res).catch((e) => {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    if (!res.headersSent) json(res, 500, { error: 'Внутренняя ошибка. Подробности в журнале сервера.' });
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
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', `http://127.0.0.1:${port}/`], { windowsHide: true },
      (error) => { if (error) console.warn('Откройте http://127.0.0.1:' + port + ' вручную.'); });
  }
  if (!tools.ffmpeg) console.log('Внимание: ffmpeg не найден — анализ, превью и экспорт недоступны.');
  if (!tools.ffprobe) console.log('Внимание: ffprobe не найден — загрузка видео будет недоступна.');
});
