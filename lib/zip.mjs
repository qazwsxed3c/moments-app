// Stream MP4s into a standard ZIP archive without retaining complete videos in memory.
import fs from 'node:fs';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { MAX_EXPORT_BYTES } from './policy.mjs';

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? (0xEDB88320 ^ (n >>> 1)) : n >>> 1;
  return n >>> 0;
});

export function crc32(buf, seed = 0) {
  let c = (seed ^ 0xFFFFFFFF) >>> 0;
  for (const byte of buf) c = (CRC_TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export async function zipFiles(files, destZip) {
  const members = files.map((f) => ({ ...f, size: fs.statSync(f.path).size, nameBytes: Buffer.from(f.name, 'utf8') }));
  const predicted = members.reduce((size, f) => size + f.size + 76 + 2 * f.nameBytes.length, 22);
  if (predicted > MAX_EXPORT_BYTES || members.length > 65535) throw new Error('ZIP превышает 1 ГиБ; экспортируйте меньше клипов за раз');
  const temp = destZip + '.part';
  const output = fs.createWriteStream(temp, { flags: 'wx' });
  const done = finished(output);
  let failure;
  done.catch((e) => { failure = e; });
  let offset = 0;
  const central = [];
  const write = async (buf) => {
    if (failure) throw failure;
    if (!output.write(buf)) await once(output, 'drain');
    offset += buf.length;
  };
  const time = new Date();
  const dosTime = time.getHours() << 11 | time.getMinutes() << 5 | time.getSeconds() >> 1;
  const dosDate = (time.getFullYear() - 1980) << 9 | (time.getMonth() + 1) << 5 | time.getDate();
  try {
    for (const f of members) {
      let crc = 0;
      for await (const chunk of fs.createReadStream(f.path)) crc = crc32(chunk, crc);
      const localOffset = offset;
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6);
      lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(f.size, 18); lh.writeUInt32LE(f.size, 22); lh.writeUInt16LE(f.nameBytes.length, 26);
      await write(lh); await write(f.nameBytes);
      for await (const chunk of fs.createReadStream(f.path)) await write(chunk);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8);
      ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
      ch.writeUInt32LE(f.size, 20); ch.writeUInt32LE(f.size, 24); ch.writeUInt16LE(f.nameBytes.length, 28);
      ch.writeUInt32LE(localOffset, 42); central.push(ch, f.nameBytes);
    }
    const start = offset;
    for (const buf of central) await write(buf);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(members.length, 8); end.writeUInt16LE(members.length, 10);
    end.writeUInt32LE(offset - start, 12); end.writeUInt32LE(start, 16);
    await write(end); output.end(); await done;
    await fs.promises.rename(temp, destZip);
    return destZip;
  } catch (e) {
    output.destroy(); await done.catch(() => {});
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw e;
  }
}
