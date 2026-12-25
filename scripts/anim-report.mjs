/**
 * Отчёт по геометрии кадров: для каждой позы показывает, насколько ровно
 * кадры стоят по базовой линии и не меняют размер.
 *
 * Кот прыгает между позами, когда содержимое кадра приходит из разных
 * источников: у одного кадра хвост выше, у другого ниже, и при переходе
 * видно, как кот «ныряет». Здесь это видно цифрами: разброс нижней границы
 * (база) и высоты содержимого.
 *
 * Запуск: node scripts/anim-report.mjs
 */
import { readFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, alphaBounds } from './png.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = join(root, 'renderer', 'assets');

const manifest = JSON.parse(await readFile(join(assetsDir, 'manifest.json'), 'utf8'));
const poses = manifest.poses ?? {};

/**
 * Содержимое кадра: рамка по альфе.
 */
const frameBounds = async (name) => {
  const image = decodePng(await readFile(join(assetsDir, `${name}.png`)));
  const bounds = alphaBounds(image);
  if (!bounds) return null;
  return {
    ...bounds,
    base: bounds.maxY,
    height: bounds.height,
    width: bounds.width,
    silhouette: silhouetteHeight(image, bounds),
  };
};

/**
 * Высота силуэта — до верха сплошной массы, а не до первого пикселя.
 *
 * Мелкие предметы над котом (конфетти, искорки) рамку вверх растягивают, и
 * кот в ней не меняется. Силуэт ищем по сплошной полосе шириной в 24 px —
 * одиночные точки сквозь неё не проходят.
 */
function silhouetteHeight(image, bounds) {
  for (let y = bounds.minY; y <= bounds.maxY; y += 1) {
    let run = 0;
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      const offset = (y * image.width + x) * 4;
      if (image.data[offset + 3] > 8) {
        run += 1;
        if (run >= 24) return bounds.maxY - y;
      } else {
        run = 0;
      }
    }
  }
  return bounds.height;
}

const rows = [];
for (const [pose, spec] of Object.entries(poses)) {
  const frames = spec.frames ?? [];
  const measures = [];
  for (const name of frames) {
    const bounds = await frameBounds(name);
    if (bounds) measures.push({ name, ...bounds });
  }
  if (!measures.length) continue;

  const bases = measures.map((item) => item.base);
  const heights = measures.map((item) => item.height);
  const widths = measures.map((item) => item.width);
  const silhouettes = measures.map((item) => item.silhouette);
  const spread = (values) => Math.max(...values) - Math.min(...values);

  rows.push({
    pose,
    count: measures.length,
    baseSpread: spread(bases),
    heightSpread: spread(heights),
    widthSpread: spread(widths),
    silhouetteSpread: spread(silhouettes),
    minHeight: Math.min(...heights),
    maxHeight: Math.max(...heights),
    minWidth: Math.min(...widths),
    maxWidth: Math.max(...widths),
    minSilhouette: Math.min(...silhouettes),
    maxSilhouette: Math.max(...silhouettes),
  });
}

const pad = (value, size) => String(value).padEnd(size);
const num = (value, size) => String(value).padStart(size);

console.log(pad('поза', 14), num('кадров', 7), num('база±', 8), num('сил±', 7), num('шир±', 7), '  высота    силуэт     ширина');
console.log('-'.repeat(80));
for (const row of rows) {
  const flag = row.baseSpread > 6 || row.silhouetteSpread > 12 ? '  ⚠ прыгает' : '';
  console.log(
    pad(row.pose, 14),
    num(row.count, 7),
    num(row.baseSpread, 8),
    num(row.silhouetteSpread, 7),
    num(row.widthSpread, 7),
    `  ${num(row.minHeight, 3)}..${num(row.maxHeight, 3)}  ${num(row.minSilhouette, 3)}..${num(row.maxSilhouette, 3)}    ${num(row.minWidth, 3)}..${num(row.maxWidth, 3)}${flag}`,
  );
}

const bad = rows.filter((row) => row.baseSpread > 6 || row.silhouetteSpread > 12);
console.log('');
console.log(bad.length ? `Неровных поз: ${bad.length} из ${rows.length}` : `Все ${rows.length} поз ровные`);
