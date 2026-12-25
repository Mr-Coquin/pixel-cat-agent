/**
 * Лист поз: каждая поза — строка, кадры — колонки. Так видно и набор кадров,
 * и то, как кот стоит в каждой позе (база, размер, силуэт).
 *
 * Запуск: node scripts/pose-sheet.mjs [масштаб] [позы]
 *   масштаб — сторона клетки в пикселях (по умолчанию 160)
 *   позы   — список поз через запятую, например waiting,chips
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from './png.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = join(root, 'renderer', 'assets');
const CELL = Number(process.argv[2] ?? 160);
const GAP = 6;
const only = process.argv[3]
  ? process.argv[3].split(',').map((item) => item.trim()).filter(Boolean)
  : null;

const manifest = JSON.parse(await readFile(join(assetsDir, 'manifest.json'), 'utf8'));
const poses = manifest.poses ?? {};

const entries = Object.entries(poses)
  .filter(([key]) => !only || only.includes(key))
  .filter(([, spec]) => (spec.frames ?? []).length);
const columns = Math.max(...entries.map(([, spec]) => spec.frames.length));
const width = GAP + columns * (CELL + GAP);
const height = GAP + entries.length * (CELL + GAP);
const canvas = { width, height, data: Buffer.alloc(width * height * 4) };

// фон, чтобы прозрачные кадры читались
for (let i = 3; i < canvas.data.length; i += 4) {
  canvas.data[i] = 255;
  canvas.data[i - 3] = 26;
  canvas.data[i - 2] = 27;
  canvas.data[i - 1] = 32;
}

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

for (const [index, [, spec]] of entries.entries()) {
  for (const [column, name] of spec.frames.entries()) {
    const image = decodePng(await readFile(join(assetsDir, `${name}.png`)));
    blit(image, GAP + column * (CELL + GAP), GAP + index * (CELL + GAP));
  }
}

await mkdir(join(root, 'docs'), { recursive: true });
const out = join(root, 'docs', only ? `pose-sheet-${only.join('-')}.png` : 'pose-sheet.png');
await writeFile(out, encodePng(canvas));
console.log(out);
console.log('строки сверху вниз:');
entries.forEach(([pose], index) => console.log(`  ${index + 1}. ${pose}`));
