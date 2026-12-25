/**
 * Собирает контрольный лист из кадров: сетка спрайтов рядом, чтобы одним
 * взглядом оценить позы и то, что кот не прыгает между кадрами.
 *
 * Запуск: node scripts/contact-sheet.mjs <папка с ассетами> <кадр> <кадр> ...
 *         node scripts/contact-sheet.mjs renderer/assets yarn_0 yarn_1
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from './png.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const [dirArg, ...frames] = process.argv.slice(2);
if (!dirArg || !frames.length) {
  console.error('использование: node scripts/contact-sheet.mjs <папка> <кадр> [<кадр> ...]');
  process.exit(1);
}

const dir = join(root, dirArg);
const CELL = 320;
const GAP = 8;
const COLUMNS = Math.min(6, frames.length);
const rows = Math.ceil(frames.length / COLUMNS);
const width = GAP + COLUMNS * (CELL + GAP);
const height = GAP + rows * (CELL + GAP);
const canvas = { width, height, data: Buffer.alloc(width * height * 4) };

/** Переносит спрайт в холст, сохраняя альфу. */
const blit = (image, offsetX, offsetY) => {
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const source = (y * image.width + x) * 4;
      const alpha = image.data[source + 3];
      if (!alpha) continue;
      const dx = offsetX + x;
      const dy = offsetY + y;
      if (dx < 0 || dy < 0 || dx >= width || dy >= height) continue;
      const target = (dy * width + dx) * 4;
      canvas.data[target] = image.data[source];
      canvas.data[target + 1] = image.data[source + 1];
      canvas.data[target + 2] = image.data[source + 2];
      canvas.data[target + 3] = alpha;
    }
  }
};

for (let index = 0; index < frames.length; index += 1) {
  const name = frames[index];
  const image = decodePng(await readFile(join(dir, `${name}.png`)));
  const column = index % COLUMNS;
  const row = Math.floor(index / COLUMNS);
  blit(image, GAP + column * (CELL + GAP), GAP + row * (CELL + GAP));
}

await mkdir(join(root, 'docs'), { recursive: true });
const out = join(root, 'docs', `contact-${basename(dir)}.png`);
await writeFile(out, encodePng(canvas));
console.log(out);
