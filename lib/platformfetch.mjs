import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MAX_UPLOAD } from './policy.mjs';

export function canonicalPlatformUrl(link) {
  const u = new URL(link);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
    const id = host === 'youtu.be' ? u.pathname.slice(1) : (u.searchParams.get('v') || u.pathname.split('/')[2]);
    if (!/^[\w-]{11}$/.test(id || '')) throw new Error('Укажите ссылку на одно видео YouTube');
    return 'https://www.youtube.com/watch?v=' + id;
  }
  if (/^(?:www\.|m\.|clips\.)?twitch\.tv$/.test(host)) {
    const vod = u.pathname.match(/^\/videos\/(\d{1,20})\/?$/);
    if (vod) return 'https://www.twitch.tv/videos/' + vod[1];
    const clip = u.pathname.match(/^\/(?:\w+\/clip\/)?([\w-]{1,100})\/?$/);
    if (clip && (host === 'clips.twitch.tv' || u.pathname.includes('/clip/'))) return 'https://clips.twitch.tv/' + clip[1];
    throw new Error('Укажите ссылку на запись или клип Twitch');
  }
  return null;
}

export async function loadPlatformVideo(jobDir, url, onProgress = () => {}) {
  const args = ['--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-cache-dir',
    '--max-filesize', String(MAX_UPLOAD), '--socket-timeout', '30', '--newline',
    '-f', 'bv*[height<=1080]+ba/b[height<=1080]/b', '--merge-output-format', 'mp4',
    '-o', path.join(jobDir, 'source.%(ext)s'), '--', url];
  let stderr = '', failure = '';
  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn('yt-dlp', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const terminate = (message) => { failure = message; child.kill(); };
      const timer = setTimeout(() => terminate('Истекло время загрузки видео'), 10 * 60 * 1000);
      let checking = false;
      const monitor = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const names = (await fs.readdir(jobDir)).filter(n => n.startsWith('source.'));
          const sizes = await Promise.all(names.map(n => fs.stat(path.join(jobDir, n)).then(s => s.size).catch(() => 0)));
          if (sizes.reduce((a, b) => a + b, 0) > MAX_UPLOAD) terminate('Видео превышает лимит загрузки');
        } catch {} finally { checking = false; }
      }, 2000);
      child.stdout.on('data', chunk => {
        const match = String(chunk).match(/(\d+(?:\.\d+)?)%/);
        if (match) onProgress({ percent: Math.min(99, Math.round(Number(match[1]))), message: 'Скачиваем видео...' });
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
      child.on('error', error => { clearTimeout(timer); clearInterval(monitor); reject(error); });
      child.on('close', code => { clearTimeout(timer); clearInterval(monitor); resolve(code); });
    });
    if (failure) throw new Error(failure);
    if (code !== 0) throw new Error('Не удалось скачать видео: ' + (stderr.trim().split('\n').pop() || 'ошибка yt-dlp'));
    const names = await fs.readdir(jobDir);
    const srcName = names.find(n => /^source\.(mp4|webm|mkv|mov)$/i.test(n));
    if (!srcName) throw new Error('Не удалось найти скачанное видео');
    const size = (await fs.stat(path.join(jobDir, srcName))).size;
    if (!size || size > MAX_UPLOAD) throw new Error('Видео пустое или превышает лимит загрузки');
    return { srcName, displayName: 'Видео с платформы' + path.extname(srcName) };
  } catch (error) {
    const names = await fs.readdir(jobDir).catch(() => []);
    await Promise.all(names.filter(n => n.startsWith('source.')).map(n => fs.rm(path.join(jobDir, n), { force: true }).catch(() => {})));
    if (error.code === 'ENOENT') throw new Error('Установите yt-dlp и ffmpeg для загрузки с YouTube и Twitch');
    throw error;
  }
}