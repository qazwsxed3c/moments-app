import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { findTools } from '../lib/tools.mjs';

const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'moments-server-test-'));
let server;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const available = net.createServer();
available.listen(0, '127.0.0.1');
await once(available, 'listening');
const port = available.address().port;
await new Promise((resolve) => available.close(resolve));
const base = 'http://127.0.0.1:' + port;

async function start() {
  server = spawn(process.execPath, ['server.mjs', '--port', String(port)], {
    cwd, stdio: 'ignore', env: { ...process.env, MOMENTS_ACCESS_TOKEN: '' },
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
    if (server.exitCode !== null) break;
    await sleep(200);
  }
  throw Error('Test server did not start or FFmpeg was not found');
}

async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  server.kill();
  await exited;
}
async function request(url, body, method) {
  const result = await fetch(base + url, body === undefined ? { method } :
    { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: result.status, data: await result.json() };
}

try {
  for (const item of ['server.mjs', 'lib', 'demo', 'package.json']) await fs.cp(item, path.join(cwd, item), { recursive: true });
  const tools = findTools();
  assert.ok(tools.ffmpeg && tools.ffprobe);
  await start();
  const audio = path.join(cwd, 'audio.m4a');
  execFileSync(tools.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1', '-c:a', 'aac', audio]);
  for (const file of ['audio.m4a', 'audio.mp4']) {
    const reply = await fetch(base + '/api/upload', { method: 'POST', headers: { 'x-filename': file }, body: await fs.readFile(audio) });
    assert.equal(reply.status, 415);
  }
  const created = await request('/api/demo', {});
  assert.equal(created.status, 200);
  const apiJob = '/api/jobs/' + created.data.jobId;

  async function exportOne(format) {
    const started = await request(apiJob + '/export', {
      clips: [{ start: 2.25, end: 3.25, title: "Тест 100%: игра и камера" }], format, mode: 'copy', quality: 'fast',
    });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    for (let i = 0; i < 180; i++) {
      const current = await request(apiJob + '/export/' + started.data.exportId);
      assert.notEqual(current.data.status, 'error', current.data.error);
      if (current.data.status === 'done') return current.data;
      await sleep(300);
    }
    throw Error('Export did not finish');
  }

  const bytes = async (url) => {
    const reply = await fetch(base + url);
    assert.equal(reply.status, 200);
    return Buffer.from(await reply.arrayBuffer());
  };
  const a = await exportOne('original');
  assert.ok(Math.abs(a.files[0].duration - 1) < 0.1, 'legacy copy input must still produce a precise cut');
  const firstMp4 = await bytes(a.files[0].url);
  const firstZip = await bytes(a.zip.url);
  const b = await exportOne('square');
  assert.notEqual(a.files[0].url, b.files[0].url);
  assert.notEqual(a.zip.url, b.zip.url);
  assert.deepEqual(await bytes(a.files[0].url), firstMp4);
  assert.deepEqual(await bytes(a.zip.url), firstZip);
  assert.equal((await bytes(b.zip.url)).subarray(0, 2).toString(), 'PK');
  await stop(); await start();
  const recovered = await request(apiJob);
  assert.equal(recovered.status, 200);
  assert.deepEqual(new Set(recovered.data.exports.map((e) => e.exportId)), new Set([a.exportId, b.exportId]));
  assert.deepEqual(await bytes(a.zip.url), firstZip);
  assert.equal((await request('/api/jobs')).data.length, 1);
  assert.equal((await request(apiJob, undefined, 'DELETE')).status, 200);
  assert.equal((await request(apiJob)).status, 404);
  console.log('server OK: video validation, exact cuts, isolated links, restart recovery, deletion');
} finally {
  await stop();
  await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 });
}
