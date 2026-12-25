/**
 * Нормализация спрайтов кота.
 *
 * Кадры приходят из разных источников: одни — постеры 320×320 с котом за
 * ноутбуком, другие — плотные кропы стоящего кота. Если просто вписать их в
 * квадрат по альфе, кот прыгает между позами: то он большой (постер), то
 * маленький (кроп), то прыгает на пиксель вверх, потому что в одном кадре
 * низом кадра оказался хвост, а в другом — лапа.
 *
 * Здесь каждый кадр приводится к общему виду: холст 320×320, содержимое
 * высотой 248 px, и — главное — тело ставится на общую линию опоры
 * (SUPPORT_LINE), а не по нижней строке альфы. Нижняя строка альфы — это
 * иногда хвост, угол ноутбука или кружка в лапе; опорой считается только
 * сплошная масса тела (лапы, корпус) шириной от трёх пикселей.
 *
 * Порядок обязателен: сначала normalize-sprites, потом make-animations,
 * потом repair-frames, потом make-costumes.
 *
 * Скрипт идемпотентен: кадр уже приведённый к общему виду остаётся
 * байт в байт тем же.
 *
 * Запуск: node scripts/normalize-sprites.mjs
 */
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng, alphaBounds, compose } from './png.mjs';
import { PROPORTIONS } from './cat-model.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'renderer', 'assets');

// пропорции — из канона модели (scripts/cat-model.mjs); здесь только
// переэкспорт под историческими именами
export const CANVAS = PROPORTIONS.canvas;
export const TARGET_HEIGHT = PROPORTIONS.contentHeight;
export const BASELINE = PROPORTIONS.baseline;
/** Линия опоры: строка, на которой стоит кот (лапы). */
export const SUPPORT_LINE = PROPORTIONS.supportLine;
/** Минимальная ширина сплошной массы, которая считается телом, а не хвостом. */
export const MIN_BODY_RUN = PROPORTIONS.minBodyRun;

/**
 * Линия опоры кадра: самая нижняя строка, где лежит сплошная масса тела.
 *
 * Одиночные пиксели (кончик хвоста, угол ноутбука) в расчёт не берутся:
 * из-за них кот на кадр-другой «зависал» над полом.
 */
export function measureSupport(image, minRun = MIN_BODY_RUN) {
  const bounds = alphaBounds(image);
  if (!bounds) return null;
  for (let y = bounds.maxY; y >= bounds.minY; y -= 1) {
    let run = 0;
    let best = 0;
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      const alpha = image.data[(y * image.width + x) * 4 + 3];
      if (alpha > 8) {
        run += 1;
        if (run > best) best = run;
      } else {
        run = 0;
      }
    }
    if (best >= minRun) return y;
  }
  return bounds.maxY;
}

/** Ширина самой длинной непрозрачной полосы в строке. */
export function rowRun(image, y) {
  let run = 0;
  let best = 0;
  for (let x = 0; x < image.width; x += 1) {
    const alpha = image.data[(y * image.width + x) * 4 + 3];
    if (alpha > 8) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return best;
}

/**
 * Опускает тело до нижней строки рамки.
 *
 * Если под телом висит одиночный пиксель (та самая «полоса» из одного
 * столбика хвоста), тело достраивается вниз: строки копируются, и опора
 * совпадает с низом кадра. Рамка при этом не меняется — высота остаётся
 * прежней, поэтому следующая нормализация не пересчитывает масштаб.
 *
 * Если снизу широкая полоса (предмет в лапе, стол), кадр не трогается:
 * там низ кадра — это предмет, а не опора.
 */
export function settleToSupport(image) {
  const bounds = alphaBounds(image);
  if (!bounds) return { image, shifted: 0 };
  const support = measureSupport(image);
  const gap = bounds.maxY - support;
  if (gap <= 0) return { image, shifted: 0 };
  if (gap > 2) return { image, shifted: 0 };
  if (rowRun(image, bounds.maxY) >= MIN_BODY_RUN) return { image, shifted: 0 };

  const snapshot = Buffer.from(image.data);
  for (let y = bounds.maxY; y > support; y -= 1) {
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) {
      const src = ((y - 1) * image.width + x) * 4;
      const dst = (y * image.width + x) * 4;
      image.data[dst] = snapshot[src];
      image.data[dst + 1] = snapshot[src + 1];
      image.data[dst + 2] = snapshot[src + 2];
      image.data[dst + 3] = snapshot[src + 3];
    }
  }
  return { image, shifted: gap };
}

async function normalize() {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.png')).sort();
  const report = [];

  for (const name of names) {
    const file = join(dir, name);
    const image = decodePng(await readFile(file));
    const bounds = alphaBounds(image);
    if (!bounds) {
      report.push({ name, from: `${image.width}x${image.height}`, to: 'пусто', scale: 1, support: null });
      continue;
    }

    const cropped = {
      width: bounds.width,
      height: bounds.height,
      data: Buffer.alloc(bounds.width * bounds.height * 4),
    };
    for (let y = 0; y < bounds.height; y += 1) {
      for (let x = 0; x < bounds.width; x += 1) {
        const src = ((bounds.minY + y) * image.width + bounds.minX + x) * 4;
        const dst = (y * bounds.width + x) * 4;
        cropped.data[dst] = image.data[src];
        cropped.data[dst + 1] = image.data[src + 1];
        cropped.data[dst + 2] = image.data[src + 2];
        cropped.data[dst + 3] = image.data[src + 3];
      }
    }

    const scale = TARGET_HEIGHT / cropped.height;
    const composed = compose(CANVAS, cropped, { scale, baseline: BASELINE, centerX: CANVAS / 2 });
    const { image: settled, shifted } = settleToSupport(composed);
    await writeFile(file, encodePng(settled));

    report.push({
      name,
      from: `${image.width}x${image.height}`,
      to: `${CANVAS}x${CANVAS}`,
      scale: Number(scale.toFixed(3)),
      support: measureSupport(settled),
      shifted,
    });
  }

  console.log('файл'.padEnd(20), 'было'.padEnd(10), 'стало'.padEnd(10), 'масштаб', 'опора');
  for (const row of report) {
    console.log(
      row.name.padEnd(20),
      row.from.padEnd(10),
      row.to.padEnd(10),
      String(row.scale).padStart(7),
      String(row.support ?? '-').padStart(5),
      row.shifted ? `  опущено на ${row.shifted}` : '',
    );
  }
  const offLine = report.filter((row) => row.support !== null && row.support !== SUPPORT_LINE);
  console.log(`\nнормализовано кадров: ${report.length}, общая высота ${TARGET_HEIGHT}px на холсте ${CANVAS}px`);
  console.log(`опора на линии ${SUPPORT_LINE}: ${report.length - offLine.length} из ${report.length}`);
  if (offLine.length) {
    console.log('не на линии опоры: ' + offLine.map((row) => `${row.name} (${row.support})`).join(', '));
  }
}

const invokedDirectly =
  process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  await normalize();
}
