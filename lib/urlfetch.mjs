import { canonicalPlatformUrl, loadPlatformVideo } from './platformfetch.mjs';
// Download from public HTTP(S) URLs or supported platform video pages.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isPublicIPv4, MAX_UPLOAD, VIDEO_MIME } from './policy.mjs';
import { sanitizeName } from './tools.mjs';

const MAX_REDIRECTS = 5;
const BY_MIME = new Map(Object.entries(VIDEO_MIME).reverse().map(([ext, type]) => [type, ext]));

function validUrl(url) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('Нужна прямая ссылка HTTP(S) без логина, пароля и нестандартного порта');
  }
  return url;
}

async function addresses(hostname, signal) {
  if (isIP(hostname)) return [{ address: hostname, family: 4 }];
  let abort;
  try {
    return await Promise.race([
      dns.lookup(hostname, { all: true, family: 4 }),
      new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally { signal.removeEventListener('abort', abort); }
}

async function get(url, signal, remaining = MAX_REDIRECTS) {
  validUrl(url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let resolved;
  try { resolved = await addresses(host, signal); }
  catch (e) {
    if (signal.aborted) throw new Error('Истекло время загрузки видео');
    if (e.code === 'EAI_AGAIN' || e.code === 'ENOTFOUND') {
      throw new Error('Не удалось найти сервер по ссылке. Проверьте адрес и подключение к интернету.');
    }
    throw e;
  }
  if (!resolved.length || resolved.some(({ address }) => !isPublicIPv4(address))) {
    throw new Error('Доступны только прямые ссылки на публичные адреса IPv4');
  }
  const address = resolved[0].address;
  const response = await new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.get(url, {
      signal, agent: false, family: 4,
      lookup: (_name, options, done) => {
        if (options?.all) done(null, [{ address, family: 4 }]);
        else done(null, address, 4);
      },
      headers: { Accept: 'video/*, application/octet-stream' },
    }, resolve);
    req.setTimeout(30000, () => req.destroy(new Error('Источник слишком долго не отвечает')));
    req.on('error', reject);
  });
  const code = response.statusCode || 0;
  if ([301, 302, 303, 307, 308].includes(code) && response.headers.location) {
    response.destroy();
    if (remaining === 0) throw new Error('Слишком много перенаправлений');
    return get(new URL(response.headers.location, url), signal, remaining - 1);
  }
  if (code !== 200) {
    response.destroy();
    throw new Error('Источник не отдал видео целиком (HTTP ' + code + ')');
  }
  return { response, url };
}

export async function loadVideoFromUrl(jobDir, link, onProgress = () => {}) {
  const platformUrl = canonicalPlatformUrl(link);
  if (platformUrl) return loadPlatformVideo(jobDir, platformUrl, onProgress);

  const signal = AbortSignal.timeout(10 * 60 * 1000);
  const { response, url } = await get(new URL(link), signal);
  const type = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const guess = path.extname(url.pathname).toLowerCase();
  const ext = BY_MIME.get(type) || (Object.hasOwn(VIDEO_MIME, guess) &&
    (!type || type === 'application/octet-stream') ? guess : '');
  if (!ext) {
    response.destroy();
    throw new Error('Нужна прямая ссылка на видеофайл, а не страница сайта');
  }
  const total = Number(response.headers['content-length']) || 0;
  if (total > MAX_UPLOAD) {
    response.destroy();
    throw new Error('Видео превышает лимит загрузки');
  }
  const srcName = 'source' + ext;
  const dest = path.join(jobDir, srcName);
  let bytes = 0;
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > MAX_UPLOAD) return done(new Error('Видео превышает лимит загрузки'));
      if (total) onProgress({ percent: Math.min(99, Math.round(bytes / total * 100)), message: 'Скачиваем видео…' });
      done(null, chunk);
    },
  });
  try {
    await pipeline(response, counter, fs.createWriteStream(dest, { flags: 'wx' }), { signal });
    if (!bytes) throw new Error('Источник вернул пустой файл');
    let displayName = 'Видео из интернета' + ext;
    try { displayName = sanitizeName(decodeURIComponent(path.basename(url.pathname))) || displayName; } catch {}
    return { srcName, displayName };
  } catch (e) {
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    throw e;
  }
}
