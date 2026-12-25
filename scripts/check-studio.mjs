/**
 * Проверяет, что превью в студии действительно живые: снимает экран дважды
 * с паузой и сравнивает пиксели в прямоугольнике карточки.
 *
 * Запуск: node scripts/check-studio.mjs <скрин1.png> <скрин2.png> <x> <y> <w> <h>
 */
import { readFile } from 'node:fs/promises';
import { decodePng } from './png.mjs';

const [first, second, x, y, w, h] = process.argv.slice(2);
if (!first || !second) {
  console.error('использование: node scripts/check-studio.mjs <снимок1.png> <снимок2.png> <x> <y> <w> <h>');
  process.exit(1);
}

const a = decodePng(await readFile(first));
const b = decodePng(await readFile(second));
const rect = {
  x: Number(x),
  y: Number(y),
  w: Number(w),
  h: Number(h),
};

let changed = 0;
let total = 0;
for (let dy = 0; dy < rect.h; dy += 1) {
  for (let dx = 0; dx < rect.w; dx += 1) {
    const px = rect.x + dx;
    const py = rect.y + dy;
    if (px >= a.width || py >= a.height) continue;
    const ia = (py * a.width + px) * 4;
    const ib = (py * b.width + px) * 4;
    total += 1;
    if (
      a.data[ia] !== b.data[ib]
      || a.data[ia + 1] !== b.data[ib + 1]
      || a.data[ia + 2] !== b.data[ib + 2]
    ) {
      changed += 1;
    }
  }
}

const percent = total ? ((changed / total) * 100).toFixed(2) : '0.00';
console.log(`в области ${rect.x},${rect.y} ${rect.w}x${rect.h} изменилось ${changed} из ${total} пикселей (${percent}%)`);
if (changed === 0) {
  console.error('картинка не изменилась — превью не двигается');
  process.exit(1);
}
console.log('  ok   превью живое');
