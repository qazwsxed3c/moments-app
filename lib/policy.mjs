import { BlockList, isIPv4 } from 'node:net';
import { timingSafeEqual } from 'node:crypto';

const blocked = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(ip, bits, 'ipv4');

export const isPublicIPv4 = (address) => isIPv4(address) && !blocked.check(address, 'ipv4');
export const isLoopbackHost = (host) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
export const MAX_UPLOAD = Math.min(8192, Math.max(32, Number(process.env.MOMENTS_MAX_UPLOAD_MB) || 1024)) * 1024 * 1024;
export const MAX_MEDIA_SECONDS = 8 * 60 * 60;
export const MAX_EXPORT_BYTES = 1 * 1024 * 1024 * 1024;
export const VIDEO_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv', '.ogv': 'video/ogg',
};
export const MEDIA_INPUT = ['-protocol_whitelist', 'file', '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,flv,ogg'];

function sameSecret(given, wanted) {
  const a = Buffer.from(given), b = Buffer.from(wanted);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function checkAccess(req, token) {
  try {
    if (typeof req.headers.host !== 'string' || /[\s\/@\\?#]/.test(req.headers.host)) return 403;
    const host = new URL('http://' + req.headers.host);
    if (!token && !isLoopbackHost(host.hostname)) return 403;
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== host.host) return 403;
    if (req.headers['sec-fetch-site'] === 'cross-site') return 403;
    if (!token) return 200;
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Basic ')) return 401;
    const credentials = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    return sameSecret(credentials, 'moments:' + token) ? 200 : 401;
  } catch {
    return 403;
  }
}
