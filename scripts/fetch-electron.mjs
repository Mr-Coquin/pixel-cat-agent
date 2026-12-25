/**
 * Downloads the Electron binary and unpacks it into node_modules/electron/dist.
 *
 * Why this exists instead of plain `npm install`:
 *   npm 11 gates dependency install scripts, so electron's postinstall does not
 *   run by default, and the app would start without a binary.
 * This script does the same job explicitly. The archive is always verified
 * against the SHA-256 list shipped inside the electron package: a file without
 * a matching checksum is never unpacked.
 *
 * Run with --strict to make a failed download exit with a non-zero code.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const strict = process.argv.includes('--strict');

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const electronDir = join(root, 'node_modules', 'electron');
  const require = createRequire(join(electronDir, 'package.json'));

  const { version } = require('./package.json');
  const checksums = require('./checksums.json');

  const { platform, arch } = process;
  const platformPath =
    platform === 'win32' ? 'electron.exe' : platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
  const artifact = `electron-v${version}-${platform}-${arch}.zip`;
  const url = `https://github.com/electron/electron/releases/download/v${version}/${artifact}`;
  const dist = join(electronDir, 'dist');

  // The binary of another version is not «already installed».
  const installed = await readFile(join(dist, 'version'), 'utf8').then((text) => text.trim().replace(/^v/, ''), () => '');
  if (installed === version && existsSync(join(dist, platformPath))) {
    console.log(`Electron ${version} уже на месте — скачивание не требуется.`);
    return;
  }

  const expected = checksums[artifact];
  if (!expected) throw new Error(`в пакете electron нет контрольной суммы для ${artifact}`);

  console.log(`Electron ${version} (${platform}-${arch})`);
  console.log(`→ ${url}`);

  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`загрузка не удалась: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  console.log(`скачано ${(buffer.length / 1024 / 1024).toFixed(1)} МБ`);

  const actual = createHash('sha256').update(buffer).digest('hex');
  if (actual !== expected) {
    throw new Error(`контрольная сумма не совпала: ожидалось ${expected}, получено ${actual}`);
  }
  console.log('контрольная сумма совпала');

  // The extractor is a dependency of electron itself.
  const { extract } = await import(pathToFileURL(require.resolve('@electron-internal/extract-zip')));
  const zipPath = join(electronDir, 'electron.zip');
  try {
    await writeFile(zipPath, buffer);
    await rm(dist, { recursive: true, force: true });
    await extract(zipPath, { dir: dist });
  } finally {
    await rm(zipPath, { force: true });
  }
  await writeFile(join(electronDir, 'path.txt'), platformPath, 'utf8');

  console.log(`готово: ${join(dist, platformPath)}`);
}

main().catch((error) => {
  console.error(`[fetch-electron] ${error?.message ?? error}`);
  if (strict) process.exit(1);
  console.error('[fetch-electron] продолжить работу нельзя: запусти `npm run fetch:electron -- --strict` для подробностей.');
});
