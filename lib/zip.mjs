// lib/zip.mjs — минимальный ZIP-writer (store/deflate, CRC32, локальные и центральные заголовки, EOCD).
import fs from 'node:fs';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC32 (полином 0xEDB88320, как в ZIP). */
export function crc32(buf, seed = 0) {
  let c = (seed ^ 0xFFFFFFFF) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** DOS-дата/время для заголовков ZIP. */
function dosDateTime(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const year = Math.max(1980, date.getFullYear());
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/**
 * zipFiles(files, destZip) — files: [{ name, path }].
 * Имена кладутся без каталогов; используется store или deflate (если меньше).
 * Возвращает destZip.
 */
export async function zipFiles(files, destZip) {
  const now = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const count = files.length;

  for (const f of files) {
    const data = fs.readFileSync(f.path);
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc = crc32(data);
    let method = 0;
    let comp = data;
    if (data.length > 0) {
      const def = zlib.deflateRawSync(data, { level: 6 });
      if (def.length < data.length) {
        method = 8;
        comp = def;
      }
    }

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    lh.writeUInt16LE(20, 4); // версия для извлечения
    lh.writeUInt16LE(0x0800, 6); // флаг: UTF-8 имена
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(now.time, 10);
    lh.writeUInt16LE(now.day, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28); // extra
    localParts.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    ch.writeUInt16LE(20, 4); // версия создателя
    ch.writeUInt16LE(20, 6); // версия для извлечения
    ch.writeUInt16LE(0x0800, 8); // флаг
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(now.time, 12);
    ch.writeUInt16LE(now.day, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); // extra
    ch.writeUInt16LE(0, 32); // comment
    ch.writeUInt16LE(0, 34); // номер диска
    ch.writeUInt32LE(0, 38); // внешние атрибуты
    ch.writeUInt32LE(offset, 42); // смещение локального заголовка
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // без комментария

  fs.writeFileSync(destZip, Buffer.concat([...localParts, ...centralParts, eocd]));
  return destZip;
}
