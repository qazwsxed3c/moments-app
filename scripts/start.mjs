import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
process.chdir(root);
if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error('Установите Node.js 22 или новее с npm.');
  process.exit(1);
}
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  console.error('Запустите приложение командой npm start.');
  process.exit(1);
}
const run = (args) => {
  const result = spawnSync(process.execPath, [npmCli, ...args], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
};
const digest = async (files) => {
  const hash = createHash('sha256');
  for (const f of files) { hash.update(f); hash.update(await fs.readFile(f)); }
  return hash.digest('hex');
};
const read = (file) => fs.readFile(file, 'utf8').catch(() => '');
const lock = await digest(['package-lock.json']);
const marker = 'node_modules/.moments-dependencies';
if (lock !== await read(marker) || !await fs.stat('node_modules/esbuild/bin/esbuild').catch(() => null)) {
  console.log('Устанавливаем зависимости…');
  run(['ci', '--include=dev', '--no-audit', '--no-fund']);
  await fs.writeFile(marker, lock);
}
const files = (await fs.readdir('src', { recursive: true })).map((f) => path.join('src', f));
const inputs = [];
for (const f of files.sort()) if ((await fs.stat(f)).isFile()) inputs.push(f);
const build = await digest(['package.json', 'package-lock.json', ...inputs]);
if (build !== await read('node_modules/.moments-build') || !await fs.stat('public/assets/app.js').catch(() => null)) {
  run(['run', 'build']);
  await fs.writeFile('node_modules/.moments-build', build);
}
if (/^\d+$/.test(process.argv[2] || '')) process.argv.splice(2, 0, '--port');
await import('../server.mjs');
