/**
 * Канон модели кота — единственный источник правды для пайплайна ассетов.
 *
 * Здесь живёт всё, что определяет внешний вид кота:
 *
 *   - палитра проекта, включая ОДИН константный цвет основы глаз
 *     (PALETTE.eye.base) и цвета зрачка/блика для рендера (GAZE);
 *   - пропорции: холст 320×320, содержимое 248 px на общей линии опоры;
 *   - слои кадра. Кадр — это композиция: чистый кот + накладываемые слои.
 *     Каждый слой дорисовывается и перерисовывается независимо и
 *     детерминированно:
 *
 *       fabricLayer     — ткань худи приводится к канонным тонам
 *                         (квантование яркости по четырёхступенчатой рампе),
 *                         форма и складки исходника сохраняются;
 *       logoLayer/erasePrints + drawMouse — мышка-логотип стирается и
 *                         рисуется заново «в ткани»: принт повторяет свет и
 *                         тень кофты, а якорь считается один на всю позу,
 *                         поэтому между соседними кадрами логотип не ездит;
 *       eyesLayer       — основа глаз красится в один канонный цвет,
 *                         запечённые блики убираются: зрачки рисует рендер
 *                         динамически по якорям из манифеста (контракт gaze);
 *       headwearLayer   — головные уборы (заготовки костюмов, волна 2);
 *       headphonesLayer — стирание базовых наушников под головные уборы.
 *
 *   - якоря взгляда: findEyeSockets/eyeAnchor ищут глаза в кадре,
 *     measurePoseEyes собирает якорь позы (eye/eyeFrames для манифеста),
 *     refreshGazeAnchors перезаписывает секцию взгляда в манифесте по
 *     фактическим кадрам на диске.
 *
 * Порядок пайплайна не меняется: normalize → make-animations → repair-frames
 * → make-costumes. Слои применяются в dressAll (вызов из make-animations) и
 * частично в repair-frames (зеркальные кадры бега). Все операции
 * идемпотентны: повторный прогон даёт байт в байт тот же результат.
 *
 * Контракт взгляда (для renderer/app.js):
 *
 *   manifest.gaze = { pupil: '#…', highlight: '#…' } — цвета зрачка и блика;
 *   pose.eye  = { x1, y1, x2, y2, r } — центры двух глаз в координатах холста
 *               320×320 и радиус зоны глаза; якорь по умолчанию для всех
 *               кадров позы;
 *   pose.eyeFrames = { '<кадр>': { x1…r } | null } — покадровые якоря для поз
 *               с подвижной головой; кадр без записи использует pose.eye,
 *               кадр со значением null — глаза закрыты, зрачки не рисуются;
 *   если x1 === x2 и y1 === y2 — виден один глаз (профиль, подмигивание),
 *               рисуется один зрачок;
 *   у поз с закрытыми глазами поля eye нет вовсе.
 *
 * Запуск отдельно: node scripts/cat-model.mjs — прогон dressAll по всем
 * кадрам с обновлением якорей взгляда в манифесте.
 */
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng, pixelAt, setPixel } from './png.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'renderer', 'assets');

/* ------------------------------------------------------------------ */
/* пропорции                                                           */
/* ------------------------------------------------------------------ */

/**
 * Пропорции кадра. Единственный источник этих чисел: normalize-sprites и
 * repair-frames берут их отсюда и лишь переэкспортируют.
 */
export const PROPORTIONS = {
  canvas: 320,
  contentHeight: 248,
  baseline: 318,
  /** Линия опоры: строка, на которой стоит кот (лапы). */
  supportLine: 317,
  /** Минимальная ширина сплошной массы, которая считается телом, а не хвостом. */
  minBodyRun: 3,
};

/* ------------------------------------------------------------------ */
/* палитра                                                             */
/* ------------------------------------------------------------------ */

/**
 * Палитра проекта. Цвета спрайтов берутся отсюда; своих чисел в скриптах
 * не заводить.
 */
export const PALETTE = {
  fur: { r: 0xe8, g: 0x8a, b: 0x38 },
  furDark: { r: 0xa9, g: 0x55, b: 0x26 },
  furLight: { r: 0xf6, g: 0x9a, b: 0x43 },
  cream: { r: 0xf7, g: 0xf0, b: 0xe2 },
  outline: { r: 0x27, g: 0x2d, b: 0x42 },
  eye: {
    /** ЕДИНСТВЕННЫЙ цвет основы глаз: светлая основа без зрачка и блика. */
    base: { r: 0x78, g: 0xc8, b: 0x60 },
    /** Веко закрытого глаза. */
    lid: { r: 0x30, g: 0x32, b: 0x45 },
  },
  fabric: {
    /** Рампа ткани худи: от глубокой тени до светлой складки. */
    light: { r: 0x30, g: 0x34, b: 0x54 },
    base: { r: 0x2c, g: 0x30, b: 0x4e },
    shade: { r: 0x24, g: 0x28, b: 0x44 },
    deep: { r: 0x16, g: 0x1a, b: 0x37 },
    /** Бирюзовый язычок молнии. */
    placket: { r: 0x3c, g: 0x74, b: 0x8c },
    /** Светлая ниточка шнурка. */
    drawstring: { r: 0xc8, g: 0xcc, b: 0xd2 },
  },
  print: {
    /** Принт на ткани: светлое тело, розовая серединка уха, тёмный контур. */
    body: { r: 0xa6, g: 0xb4, b: 0xd6 },
    ear: { r: 0xb0, g: 0x8e, b: 0x9c },
    line: { r: 0x16, g: 0x1a, b: 0x32 },
  },
};

/** Цвета зрачка и блика для рендера (секция gaze манифеста). */
export const GAZE = {
  pupil: '#232946',
  highlight: '#f7f0e2',
};

/** Тот же цвет, но темнее в k раз. */
export const shadeOf = (color, k) => ({
  r: Math.max(0, Math.min(255, Math.round(color.r * k))),
  g: Math.max(0, Math.min(255, Math.round(color.g * k))),
  b: Math.max(0, Math.min(255, Math.round(color.b * k))),
});

const same = (pixel, color) =>
  pixel && pixel.r === color.r && pixel.g === color.g && pixel.b === color.b;

const luminance = (pixel) => 0.2126 * pixel.r + 0.7152 * pixel.g + 0.0722 * pixel.b;

/* ------------------------------------------------------------------ */
/* ткань худи: предикаты и маска                                       */
/* ------------------------------------------------------------------ */

/**
 * Светлая ткань худи: та самая, что видно на груди.
 */
export function isFabricSurface(pixel) {
  if (!pixel) return false;
  const { r, g, b } = pixel;
  if (r >= 70 || g >= 80) return false; // ноутбук, наушники, рыжий кот
  return b >= 70 && b <= 130;
}

/**
 * Ткань вместе с её тенями и контуром.
 *
 * Тот же тёмно-синий диапазон, но с более тёмным хвостом (b от 45) — иначе
 * на костюме остаются синие тени от старого худи. Чашки наушников исключены:
 * они серо-синие и похожи на светлую ткань.
 */
export function isFabricShade(pixel) {
  if (!pixel) return false;
  const { r, g, b } = pixel;
  if (r >= 70 || g >= 80) return false;
  if (b < 45 || b > 135) return false;
  if (b <= r + 10) return false; // не синеватый
  if (r > 55 && g > r && b > g + 28) return false; // чашка наушников
  return true;
}

/** Бирюзовый язычок молнии — тоже часть одежды. */
export function isPlacket(pixel) {
  if (!pixel) return false;
  const { r, g, b } = pixel;
  if (r > 85) return false;
  if (g <= r + 16) return false;
  if (b <= g + 4) return false;
  return b <= 145;
}

/**
 * Связные области пикселей, отобранных предикатом.
 */
export function blobs(image, predicate, minSize = 1) {
  const seen = new Uint8Array(image.width * image.height);
  const result = [];
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const index = y * image.width + x;
      if (seen[index]) continue;
      if (!predicate(pixelAt(image, x, y))) {
        seen[index] = 1;
        continue;
      }
      const stack = [[x, y]];
      seen[index] = 1;
      const pixels = [];
      while (stack.length) {
        const [cx, cy] = stack.pop();
        pixels.push([cx, cy]);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= image.width || ny >= image.height) continue;
          const ni = ny * image.width + nx;
          if (seen[ni]) continue;
          if (!predicate(pixelAt(image, nx, ny))) continue;
          seen[ni] = 1;
          stack.push([nx, ny]);
        }
      }
      if (pixels.length < minSize) continue;
      const xs = pixels.map(([px]) => px);
      const ys = pixels.map(([, py]) => py);
      result.push({
        pixels,
        count: pixels.length,
        minX: Math.min(...xs),
        maxX: Math.max(...xs),
        minY: Math.min(...ys),
        maxY: Math.max(...ys),
      });
    }
  }
  return result.sort((a, b) => b.count - a.count);
}

/**
 * Ткань худи и её тени — та же маска, по которой костюмы перекрашивают
 * одежду. Язычок молнии подтягивается к маске, крупные посторонние куски
 * (ноутбук, кружка) отсекаются по размеру и удалённости.
 */
export function garmentMask(image) {
  const parts = blobs(image, isFabricShade, 60);
  if (!parts.length) return null;
  const main = parts[0];
  const keep = parts.filter(
    (part, index) =>
      index === 0 ||
      (part.count >= main.count * 0.16 &&
        part.minX <= main.maxX + 26 &&
        part.maxX >= main.minX - 26 &&
        part.minY <= main.maxY + 26 &&
        part.maxY >= main.minY - 26),
  );

  const shade = new Uint8Array(image.width * image.height);
  const surface = new Uint8Array(image.width * image.height);
  const bounds = {
    minX: main.minX,
    maxX: main.maxX,
    minY: main.minY,
    maxY: main.maxY,
  };
  for (const part of keep) {
    for (const [x, y] of part.pixels) {
      shade[y * image.width + x] = 1;
      if (isFabricSurface(pixelAt(image, x, y))) surface[y * image.width + x] = 1;
    }
  }

  // язычок молнии подтягиваем к одежде, иначе остаётся бирюза
  for (let pass = 0; pass < 4; pass += 1) {
    const add = [];
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        const index = y * image.width + x;
        if (shade[index]) continue;
        if (!isPlacket(pixelAt(image, x, y))) continue;
        let near = false;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= image.width || ny >= image.height) continue;
          if (shade[ny * image.width + nx]) {
            near = true;
            break;
          }
        }
        if (near) add.push(index);
      }
    }
    if (!add.length) break;
    for (const index of add) {
      shade[index] = 1;
      surface[index] = 1;
    }
  }

  return { shade, surface, bounds };
}

/* ------------------------------------------------------------------ */
/* слой ткани: канонные тона                                           */
/* ------------------------------------------------------------------ */

/**
 * Канонная рампа ткани: четыре ступени от глубокой тени до светлой складки.
 *
 * Границы ступеней подобраны так, что каждый канонный цвет при повторном
 * квантовании попадает в свою же ступень — квантование идемпотентно.
 * Пиксели ярче светов (блик рукава) и темнее глубоких теней не трогаются:
 * это не ткань худи, а чужие детали.
 */
const FABRIC_RAMP = [
  { maxLum: 32, color: PALETTE.fabric.deep },
  { maxLum: 42, color: PALETTE.fabric.shade },
  { maxLum: 52, color: PALETTE.fabric.base },
  { maxLum: Infinity, color: PALETTE.fabric.light },
];
const FABRIC_LUM_MIN = 20;
const FABRIC_LUM_MAX = 58;

/**
 * Слой ткани: приводит ткань худи к канонным тонам.
 *
 * Форма и складки исходника сохраняются — меняется только цвет: яркость
 * каждого пикселя ткани попадает на ближайшую ступень рампы. Поэтому кофта
 * выглядит одной и той же тканью во всех кадрах и позах, а принт
 * повторяет уже канонный свет. Контур кота (b − r < 30) не квантуется,
 * чтобы кромка кофты не отличалась по тону от контура головы и лап.
 */
export function fabricLayer(image, mask = null) {
  const garment = mask ?? garmentMask(image);
  if (!garment) return { changed: 0 };
  let changed = 0;
  for (let index = 0; index < garment.shade.length; index += 1) {
    if (!garment.shade[index]) continue;
    const x = index % image.width;
    const y = (index / image.width) | 0;
    const pixel = pixelAt(image, x, y);
    if (!pixel || !isFabricShade(pixel)) continue;
    if (pixel.b - pixel.r < 30) continue; // тёмный контур — не ткань
    const lum = luminance(pixel);
    if (lum < FABRIC_LUM_MIN || lum > FABRIC_LUM_MAX) continue; // блик рукава, почти-чёрный
    const step = FABRIC_RAMP.find((entry) => lum < entry.maxLum);
    if (same(pixel, step.color)) continue;
    setPixel(image, x, y, step.color.r, step.color.g, step.color.b, pixel.a);
    changed += 1;
  }
  return { changed };
}

/* ------------------------------------------------------------------ */
/* геометрия головы: подбородок, глаза                                  */
/* ------------------------------------------------------------------ */

function isGreen(pixel) {
  if (!pixel) return false;
  const { r, g, b } = pixel;
  return g > 105 && g > r + 25 && g > b + 25;
}

export const isCream = (pixel) =>
  Boolean(pixel) && pixel.a > 0 && pixel.r > 215 && pixel.g > 195 && pixel.b > 150;

/** Шерсть кота: рыжая, включая тени и блики. */
export const isFur = (pixel) =>
  Boolean(pixel) &&
  pixel.a > 0 &&
  pixel.r > 150 &&
  pixel.g > 60 &&
  pixel.g < 205 &&
  pixel.b < 130;

/** Глаза кота: зелёные пятна в верхней части картинки. */
export function findEyes(image) {
  const found = blobs(image, isGreen, 8).filter((blob) => blob.minY < image.height * 0.75);
  if (!found.length) return null;
  const minX = Math.min(...found.map((blob) => blob.minX));
  const maxX = Math.max(...found.map((blob) => blob.maxX));
  const minY = Math.min(...found.map((blob) => blob.minY));
  const maxY = Math.max(...found.map((blob) => blob.maxY));
  return { minX, maxX, minY, maxY, midX: (minX + maxX) / 2, blobs: found };
}

/** Подбородок: низ самого большого кремового пятна — это мордочка. */
export function findChin(image) {
  const found = blobs(image, isCream, 40);
  if (!found.length) return null;
  const muzzle = found[0];
  return { x: (muzzle.minX + muzzle.maxX) / 2, y: muzzle.maxY, minX: muzzle.minX, maxX: muzzle.maxX };
}

/**
 * Опоры головы: середина мордочки и подбородок.
 */
export function findHead(image) {
  const chin = findChin(image);
  if (!chin) return null;
  const eyes = findEyes(image);
  const midX = eyes ? eyes.midX : chin.x;
  return {
    midX,
    chinY: chin.y,
    minX: Math.min(eyes ? eyes.minX : chin.minX, chin.minX),
    maxX: Math.max(eyes ? eyes.maxX : chin.maxX, chin.maxX),
    eyes,
  };
}

/* ------------------------------------------------------------------ */
/* слой глаз: единый цвет, без запечённых бликов                        */
/* ------------------------------------------------------------------ */

/** Яркое пятно блика внутри глаза (запечённый свет). */
const isGlint = (pixel) =>
  Boolean(pixel) && pixel.r > 200 && pixel.g > 200 && pixel.b > 200;

/**
 * Глаза кадра: зелёные пятна в зоне головы.
 *
 * Зона головы считается от мордочки: глаза лежат на 12–92 px выше
 * подбородка и не дальше 78 px от центра мордочки по горизонтали. Так
 * зелёная травка или клубок вне головы глазами не становятся.
 */
export function findEyeSockets(image) {
  const chin = findChin(image);
  if (!chin) return [];
  return blobs(image, isGreen, 12)
    .filter(
      (blob) =>
        blob.count >= 12 &&
        blob.count <= 400 &&
        blob.maxY < chin.y - 12 &&
        blob.minY > chin.y - 92 &&
        blob.minX > chin.x - 78 &&
        blob.maxX < chin.x + 78,
    )
    .map((blob) => ({
      ...blob,
      cx: (blob.minX + blob.maxX) / 2,
      cy: (blob.minY + blob.maxY) / 2,
    }));
}

/**
 * Складывает пятна кадра в один или два глаза.
 *
 * Радужка одного глаза часто распадается на несколько пятен: запечённый
 * блик разрезает зелёное поле. Пятна, чьи рамки идут вплотную или внахлёст
 * (зазор ≤ 12 px), — части одного глаза; из оставшихся кластеров левый и
 * правый глаз получаются сами. Если кластеров больше двух, мелкие
 * приклеиваются к ближайшему — лишних «глаз» у мордочки не бывает.
 */
export function groupEyeSockets(sockets) {
  if (!sockets.length) return [];
  const sorted = [...sockets].sort((a, b) => a.minX - b.minX || a.minY - b.minY);
  const clusters = [];
  for (const socket of sorted) {
    const near = clusters.find(
      (cluster) => socket.minX - cluster.maxX <= 12 && cluster.minX - socket.maxX <= 12,
    );
    if (near) {
      near.minX = Math.min(near.minX, socket.minX);
      near.maxX = Math.max(near.maxX, socket.maxX);
      near.minY = Math.min(near.minY, socket.minY);
      near.maxY = Math.max(near.maxY, socket.maxY);
      near.sockets.push(socket);
      continue;
    }
    clusters.push({
      minX: socket.minX,
      maxX: socket.maxX,
      minY: socket.minY,
      maxY: socket.maxY,
      sockets: [socket],
    });
  }
  while (clusters.length > 2) {
    // самый маленький кластер приклеивается к ближайшему соседу
    clusters.sort((a, b) => (b.maxX - b.minX) * (b.maxY - b.minY) - (a.maxX - a.minX) * (a.maxY - a.minY));
    const [smallest] = clusters.splice(0, 1);
    let nearest = null;
    let bestDistance = Infinity;
    for (const cluster of clusters) {
      const gap = Math.max(cluster.minX - smallest.maxX, smallest.minX - cluster.maxX, 0);
      if (gap < bestDistance) {
        bestDistance = gap;
        nearest = cluster;
      }
    }
    nearest.minX = Math.min(nearest.minX, smallest.minX);
    nearest.maxX = Math.max(nearest.maxX, smallest.maxX);
    nearest.minY = Math.min(nearest.minY, smallest.minY);
    nearest.maxY = Math.max(nearest.maxY, smallest.maxY);
  }
  return clusters.map((cluster) => ({
    x: Math.round((cluster.minX + cluster.maxX) / 2),
    y: Math.round((cluster.minY + cluster.maxY) / 2),
    w: cluster.maxX - cluster.minX + 1,
    h: cluster.maxY - cluster.minY + 1,
    minX: cluster.minX,
    maxX: cluster.maxX,
    minY: cluster.minY,
    maxY: cluster.maxY,
  }));
}

/**
 * Слой глаз: один константный цвет основы, без зрачков и бликов.
 *
 * От каждого пятна радужки заливка идёт по зелёным пикселям и запечённым
 * бликам, пока не упрётся в тёмный контур глаза — контур остаётся, по нему
 * читается форма, а зрачок поверх нарисует рендер (контракт gaze). Заливка
 * по связной области, а не по рамке: рамка с каждым прогоном захватывала
 * краевые блики, и область глаза расползалась — сборка теряла
 * идемпотентность. Кадры взгляда look_* пропускаются: направление взгляда
 * в них нарисовано в арте, и пока рендер не перешёл на динамические
 * зрачки, это запасное поведение.
 */
export function eyesLayer(image, options = {}) {
  const skip = options.skip ?? ((name) => name.startsWith('look_'));
  if (skip(options.name ?? '')) return { changed: 0, sockets: [] };
  const sockets = findEyeSockets(image);
  if (!sockets.length) return { changed: 0, sockets: [] };
  let changed = 0;
  for (const socket of sockets) {
    const minX = Math.max(0, socket.minX - 3);
    const maxX = Math.min(image.width - 1, socket.maxX + 3);
    const minY = Math.max(0, socket.minY - 3);
    const maxY = Math.min(image.height - 1, socket.maxY + 3);
    const visited = new Set(socket.pixels.map(([x, y]) => y * image.width + x));
    const stack = [...socket.pixels];
    while (stack.length) {
      const [x, y] = stack.pop();
      if (x < minX || y < minY || x > maxX || y > maxY) continue;
      const pixel = pixelAt(image, x, y);
      if (!pixel || pixel.a === 0) continue;
      if (!isGreen(pixel) && !isGlint(pixel)) continue;
      setPixel(image, x, y, PALETTE.eye.base.r, PALETTE.eye.base.g, PALETTE.eye.base.b, pixel.a);
      changed += 1;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        const key = ny * image.width + nx;
        if (visited.has(key)) continue;
        visited.add(key);
        const next = pixelAt(image, nx, ny);
        if (!next || next.a === 0) continue;
        if (!isGreen(next) && !isGlint(next)) continue;
        stack.push([nx, ny]);
      }
    }
  }
  return { changed, sockets };
}

/**
 * Якорь глаз кадра для манифеста: центры двух глаз и радиус зоны.
 *
 * Если виден один глаз (профиль, подмигивание) — x2/y2 совпадают с x1/y1.
 */
export function eyeAnchor(image, options = {}) {
  const sockets = options.sockets ?? findEyeSockets(image);
  const eyes = groupEyeSockets(sockets);
  if (!eyes.length) return null;
  const radius = (eye) => Math.max(4, Math.ceil(Math.max(eye.w, eye.h) / 2) + 2);
  if (eyes.length === 1) {
    const [eye] = eyes;
    return { x1: eye.x, y1: eye.y, x2: eye.x, y2: eye.y, r: radius(eye) };
  }
  const [left, right] = eyes;
  return {
    x1: left.x,
    y1: left.y,
    x2: right.x,
    y2: right.y,
    r: Math.max(radius(left), radius(right)),
  };
}

/**
 * Якорь позы: общий якорь для всех кадров или покадровая карта.
 *
 * Возвращает null, если глаза закрыты во всех кадрах. Якоря соседних кадров
 * сравниваются с допуском 2 px: микрофлуктуации формы пятна не должны
 * плодить покадровые записи. Если якорь в допуске у всех кадров — это
 * просто eye; если голова двигается или часть кадров моргает — eye (самый
 * частый открытый кадр) + eyeFrames с отличиями (null — кадр с закрытыми
 * глазами).
 */
export function measurePoseEyes(frames) {
  const anchors = new Map();
  for (const frame of frames) {
    anchors.set(frame.name, eyeAnchor(frame.image));
  }
  const values = [...anchors.values()].filter((value) => value);
  if (!values.length) return null;

  const keyOf = (value) => `${value.x1},${value.y1},${value.x2},${value.y2},${value.r}`;
  // якорем по умолчанию берётся самый частый ДВУХГЛАЗЫЙ кадр: у бега дальний
  // глаз в некоторых кадрах — тусклая щель в 6 px, и одноглазый якорь не
  // должен становиться позой по умолчанию
  const twoEyes = values.filter((value) => value.x1 !== value.x2 || value.y1 !== value.y2);
  const pool = twoEyes.length ? twoEyes : values;
  const counts = new Map();
  for (const value of pool) counts.set(keyOf(value), (counts.get(keyOf(value)) ?? 0) + 1);
  const [bestKey] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const eye = pool.find((value) => keyOf(value) === bestKey);

  const closeTo = (value, target) =>
    Boolean(value) &&
    Boolean(target) &&
    Math.abs(value.x1 - target.x1) <= 2 &&
    Math.abs(value.y1 - target.y1) <= 2 &&
    Math.abs(value.x2 - target.x2) <= 2 &&
    Math.abs(value.y2 - target.y2) <= 2 &&
    Math.abs(value.r - target.r) <= 2;

  const differs = [...anchors.entries()].filter(([, value]) => !closeTo(value, eye));
  if (!differs.length) return { eye };

  const eyeFrames = {};
  for (const [name, value] of differs) eyeFrames[name] = value;
  return { eye, eyeFrames };
}

/**
 * Переписывает секцию взгляда в манифесте по фактическим кадрам на диске.
 *
 * Вызывается после dressAll (make-animations) и повторно после
 * repair-frames: зеркалирование бега и пересадка waiting на общую опору
 * двигают глаза, якоря должны мериться по финальной геометрии. Прогон
 * идемпотентен: по одним и тем же кадрам получаются те же якоря.
 */
export async function refreshGazeAnchors(assetsDir = dir) {
  const manifestPath = join(assetsDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.gaze = { pupil: GAZE.pupil, highlight: GAZE.highlight };

  let poses = 0;
  let anchored = 0;
  for (const [pose, spec] of Object.entries(manifest.poses ?? {})) {
    poses += 1;
    delete spec.eye;
    delete spec.eyeFrames;
    const frames = [];
    for (const name of spec.frames ?? []) {
      try {
        frames.push({ name, image: decodePng(await readFile(join(assetsDir, `${name}.png`))) });
      } catch {
        // кадра нет на диске — пропуск: refreshGazeAnchors не должна падать
      }
    }
    if (!frames.length) continue;
    const measured = measurePoseEyes(frames);
    if (!measured) continue;
    spec.eye = measured.eye;
    if (measured.eyeFrames) spec.eyeFrames = measured.eyeFrames;
    anchored += 1;
  }

  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { poses, anchored };
}

/* ------------------------------------------------------------------ */
/* мышка-принт: силуэт, поиск, рисование                                */
/* ------------------------------------------------------------------ */

const MOUSE = 18; // размер мышки в пикселях

/**
 * Мышка: круглые ушки с розовой серединкой, глаза и хвост.
 */
function mouseAnimal(width, height) {
  const pixels = [];
  const earRadius = width * 0.2;
  const ears = [
    { x: width * 0.27, y: height * 0.22 },
    { x: width * 0.73, y: height * 0.22 },
  ];
  const body = { x: width * 0.5, y: height * 0.6, rx: width * 0.31, ry: height * 0.3 };
  const eyes = [
    { x: width * 0.37, y: height * 0.53 },
    { x: width * 0.63, y: height * 0.53 },
  ];

  const inBody = (x, y) => ((x - body.x) / body.rx) ** 2 + ((y - body.y) / body.ry) ** 2 <= 1;
  const inEar = (x, y) => ears.some((ear) => (x - ear.x) ** 2 + (y - ear.y) ** 2 <= earRadius ** 2);
  const inInnerEar = (x, y) =>
    ears.some((ear) => (x - ear.x) ** 2 + (y - ear.y) ** 2 <= (earRadius * 0.52) ** 2);

  const tail = [];
  for (let step = 0; step <= 26; step += 1) {
    const t = step / 26;
    const x = body.x + body.rx * 0.6 + t * width * 0.16;
    const y = body.y + body.ry * 0.3 - Math.sin(t * Math.PI * 0.85) * height * 0.17;
    tail.push([x, y]);
  }
  const nearTail = (x, y) => tail.some(([tx, ty]) => (x - tx) ** 2 + (y - ty) ** 2 <= 1.8);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const solid = inBody(px, py) || inEar(px, py) || nearTail(px, py);
      if (!solid) continue;

      let edge = false;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = px + dx;
        const ny = py + dy;
        if (!inBody(nx, ny) && !inEar(nx, ny) && !nearTail(nx, ny)) {
          edge = true;
          break;
        }
      }
      if (edge) {
        pixels.push({ x, y, color: 'line' });
        continue;
      }
      if (inInnerEar(px, py)) {
        pixels.push({ x, y, color: 'ear' });
        continue;
      }
      if (eyes.some((eye) => (px - eye.x) ** 2 + (py - eye.y) ** 2 <= 1.1)) {
        pixels.push({ x, y, color: 'line' });
        continue;
      }
      pixels.push({ x, y, color: 'body' });
    }
  }
  return pixels;
}

/** Пиксели принта мышки: тело, серединки ушей, контур. */
export const MOUSE_PIXELS = mouseAnimal(MOUSE, MOUSE);

/** Пиксели, которые занимает принт: по ним ищется и стирается старая мышка. */
export const MOUSE_FOOTPRINT = MOUSE_PIXELS.map(({ x, y }) => ({ x, y }));

const FOOTPRINT_MAX_X = Math.max(...MOUSE_FOOTPRINT.map((p) => p.x));
const FOOTPRINT_MAX_Y = Math.max(...MOUSE_FOOTPRINT.map((p) => p.y));

/** Пиксели светлого тела: по ним опознаётся уже нарисованный принт. */
const BODY_PIXELS = MOUSE_PIXELS.filter((p) => p.color === 'body');

/** Пиксели контура и глаз: по ним принт отличается от белого пятна ноутбука. */
const LINE_PIXELS = MOUSE_PIXELS.filter((p) => p.color === 'line');

/**
 * Пиксели серединок ушей: они розовые (#b08e9c и его тканевые тени), и по ним
 * найденный принт отличается от экрана ноутбука, у которого контур совпадает
 * с шаблоном случайно.
 */
const EAR_PIXELS = MOUSE_PIXELS.filter((p) => p.color === 'ear');

/** Розовый тон ушек принта (в тени и на свету). */
function isPrintEarTint(pixel) {
  if (!pixel || pixel.a === 0) return false;
  const { r, g, b } = pixel;
  const lum = luminance(pixel);
  return r >= 120 && r > g + 12 && b > g && lum >= 90 && lum <= 230;
}

/**
 * Порог «светлого» пикселя для поиска принта.
 *
 * Ткань худи яркостью 20..58, принт — от 140 и выше: порог 110 лежит между
 * ними, и принт находится и в тени, и на свету.
 */
const PRINT_LUM_MIN = 110;

export const PRINT_COLORS = {
  body: PALETTE.print.body,
  ear: PALETTE.print.ear,
  line: PALETTE.print.line,
};

/** Насколько темнеет принт в тени: тело ткани в складке. */
const PRINT_FLOOR = 0.78;

/**
 * Полоса яркости ткани худи — канонная, по рампе ткани.
 *
 * По ней принт повторяет свет и тень кофты: в складке мышка темнее, на
 * свету — светлее.
 */
export const FABRIC_LUM = { min: 26, max: 54 };

/**
 * Принт на светлой ткани (белая майка): тело темнее фона.
 *
 * Обычный принт светлый и на белой майке пропадает; здесь тело —
 * серо-стальное, читаемое и на белом, и в поиске по форме (яркость ≥ 110).
 */
export const PRINT_COLORS_LIGHT = {
  body: { r: 0x8e, g: 0x9c, b: 0xc2 },
  ear: { r: 0xb0, g: 0x8e, b: 0x9c },
  line: { r: 0x16, g: 0x1a, b: 0x32 },
};

/**
 * Рисует мышку в ткани.
 *
 * Тело принта берёт яркость ткани в этом месте: в складке мышка темнее, на
 * свету — светлее. Контур и серединка уха — в тёмных тонах ткани.
 *
 * Для костюмов слой параметризуется: predicate — «эта точка принадлежит
 * одежде костюма» (по умолчанию — ткань худи), lum — полоса яркости
 * ткани костюмы (по умолчанию — канон худи), colors — палитра принта
 * (PRINT_COLORS_LIGHT на светлой ткани).
 */
export function drawMouse(image, anchor, options = {}) {
  const hole = options.hole ?? null;
  const predicate =
    options.predicate ?? ((x, y) => isHoodiePixel(pixelAt(image, x, y)));
  const lumBand = options.lum ?? FABRIC_LUM;
  const colors = options.colors ?? PRINT_COLORS;
  for (const { x, y, color } of MOUSE_PIXELS) {
    const px = anchor.x + x;
    const py = anchor.y + y;
    if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue;
    const key = py * image.width + px;
    // принт не ложится на шерсть и на лицо: кот повернул голову — логотип
    // ушёл за щёку, и это выглядит как настоящая нашивка под головой
    if (!hole?.has(key) && !predicate(px, py, key)) continue;
    const pixel = pixelAt(image, px, py);
    const lum = pixel && pixel.a > 0 ? luminance(pixel) : lumBand.min;
    const t = Math.max(
      0,
      Math.min(1, (lum - lumBand.min) / Math.max(1, lumBand.max - lumBand.min)),
    );
    const k = PRINT_FLOOR + (1 - PRINT_FLOOR) * t;
    const tint = shadeOf(colors[color], k);
    setPixel(image, px, py, tint.r, tint.g, tint.b, 255);
  }
  return anchor;
}

/**
 * Тёмно-синяя ткань худи — исторический предикат (матчинг по цвету).
 */
export function isHoodie(pixel) {
  if (!pixel) return false;
  const { r, g, b } = pixel;
  if (r > g) return false; // серо-фиолетовый ноутбук
  if (r >= 70) return false; // и ноутбук светлее, чем ткань
  if (b < 175 || g > 140) return false;
  return b > r + 12;
}

/**
 * Ткань худи вместе с её глубокими тенями.
 *
 * Маска одежды отбрасывает совсем тёмные пиксели (контур силуэта), но для
 * мышки они — тоже ткань: принт должен ложиться на всю кофту, а не только
 * на её светлую середину.
 */
export function isHoodiePixel(pixel) {
  if (!pixel || pixel.a === 0) return false;
  const { r, g, b } = pixel;
  if (r > g) return false; // серо-фиолетовый ноутбук
  if (r >= 90) return false; // светлые предметы, шерсть, зубы
  if (b < 20 || b > 140) return false; // почти чёрный контур и небо
  if (r > 55 && g > r && b > g + 28) return false; // чашка наушников
  return b > r + 8;
}

/** Пиксели принта по его якорю. */
export function printFootprint(anchor, mirrored = false, width = 320) {
  const pixels = [];
  for (const { x, y } of MOUSE_FOOTPRINT) {
    pixels.push([mirrored ? width - 1 - (anchor.x + x) : anchor.x + x, anchor.y + y]);
  }
  return pixels;
}

/**
 * Пиксели всех принтов на кадре.
 *
 * Мышка на кадре может оказаться не одна: пока место принта ездило между
 * прогонами, старые мышки оставались на ткани. Перед новым принтом
 * стираются все найденные.
 */
export function printPixels(print, width = 320) {
  if (!print) return [];
  const anchors = print.all?.length ? print.all : [print.anchor];
  const pixels = [];
  for (const anchor of anchors) {
    for (const [x, y] of printFootprint(anchor, false, width)) pixels.push([x, y]);
  }
  return pixels;
}

/**
 * Ищет уже нарисованный принт мышки.
 *
 * Тело принта — самое светлое пятно на груди: его яркость известна, а форма
 * фиксирована. Поэтому ищем кластеры светлых пикселей и перебираем сдвиги
 * шаблона: подходит тот, у которого тело мышки целиком светлое.
 */
export function findPrint(image) {
  const bright = blobs(image, (pixel) => pixel && pixel.a > 0 && luminance(pixel) >= PRINT_LUM_MIN, 12);
  if (!bright.length) return null;

  const candidates = new Set();
  for (const cluster of bright) {
    if (cluster.count > 600) continue;
    for (const [cx, cy] of cluster.pixels) {
      for (const { x, y } of BODY_PIXELS) {
        const ax = cx - x;
        const ay = cy - y;
        if (ax < -4 || ay < -4 || ax > image.width + 4 || ay > image.height + 4) continue;
        candidates.add(`${ax},${ay}`);
      }
    }
  }

  const matches = [];
  for (const key of candidates) {
    const [ax, ay] = key.split(',').map(Number);
    let score = 0;
    let legacy = 0;
    for (const { x, y } of BODY_PIXELS) {
      const pixel = pixelAt(image, ax + x, ay + y);
      if (pixel && pixel.a > 0 && luminance(pixel) >= PRINT_LUM_MIN) score += 1;
      if (same(pixel, LEGACY.body)) legacy += 1;
    }
    // контур и глаза должны быть тёмными: иначе под шаблон подходит любое
    // белое пятно — например экран ноутбука
    let contour = 0;
    for (const { x, y } of LINE_PIXELS) {
      const pixel = pixelAt(image, ax + x, ay + y);
      if (pixel && pixel.a > 0 && luminance(pixel) < 110) contour += 1;
    }
    if (contour < LINE_PIXELS.length * 0.6) continue;
    if (score < BODY_PIXELS.length * 0.85) continue;
    // Настоящий принт всегда с розовыми серединками ушей; без них совпадение —
    // чужое светлое пятно (экран ноутбука). Штраф меньше неполного принта
    // (≥78 тела), поэтому заслоняет только полностью «глухие» совпадения.
    let earPink = 0;
    for (const { x, y } of EAR_PIXELS) {
      if (isPrintEarTint(pixelAt(image, ax + x, ay + y))) earPink += 1;
    }
    if (earPink < 4) score -= 30;
    matches.push({ x: ax, y: ay, score, legacy });
  }
  if (!matches.length) return null;
  matches.sort((a, b) => b.score - a.score);

  // Совпадения рядом — это одна и та же мышка, найденная со сдвигом: из них
  // остаётся лучшее.
  const places = [];
  for (const match of matches) {
    const near = places.find(
      (place) => Math.abs(place.x - match.x) <= 4 && Math.abs(place.y - match.y) <= 4,
    );
    if (near) {
      if (match.score > near.score) Object.assign(near, match);
      continue;
    }
    places.push({ ...match });
  }

  const best = places[0];
  // Лишние мышки принимаются только при почти точном совпадении с шаблоном:
  // иначе под него может попасть что-то ещё на картинке.
  const all = places
    .filter((place) => place.score >= BODY_PIXELS.length * 0.95)
    .map((place) => ({ x: place.x, y: place.y }));
  // белое тело — это прежняя наклейка, а не принт: её надо перенести
  const isLegacy = best.legacy >= BODY_PIXELS.length * 0.8;
  return { anchor: { x: best.x, y: best.y }, score: best.score, legacy: isLegacy, all };
}

/* ------------------------------------------------------------------ */
/* старая метка: поиск и закрашивание                                  */
/* ------------------------------------------------------------------ */

/** Цвета прежней наклейки: белое тело, розовые ушки, тёмный контур. */
const LEGACY = {
  body: { r: 0xf2, g: 0xf5, b: 0xfa },
  pink: { r: 0xe8, g: 0xa8, b: 0xa8 },
  line: { r: 0x27, g: 0x2d, b: 0x42 },
};
const LEGACY_PALETTE = [LEGACY.body, LEGACY.pink, LEGACY.line];
const inLegacyPalette = (pixel) => LEGACY_PALETTE.some((color) => same(pixel, color));

/**
 * Ищет прежнюю белую наклейку.
 *
 * Она нарисована точно известными цветами, поэтому ищется по ним: сначала
 * белое тело, потом всё, что с ним соседствует из палитры метки.
 */
export function findMark(image) {
  const white = blobs(image, (pixel) => same(pixel, LEGACY.body), 30);
  if (!white.length) return null;
  const body = white[0];

  // метка — связная область: тело, ушки и контур вокруг
  const pixels = [];
  const seen = new Set();
  const stack = [...body.pixels];
  while (stack.length) {
    const [x, y] = stack.pop();
    const key = y * image.width + x;
    if (seen.has(key)) continue;
    seen.add(key);
    const pixel = pixelAt(image, x, y);
    if (!inLegacyPalette(pixel)) continue;
    pixels.push([x, y]);
    for (const [dx, dy] of [
      [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1],
    ]) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= image.width || ny >= image.height) continue;
      stack.push([nx, ny]);
    }
  }
  if (!pixels.length) return null;
  const xs = pixels.map(([px]) => px);
  const ys = pixels.map(([, py]) => py);
  return {
    pixels,
    x: Math.min(...xs),
    y: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  };
}

/**
 * Заливает пиксели старой метки тканью.
 */
export function eraseMark(image, mask, mark) {
  const hole = new Set(mark.pixels.map(([x, y]) => y * image.width + x));
  return repairFabric(image, mask, hole);
}

/* ------------------------------------------------------------------ */
/* починка ткани                                                       */
/* ------------------------------------------------------------------ */

/**
 * Восстанавливает ткань в местах, где была метка или принт.
 *
 * Цвет берётся интерполяцией между ближайшими пикселями ткани слева и
 * справа (по строке), а если их нет — по соседней строке. Складки и блики
 * продолжаются ровно, поэтому пятна от старой метки не остаётся.
 */
export function repairFabric(image, mask, hole) {
  if (!hole || !hole.size) return 0;

  const isHole = (x, y) => hole.has(y * image.width + x);
  // Ткань ищется по самому пикселю, а не по маске одежды. Маска считается по
  // всей картинке и меняется от того, лежит ли на ней принт: принт вырезает
  // ткань, и починка под принтом от прогона к прогону давала разный цвет —
  // сборка переставала быть повторяемой.
  const isFabric = (x, y) =>
    x >= 0 && y >= 0 && x < image.width && y < image.height && isHoodiePixel(pixelAt(image, x, y));

  /** Ближайший пиксель ткани в строке: слева (−1) или справа (+1). */
  const neighbour = (x, y, step) => {
    for (let distance = 1; distance < 80; distance += 1) {
      const nx = x + step * distance;
      if (nx < 0 || nx >= image.width) return null;
      if (isHole(nx, y) || !isFabric(nx, y)) continue;
      return { x: nx, color: pixelAt(image, nx, y) };
    }
    return null;
  };

  const rows = [...new Set([...hole].map((key) => Math.floor(key / image.width)))].sort((a, b) => a - b);

  for (const y of rows) {
    const keys = [...hole].filter((key) => Math.floor(key / image.width) === y);
    const xs = keys.map((key) => key % image.width).sort((a, b) => a - b);
    for (const x of xs) {
      const left = neighbour(x, y, -1);
      const right = neighbour(x, y, 1);
      let color = null;
      if (left && right) {
        const span = right.x - left.x;
        const t = span > 0 ? (x - left.x) / span : 0;
        color = {
          r: Math.round(left.color.r + (right.color.r - left.color.r) * t),
          g: Math.round(left.color.g + (right.color.g - left.color.g) * t),
          b: Math.round(left.color.b + (right.color.b - left.color.b) * t),
          a: 255,
        };
      } else if (left) {
        color = { ...left.color };
      } else if (right) {
        color = { ...right.color };
      }
      if (!color) {
        // ткани рядом нет — значит метка висела в воздухе: её место
        // становится пустым, как и было до метки
        setPixel(image, x, y, 0, 0, 0, 0);
        continue;
      }
      setPixel(image, x, y, color.r, color.g, color.b, color.a ?? 255);
    }
  }
  return hole.size;
}

/* ------------------------------------------------------------------ */
/* слой принта: стирание старого                                        */
/* ------------------------------------------------------------------ */

/**
 * Тело принта в кадре: светлый сине-серый (#a6b4d6 и тинты).
 *
 * Оттенок отличается от всего, что legitimately светло на груди: шнурки
 * серые (b−g ≈ 10), крем и майка теплее (b < g), шерсть и блики — оранжевые.
 */
const isPrintBodyTint = (pixel) =>
  Boolean(pixel) &&
  pixel.a > 0 &&
  pixel.r >= 110 &&
  pixel.r < pixel.g &&
  pixel.b >= pixel.g + 20 &&
  pixel.b > 150 &&
  luminance(pixel) >= 130;

/**
 * Призраки принта: недоицывежденные остатки прежних мышек.
 *
 * Полный принт ищется формой (findPrint), но если от мышки осталось меньше
 * 85 % тела, findPrint её не видит — и призрак переживает любое число
 * пересборок (look_112_5 носил такой огрызок несколько волн). Здесь
 * собираются пятна цвета тела принта, целиком укладывающиеся в ОДИН
 * след мышки и окружённые тканью, — от них кадр зачищается за один прогон.
 */
function findGhostPrints(image) {
  const ghosts = [];
  for (const blob of blobs(image, isPrintBodyTint, 20)) {
    if (blob.count > 400) continue;
    if (blob.maxX - blob.minX > 22 || blob.maxY - blob.minY > 22) continue;

    // якорь-кандидат: пиксель пятна минус каждый пиксель тела шаблона
    const tried = new Set();
    let best = null;
    let bestScore = -Infinity;
    for (const [bx, by] of blob.pixels) {
      for (const { x, y } of BODY_PIXELS) {
        const ax = bx - x;
        const ay = by - y;
        const key = `${ax},${ay}`;
        if (tried.has(key)) continue;
        tried.add(key);
        const footprint = new Set(
          MOUSE_FOOTPRINT.map(({ x: fx, y: fy }) => (ay + fy) * image.width + (ax + fx)),
        );
        let inside = 0;
        for (const [px, py] of blob.pixels) {
          if (footprint.has(py * image.width + px)) inside += 1;
        }
        if (inside < blob.count * 0.7) continue;
        // призрак лежит на ткани: след окружён кофтой, а не лапой или предметом
        let ring = 0;
        let ringFabric = 0;
        for (const { x: fx, y: fy } of MOUSE_FOOTPRINT) {
          for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
            const nx = ax + fx + dx;
            const ny = ay + fy + dy;
            if (nx < 0 || ny < 0 || nx >= image.width || ny >= image.height) continue;
            const pixel = pixelAt(image, nx, ny);
            if (!pixel || pixel.a === 0) continue;
            ring += 1;
            if (isHoodiePixel(pixel)) ringFabric += 1;
          }
        }
        if (ring > 0 && ringFabric < ring * 0.5) continue;
        // двусторонняя проверка формы: сколько позиций тела шаблона
        // здесь реально светлые. Без неё обрезок тела живого принта
        // (суб-блоб, нарезанный контуром) совпадает со СДВИНУТЫМ
        // следом, а посторонние светлые детали у лап — вообще с любым
        let bodyBright = 0;
        for (const { x: fx, y: fy } of BODY_PIXELS) {
          if (isPrintBodyTint(pixelAt(image, ax + fx, ay + fy))) bodyBright += 1;
        }
        if (bodyBright < BODY_PIXELS.length * 0.4) continue;
        const score = inside * 1000 + bodyBright;
        if (score > bestScore) {
          bestScore = score;
          best = { x: ax, y: ay };
        }
      }
    }
    if (best) ghosts.push(best);
  }
  return ghosts;
}

/**
 * Стирает старую наклейку и прежние принты, зашивает ткань.
 *
 * Возвращает дыру (пиксели, где была старая мышка) и найденные принты.
 * Якорь нового принта рисуется отдельно: он согласуется по всей позе
 * (poseAnchors), а не по одному кадру.
 */
export function erasePrints(image, options = {}) {
  const legacy = options.legacy ?? findMark(image);
  const print = options.print ?? findPrint(image);

  const hole = new Set();
  if (legacy) for (const [x, y] of legacy.pixels) hole.add(y * image.width + x);
  if (print) for (const [x, y] of printPixels(print, image.width)) hole.add(y * image.width + x);

  // призраки: пятна тела принта, целиком в одном следе мышки, зачищаются
  // целиком — тем же следом, что и полноценный принт. Призрак рядом с
  // найденным принтом — это сам принт, нарезанный контуром на части
  for (const ghost of findGhostPrints(image)) {
    if (
      print &&
      Math.abs(ghost.x - print.anchor.x) <= 12 &&
      Math.abs(ghost.y - print.anchor.y) <= 12
    ) {
      continue;
    }
    for (const { x, y } of MOUSE_FOOTPRINT) {
      const px = ghost.x + x;
      const py = ghost.y + y;
      if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue;
      hole.add(py * image.width + px);
    }
  }

  if (!hole.size) return { hole, legacy, print };
  repairFabric(image, null, hole);
  // зашитое место — тоже ткань: цвет приводится к канонной рампе, иначе
  // интерполяция между складками оставляла бы неканонные полутона
  fabricLayer(image, null);
  return { hole, legacy, print };
}

/* ------------------------------------------------------------------ */
/* где ставить принт                                                   */
/* ------------------------------------------------------------------ */

/** Светлая вертикальная ниточка — шнурок худи. */
const isDrawstring = (pixel) =>
  Boolean(pixel) &&
  pixel.a > 0 &&
  pixel.r > 110 &&
  pixel.r < 235 &&
  Math.abs(pixel.r - pixel.g) < 26 &&
  Math.abs(pixel.g - pixel.b) < 30 &&
  pixel.b >= pixel.r - 6;

/**
 * Шнурки худи: две вертикальные ниточки на груди.
 *
 * Они нарисованы на одежде, а не на голове, поэтому не двигаются, когда кот
 * поворачивает голову. По ним и считается место принта.
 */
export function findDrawstrings(image) {
  const columns = new Map();
  for (let x = 80; x < 260; x += 1) {
    let run = 0;
    let best = 0;
    let bestY = 0;
    let start = 0;
    for (let y = 180; y < 310; y += 1) {
      if (isDrawstring(pixelAt(image, x, y))) {
        if (!run) start = y;
        run += 1;
        if (run > best) {
          best = run;
          bestY = start;
        }
      } else {
        run = 0;
      }
    }
    if (best >= 12) columns.set(x, { len: best, y0: bestY });
  }

  const groups = [];
  for (const x of [...columns.keys()].sort((a, b) => a - b)) {
    const last = groups[groups.length - 1];
    const column = columns.get(x);
    if (last && x - last.maxX <= 2) {
      last.maxX = x;
      last.len = Math.max(last.len, column.len);
      last.y0 = Math.min(last.y0, column.y0);
    } else {
      groups.push({ minX: x, maxX: x, len: column.len, y0: column.y0 });
    }
  }

  // шнурок — тонкая ниточка: широкие светлые пятна не подходят
  const threads = groups.filter((group) => group.maxX - group.minX <= 5 && group.len >= 14);

  let best = null;
  let bestScore = -Infinity;
  for (let i = 0; i < threads.length; i += 1) {
    for (let j = i + 1; j < threads.length; j += 1) {
      const gap = threads[j].minX - threads[i].maxX;
      if (gap < 16 || gap > 44) continue;
      const score = Math.min(threads[i].len, threads[j].len) * 10 - Math.abs(gap - 28);
      if (score > bestScore) {
        bestScore = score;
        best = [threads[i], threads[j]];
      }
    }
  }
  return best;
}

/**
 * Принт должен лежать на кофте.
 *
 * Допускается, что часть принта закрывает морда кота: кот повернул голову —
 * и логотип ушёл за щёку. Это как настоящий логотип на груди под головой.
 */
export function spotIsFabric(image, anchor) {
  return fabricCover(image, anchor) >= MOUSE_FOOTPRINT.length * 0.9;
}

/** Сколько пикселей принта попадает на ткань. */
export function fabricCover(image, anchor) {
  if (!image) return 0;
  let good = 0;
  for (const { x, y } of MOUSE_FOOTPRINT) {
    const px = anchor.x + x;
    const py = anchor.y + y;
    if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue;
    if (isHoodiePixel(pixelAt(image, px, py))) good += 1;
  }
  return good;
}

/**
 * Место по шнуркам худи: правее правого шнурка, на уровне его начала.
 *
 * Шнурки нарисованы на одежде, поэтому место от них не зависит от поворота
 * головы. Возвращает null, если шнурков не видно.
 */
export function findStringsSpot(image) {
  const threads = findDrawstrings(image);
  if (!threads) return null;
  const [left, right] = threads;
  return { x: right.maxX + 29, y: Math.min(left.y0, right.y0) - 28, source: 'strings' };
}

/**
 * Ищет место для принта.
 *
 * Сначала — по шнуркам худи: мышка встаёт правее правого шнурка, на уровне
 * его начала. Если шнурков не видно (кот сидит, пьёт кофе, прыгает) —
 * берётся точка от головы: правее центра лица, на уровне подбородка.
 */
export function findLogoSpot(image, mask) {
  const threads = findDrawstrings(image);
  if (threads) {
    const [left, right] = threads;
    const anchor = { x: right.maxX + 29, y: Math.min(left.y0, right.y0) - 28, source: 'strings' };
    if (spotIsFabric(image, anchor)) return anchor;
  }

  const head = findHead(image);
  if (!head) return null;
  const anchor = { x: Math.round(head.midX) + 46, y: head.chinY - 2, source: 'head' };
  if (spotIsFabric(image, anchor)) return anchor;

  // Кофта может быть узкой — в прыжке видно только плечо. Тогда ищем самое
  // тканевое место рядом: принт ляжет на край кофты, и часть его уйдёт за
  // контур кота, как настоящая нашивка под рукой.
  const bounds = maskBounds(mask);
  const minX = Math.max(0, Math.min(head.minX - 60, bounds.minX - 12));
  const maxX = Math.min(
    image.width - 1 - FOOTPRINT_MAX_X,
    Math.max(head.maxX + 80, bounds.maxX + 12),
  );
  const minY = Math.max(0, Math.min(head.chinY - 60, bounds.minY - 12));
  const maxY = Math.min(
    image.height - 1 - FOOTPRINT_MAX_Y,
    Math.max(head.chinY + 46, bounds.maxY + 12),
  );

  let best = null;
  let bestScore = -Infinity;
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const candidate = { x, y };
      const cover = fabricCover(image, candidate);
      if (!cover) continue;
      const distance = (x - anchor.x) ** 2 + (y - anchor.y) ** 2;
      const score = cover * 1000 - distance;
      if (score > bestScore) {
        bestScore = score;
        best = { ...candidate, source: 'cover' };
      }
    }
  }
  return best;
}

/** Габариты одежды в кадре. */
function maskBounds(mask) {
  if (!mask) return { minX: 0, maxX: 319, minY: 0, maxY: 319 };
  let minX = 320;
  let minY = 320;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < 320; y += 1) {
    for (let x = 0; x < 320; x += 1) {
      if (!mask.shade[y * 320 + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return { minX: 0, maxX: 319, minY: 0, maxY: 319 };
  return { minX, minY, maxX, maxY };
}

/* ------------------------------------------------------------------ */
/* якоря принта по позам                                               */
/* ------------------------------------------------------------------ */

/** Имя позы: кадры одной позы называются одинаково с номером в конце. */
export function poseKey(name) {
  const stem = name.replace(/\.png$/, '');
  const match = stem.match(/^(.*)_(\d+(?:_\d+)*)$/);
  return match ? match[1] : stem;
}

/**
 * Происхождение переходных кадров: make-animations собирает их копиями поз
 * (makeTransitions). Копия носит логотип там же, где оригинал — иначе на
 * стыке «сон → просыпается» мышка прыгает. Таблицу держит канон: если
 * makeTransitions меняет источник перехода, обновить и её.
 */
export const TRANSITION_SOURCES = {
  'lie-down_0.png': 'idle_0.png',
  'lie-down_1.png': 'sleep_0.png',
  'wake_0.png': 'sleep_0.png',
  'wake_1.png': 'yawn_1.png',
  'wake_2.png': 'stretch_0.png',
  'brake_0.png': 'running-right_7.png',
};

/**
 * Общее место для кадров одной позы.
 *
 * Мышка стоит на одежде, а одежда между кадрами одной позы не двигается —
 * двигаются голова и лапы. Поэтому место принта согласуется по всей позе:
 *
 *   1. если у половины кадров место по шнуркам совпало (кластер в 4 px) —
 *      оно и берётся: шнурки нарисованы на кофте и не зависят от головы;
 *   2. иначе в «грудной» рамке (кандидаты кадров ± 20 px) ищется точка с
 *      максимальным МИНИМАЛЬНЫМ покрытием тканью по всем кадрам позы:
 *      логотип целиком виден в каждом кадре и не прыгает между соседними
 *      (раньше в беге и прыжке место искалось в каждом кадре отдельно и
 *      разъезжалось на полкадра); при равном покрытии выигрывает точка с
 *      большей суммой и ближе к медианному кандидату — это грудь, а не
 *      спина или рукав;
 *   3. кадру, где общее место почти не видно (голова закрыла грудь),
 *      разрешается своё — как настоящая нашивка, ушедшая за щёку.
 */
export function poseAnchors(frames, options = {}) {
  // покрытие точки тканью: у костюмов своя маска принта, у базы — худи
  const cover = options.cover ?? ((frame, anchor) => fabricCover(frame.image, anchor));

  // только нумерованные кадры позы: файлы без номера (base.png, review.png) —
  // старые версии той же позы с другим кадрированием
  const numbered = frames.filter((frame) => /_\d+\.png$/.test(frame.name));
  const group = numbered.length ? numbered : frames;
  if (!group.length) return null;

  // 1. кластер совпавших мест по шнуркам (в пределах 4 px). Шнурки —
  // самая устойчивая опора, но и они обязаны стоять на ткани: у поз с
  // предметом у груди (чипсы) место по шнуркам прячется за пакетом, и
  // тогда работает общий поиск
  const clusters = [];
  for (const spot of group.map((frame) => frame.strings).filter(Boolean)) {
    const near = clusters.find((c) => Math.abs(c.x - spot.x) <= 4 && Math.abs(c.y - spot.y) <= 4);
    if (near) {
      near.count += 1;
      continue;
    }
    clusters.push({ x: spot.x, y: spot.y, count: 1 });
  }
  clusters.sort((a, b) => b.count - a.count);
  if (clusters.length && clusters[0].count >= 2 && clusters[0].count >= group.length * 0.5) {
    let worst = Infinity;
    for (const frame of group) {
      worst = Math.min(worst, cover(frame, clusters[0]));
    }
    if (worst >= MOUSE_FOOTPRINT.length * 0.9) {
      return { anchor: { x: clusters[0].x, y: clusters[0].y, source: 'strings' }, perPose: true };
    }
  }

  // 2. в грудной рамке — точка с максимальным минимальным покрытием
  const candidates = group.map((frame) => frame.candidate).filter(Boolean);
  if (!candidates.length) return null;
  const xs = candidates.map((spot) => spot.x);
  const ys = candidates.map((spot) => spot.y);
  const sorted = (values) => [...values].sort((a, b) => a - b);
  const median = (values) => {
    const list = sorted(values);
    const mid = list.length >> 1;
    return list.length % 2 ? list[mid] : Math.round((list[mid - 1] + list[mid]) / 2);
  };
  const medX = median(xs);
  const medY = median(ys);
  const minX = Math.max(0, Math.min(...xs) - 20);
  const maxX = Math.min(319, Math.max(...xs) + 20);
  const minY = Math.max(0, Math.min(...ys) - 20);
  const maxY = Math.min(319, Math.max(...ys) + 20);

  let best = null;
  let bestScore = -Infinity;
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      let min = Infinity;
      let sum = 0;
      for (const frame of group) {
        const hits = cover(frame, { x, y });
        if (hits < min) min = hits;
        sum += hits;
      }
      const distance = (x - medX) ** 2 + (y - medY) ** 2;
      const score = min * 1e9 + sum * 1e3 - distance;
      if (score > bestScore) {
        bestScore = score;
        best = { x, y, min };
      }
    }
  }
  if (!best) return null;
  return { anchor: { x: best.x, y: best.y, source: 'pose' }, perPose: true, minCover: best.min };
}

/** Место одиночного кадра (позы из одного кадра). */
export function frameAnchor(frame) {
  return frame.candidate ?? frame.strings ?? null;
}

/* ------------------------------------------------------------------ */
/* сборка слоями (пайплайн)                                            */
/* ------------------------------------------------------------------ */

/**
 * Перерисовывает кофту и рисует мышку в ткани, красит глаза в канон.
 *
 * Порядок слоёв в кадре:
 *
 *   1. fabricLayer — ткань к канонным тонам (по ней считается свет принта);
 *   2. erasePrints — старая наклейка и прежние принты стираются, ткань
 *      сшивается и снова канонизируется;
 *   3. якорь по позе (poseAnchors) и drawMouse — принт в ткани;
 *   4. eyesLayer — единый цвет основы глаз.
 *
 * running-left_* пропускаются: их собирает repair-frames зеркалированием.
 * Кадры look_* одеваются, но глазами не трогаются (запасной взгляд).
 */
export async function dressAll(dirPath = dir) {
  const names = (await readdir(dirPath)).filter((name) => name.endsWith('.png')).sort();
  const frames = [];

  for (const name of names) {
    if (name.startsWith('running-left')) continue;
    const image = decodePng(await readFile(join(dirPath, name)));
    frames.push({ name, image });
  }

  for (const frame of frames) {
    fabricLayer(frame.image);
  }

  for (const frame of frames) {
    const { hole, legacy, print } = erasePrints(frame.image);
    frame.hole = hole;
    frame.legacy = legacy;
    frame.print = print;
    frame.mask = garmentMask(frame.image);
    if (frame.mask && hole.size) {
      // починенное место — тоже ткань: иначе принт не найдёт себе места
      for (const key of hole) {
        frame.mask.shade[key] = 1;
        frame.mask.surface[key] = 1;
      }
    }
    frame.strings = findStringsSpot(frame.image);
    frame.candidate =
      frame.print && !frame.print.legacy
        ? frame.print.anchor
        : findLogoSpot(frame.image, frame.mask) ?? frame.print?.anchor ?? null;
  }

  const groups = new Map();
  for (const frame of frames) {
    const key = poseKey(frame.name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(frame);
  }

  // Классы одинакового арта: переходные кадры — копии поз (wake_0 — копия
  // sleep_0, brake_0 — копия running-right_7). Копия обязана носить
  // логотип там же, где оригинал, иначе на стыке «сон → просыпается» мышка
  // прыгает. Арт копии и оригинала совпадает до старых принтов: у прежних
  // сборок якоря разъезжались на пиксель, поэтому классы, связанные
  // таблицей TRANSITION_SOURCES, объединяются явно. Якорь классу даёт
  // самая большая поза, в которую входит его арт (при равенстве — первая
  // по алфавиту): у сна три кадра, у перехода «просыпается» такие же
  // пиксели только в одном.
  const { createHash } = await import('node:crypto');
  const classByFrame = new Map(); // frame → class id
  const classFrames = new Map(); // class id → [frame]
  for (const frame of frames) {
    const hash = createHash('sha256').update(frame.image.data).digest('hex');
    if (!classFrames.has(hash)) classFrames.set(hash, []);
    classFrames.get(hash).push(frame);
    classByFrame.set(frame, hash);
  }
  for (const [copy, source] of Object.entries(TRANSITION_SOURCES)) {
    const copyFrame = frames.find((frame) => frame.name === copy);
    const sourceFrame = frames.find((frame) => frame.name === source);
    if (!copyFrame || !sourceFrame) continue;
    const from = classByFrame.get(copyFrame);
    const into = classByFrame.get(sourceFrame);
    if (from === into) continue;
    for (const frame of classFrames.get(from)) classByFrame.set(frame, into);
    classFrames.set(into, [...classFrames.get(into), ...classFrames.get(from)]);
    classFrames.delete(from);
  }

  const ownerGroup = new Map(); // class id → pose key
  for (const [, list] of classFrames) {
    let owner = null;
    for (const frame of list) {
      const key = poseKey(frame.name);
      const group = groups.get(key);
      if (!group) continue;
      const better =
        !owner ||
        group.length > groups.get(owner).length ||
        (group.length === groups.get(owner).length && key < owner);
      if (better) owner = key;
    }
    if (owner) ownerGroup.set(classByFrame.get(list[0]), owner);
  }

  const groupAnchors = new Map(); // pose key → anchor
  const anchors = new Map(); // frame → anchor
  for (const [, list] of classFrames) {
    const owner = ownerGroup.get(classByFrame.get(list[0]));
    if (!owner) continue;
    if (!groupAnchors.has(owner)) {
      const pose = poseAnchors(groups.get(owner));
      groupAnchors.set(owner, pose ? pose.anchor : null);
    }
    const anchor = groupAnchors.get(owner);
    if (!anchor) continue;
    for (const frame of list) anchors.set(frame, anchor);
  }

  const stamped = [];
  const skipped = [];
  for (const frame of frames) {
    let anchor = anchors.get(frame) ?? frameAnchor(frame);
    // общее место может почти не видно в этом кадре (голова закрыла
    // грудь) — тогда у кадра своё, как настоящая нашивка за щёкой.
    // Порог низкий: лучше логотип, ушедший за щёку (как у живого кота),
    // чем прыгающий между соседними кадрами
    if (
      anchor &&
      fabricCover(frame.image, anchor) < MOUSE_FOOTPRINT.length * 0.1 &&
      frame.candidate &&
      spotIsFabric(frame.image, frame.candidate)
    ) {
      anchor = frame.candidate;
    }
    frame.anchor = anchor;
    if (!anchor) {
      skipped.push(frame.name);
      continue;
    }
    drawMouse(frame.image, anchor, { mask: frame.mask, hole: frame.hole });
    const { changed } = eyesLayer(frame.image, { name: frame.name });
    frame.eyesChanged = changed;
    await writeFile(join(dirPath, frame.name), encodePng(frame.image));
    stamped.push({ name: frame.name, spot: anchor });
  }
  return { stamped, skipped };
}

/* ------------------------------------------------------------------ */
/* наушники и головные уборы (заготовки волны 2)                        */
/* ------------------------------------------------------------------ */

/**
 * Чашка наушников: серо-синяя (#3e416c и родственные), холоднее ткани.
 *
 * Диапазон выверен по реальным кадрам: прежняя версия (g>70) не ловила
 * настоящие чашки — у них g около 65, и стирание молчало.
 */
export const isEarCup = (pixel) =>
  Boolean(pixel) &&
  pixel.a > 0 &&
  pixel.r >= 50 &&
  pixel.r <= 85 &&
  pixel.g >= pixel.r &&
  pixel.b >= pixel.g + 22 &&
  pixel.b <= 145;

/**
 * Дуга наушников: фиолетовая, почти без зелёного канала.
 *
 * Оттенки дуги (#230000..#6d0178) — единственный «фиолетовый» элемент
 * кота; тень под котом того же семейства, но живёт ниже головы.
 */
export const isHeadband = (pixel) =>
  Boolean(pixel) && pixel.a > 0 && pixel.g <= 8 && pixel.r >= 30 && pixel.r <= 130;

/**
 * Зоны чашек наушников базового кадра: полоса от макушки.
 *
 * Чашки висят по бокам головы, между макушкой и подбородком; в кадрах с
 * закрытыми глазами (сон, зевок) или повёрнутой головой зоны по глазам и
 * подбородку их не достают. Полоса capTop-10..capTop+130 накрывает чашки
 * во всех позах и не задевает тёмные складки ткани на лапах ниже.
 */
export function findCupZones(image, top) {
  const head = findHead(image);
  if (!head || top === null || top === undefined) return [];
  return blobs(image, isEarCup, 40).filter(
    (blob) =>
      blob.minY >= top - 10 &&
      blob.maxY <= top + 130 &&
      blob.minX < head.maxX + 60 &&
      blob.maxX > head.minX - 60,
  );
}

/**
 * Стирает базовые наушники — для костюмов.
 *
 * Чашки по бокам головы закрашиваются ближайшей шерстью, тёмный кант
 * вокруг них — тоже. С options.arc дуга над ушами убирается тоже:
 * пиксель дуги, зажатый шерстью слева и справа, становится шерстью,
 * висящий в воздухе — прозрачным. С options.zones чашки стираются
 * ровно там, где они были на базовом кадре (findCupZones): костюм кота
 * не двигает, а перекрашенная ткань и зелёная куртка sport сбивают
 * детекторы глаз, по которым зона считалась бы на месте. База кота
 * наушники носит: слой вызывается только сборкой костюмов.
 *
 * Дуга убирается до расчёта опор головы (иначе шапки садятся по дуге,
 * выше черепа), чашки — после перекраски ткани (тёмные складки худи
 * совпадают с чашками по цвету, и до перекраски зона съедала бы ткань).
 */
export function headphonesLayer(image, options = {}) {
  const eraseArc = options.arc ?? false;
  let head = options.head ?? null;
  if (!head) head = findHead(image);
  let erased = 0;

  if (options.zones) {
    const nearestFur = makeFurFinder(image);
    for (const zone of options.zones) {
      for (const [x, y] of zone.pixels) {
        const pixel = pixelAt(image, x, y);
        if (!pixel) continue;
        const fur = nearestFur(x, y);
        if (!fur) continue;
        setPixel(image, x, y, fur.r, fur.g, fur.b, pixel.a);
        erased += 1;
      }
      // тёмный кант вокруг чашки — тоже в шерсть
      for (const [x, y] of zone.pixels) {
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
          const nx = x + dx;
          const ny = y + dy;
          const pixel = pixelAt(image, nx, ny);
          if (!pixel) continue;
          if (isFur(pixel) || isEarCup(pixel)) continue;
          if (pixel.r > 110 || pixel.g > 110 || pixel.b > 110) continue;
          const fur = nearestFur(nx, ny);
          if (!fur) continue;
          setPixel(image, nx, ny, fur.r, fur.g, fur.b, pixel.a);
          erased += 1;
        }
      }
    }
    return { erased };
  }

  const eraseCups = options.cups ?? true;
  const eyes = head.eyes;
  if (eraseCups) {
    // чашки живут на уровне глаз (или уха, если глаза закрыты); глубокие
    // тени ткани ниже подбородка того же цвета, что и чашки, в зону не входят
    const yLo = eyes ? eyes.minY - 26 : head.chinY - 70;
    const yHi = eyes ? eyes.maxY + 16 : head.chinY + 10;
    const zones = blobs(image, isEarCup, 4).filter(
      (blob) =>
        blob.maxY > yLo &&
        blob.minY < yHi &&
        blob.minX < head.maxX + 46 &&
        blob.maxX > head.minX - 46,
    );

    const nearestFur = makeFurFinder(image);
    for (const zone of zones) {
      for (const [x, y] of zone.pixels) {
        const pixel = pixelAt(image, x, y);
        if (!pixel) continue;
        const fur = nearestFur(x, y);
        if (!fur) continue;
        setPixel(image, x, y, fur.r, fur.g, fur.b, pixel.a);
        erased += 1;
      }
      // тёмный кант вокруг чашки — тоже в шерсть
      for (const [x, y] of zone.pixels) {
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx;
          const ny = y + dy;
          const pixel = pixelAt(image, nx, ny);
          if (!pixel) continue;
          if (isFur(pixel) || isEarCup(pixel)) continue;
          if (pixel.r > 110 || pixel.g > 110 || pixel.b > 110) continue;
          const fur = nearestFur(nx, ny);
          if (!fur) continue;
          setPixel(image, nx, ny, fur.r, fur.g, fur.b, pixel.a);
          erased += 1;
        }
      }
    }
  }

  if (eraseArc) {
    const nearestFur = makeFurFinder(image);
    // дуга живёт в верхней части кадра; тень кота того же цвета — ниже
    const arcTop = 195;
    for (let y = 0; y < Math.min(arcTop, image.height); y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        if (!isHeadband(pixelAt(image, x, y))) continue;
        // зажата шерстью слева и справа в этой строке — часть головы;
        // иначе дуга висит за силуэтом и её место — прозрачное
        let left = false;
        let right = false;
        for (let d = 1; d <= 12; d += 1) {
          const l = pixelAt(image, x - d, y);
          const r = pixelAt(image, x + d, y);
          if (!left && l && isFur(l)) left = true;
          if (!right && r && isFur(r)) right = true;
          if (left && right) break;
        }
        if (left && right) {
          const fur = nearestFur(x, y);
          if (fur) {
            setPixel(image, x, y, fur.r, fur.g, fur.b, 255);
            erased += 1;
          }
        } else {
          setPixel(image, x, y, 0, 0, 0, 0);
          erased += 1;
        }
      }
    }
  }
  return { erased };
}

/** Ближайшая шерсть: поиск в радиусе 16 px. */
function makeFurFinder(image) {
  return (x, y) => {
    for (let radius = 1; radius <= 16; radius += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
          const pixel = pixelAt(image, x + dx, y + dy);
          if (pixel && isFur(pixel)) return pixel;
        }
      }
    }
    return null;
  };
}

/**
 * Снимок ушек: всё непрозрачное над головой, вне центральной полосы.
 *
 * Головной убор рисуется после снимка и может накрыть ушки; restoreEars
 * возвращает их на место — ушки видны там, где шапка их не накрывает
 * физически. Берутся не блобы шерсти: ушки связаны с черепом одним
 * пятном, а регион над головой — только ушки и края тульи.
 */
export function snapshotEars(image, { cx, top, span = 30, inset = 27 }) {
  const pixels = [];
  for (let y = Math.max(0, top - 2); y <= Math.min(image.height - 1, top + span); y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      if (Math.abs(x - cx) < inset) continue;
      const pixel = pixelAt(image, x, y);
      if (!pixel || pixel.a === 0) continue;
      pixels.push({ x, y, r: pixel.r, g: pixel.g, b: pixel.b, a: pixel.a });
    }
  }
  return pixels;
}

/** Возвращает ушки из снимка поверх головного убора. */
export function restoreEars(image, snapshot) {
  let restored = 0;
  for (const { x, y, r, g, b, a } of snapshot) {
    setPixel(image, x, y, r, g, b, a);
    restored += 1;
  }
  return { restored };
}

/**
 * Поля шляпы.
 *
 * Головной убор обязан иметь поля: гладкий купол по черепу читается как
 * прилипающая шапочка. Поля рисуются эллипсом с тёмной кромкой.
 */
export function drawHatBrim(image, cx, cy, rx, ry, colors) {
  const dark = colors.dark ?? PALETTE.outline;
  const tone = colors.main;
  for (let y = Math.floor(cy - ry) - 1; y <= Math.ceil(cy + ry) + 1; y += 1) {
    for (let x = Math.floor(cx - rx) - 1; x <= Math.ceil(cx + rx) + 1; x += 1) {
      if (x < 0 || y < 0 || x >= image.width || y >= image.height) continue;
      const dx = (x + 0.5 - cx) / rx;
      const dy = (y + 0.5 - cy) / ry;
      const d = dx * dx + dy * dy;
      const pixel = pixelAt(image, x, y);
      if (!pixel || pixel.a === 0) continue;
      if (d <= 1) setPixel(image, x, y, tone.r, tone.g, tone.b, 255);
      else if (d <= 1.25) setPixel(image, x, y, dark.r, dark.g, dark.b, 255);
    }
  }
}

/**
 * Восемь костюмов: ткань, пол яркости перекраски и детали конструкции.
 *
 * Костюмы не заводят своих палитр: ткань, детали и цвета головных уборов
 * берутся здесь (шляпы — из HAT_TEMPLATES), производные тона — shadeOf.
 * tank перекрашивается не в ткань, а в шерсть; его принт — на светлой
 * майке, поэтому printLight.
 */
const hex = (value) => ({ r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff });

export const COSTUMES = {
  hoodie: { label: 'Худи', fabric: hex(0x7d3147), floor: 0.6 },
  suit: {
    label: 'Строгий костюм',
    fabric: hex(0x4d5566),
    floor: 0.62,
    details: { lapel: hex(0x8b93a5), dark: hex(0x2a2f3b), white: hex(0xf4f5f8), tie: hex(0xa32138) },
  },
  sport: {
    label: 'Спортивная куртка',
    fabric: hex(0x2f8f52),
    floor: 0.6,
    details: { stripe: hex(0xf4f4ee) },
  },
  tank: {
    label: 'Белая майка',
    fabric: hex(0xf4f2ea),
    floor: 1.0,
    printLight: true,
    details: { shade: hex(0xd8d4c8) },
  },
  halloween: {
    label: 'Тыква',
    fabric: hex(0xd05a1c),
    floor: 0.62,
    details: { vein: hex(0x3f6b22), scarf: hex(0x4f7a33), scarfDark: hex(0x36551f) },
  },
  winter: {
    label: 'Зимний комплект',
    fabric: hex(0x2b5566),
    floor: 0.66,
    details: { collar: hex(0xe8dcc4), scarf: hex(0xdca644), scarfDark: hex(0xa87a25) },
  },
  pirate: {
    label: 'Пират',
    fabric: hex(0x9c2733),
    floor: 0.6,
    details: { cloak: hex(0x6b1720), band: hex(0x2b2b33), gold: hex(0xe0b34a) },
  },
  wizard: {
    label: 'Волшебник',
    fabric: hex(0x3c3a7d),
    floor: 0.62,
    details: { edge: hex(0x22214a), gold: hex(0xf0c86a), star: hex(0xbfe3ff) },
  },
};

/**
 * Шаблоны головных уборов (волна 2: make-costumes).
 *
 * Каждый шаблон рисуется от якоря глаз { x, y, r } (manifest pose.eye) и
 * обязательно проходит через drawHatBrim — с полями. Цвета совпадают с
 * принятым видом костюмов (make-costumes строит шляпы по этим шаблонам).
 */
export const HAT_TEMPLATES = {
  winter: {
    label: 'Зимняя шапка',
    colors: {
      main: { r: 0xdc, g: 0xa6, b: 0x44 },
      dark: { r: 0xa8, g: 0x7a, b: 0x25 },
      light: { r: 0xf0, g: 0xc4, b: 0x6a },
    },
    pompom: { r: 0xf6, g: 0xf3, b: 0xea },
    fold: true,
  },
  halloween: {
    label: 'Берет-тыковка',
    colors: {
      main: { r: 0xd0, g: 0x5a, b: 0x1c },
      dark: { r: 0x96, g: 0x37, b: 0x0d },
      light: { r: 0xe8, g: 0x8a, b: 0x3a },
    },
    ridges: 5,
    stem: { r: 0x4f, g: 0x6b, b: 0x26 },
  },
  wizard: {
    label: 'Шляпа волшебника',
    colors: {
      main: { r: 0x3c, g: 0x3a, b: 0x7d },
      dark: { r: 0x22, g: 0x21, b: 0x4a },
      light: { r: 0x5c, g: 0x4f, b: 0x92 },
    },
    cone: true,
    band: { r: 0xf0, g: 0xc8, b: 0x6a },
    star: { r: 0xbf, g: 0xe3, b: 0xff },
  },
  pirate: {
    label: 'Пиратская',
    colors: {
      main: { r: 0x2b, g: 0x2b, b: 0x33 },
      dark: { r: 0x18, g: 0x1b, b: 0x26 },
      light: { r: 0x44, g: 0x4c, b: 0x5e },
    },
    tricorn: true,
    buckle: { r: 0xe0, g: 0xb3, b: 0x4a },
  },
};

/**
 * Слой головного убора: рисует шляпу от якоря глаз.
 *
 * Заготовка для волны 2: make-costumes вызывает headphonesLayer (убрать
 * наушники), затем headwearLayer с шаблоном из HAT_TEMPLATES. Посадка и
 * наклон по силуэту каждого кадра — задача волны 2b.
 */
export function headwearLayer(image, templateId, anchor) {
  const template = HAT_TEMPLATES[templateId];
  if (!template || !anchor) return { drawn: 0 };
  const { x, y, r } = anchor;
  const colors = template.colors;
  let drawn = 0;

  const put = (px, py, color) => {
    if (px < 0 || py < 0 || px >= image.width || py >= image.height) return;
    const pixel = pixelAt(image, px, py);
    if (!pixel || pixel.a === 0) return;
    setPixel(image, px, py, color.r, color.g, color.b, 255);
    drawn += 1;
  };

  // тулья: купол над глазами
  const crownTop = y - r - 14;
  for (let yy = crownTop; yy <= y - r + 2; yy += 1) {
    const t = (yy - crownTop) / 16;
    const half = Math.round(r * (0.6 + 0.5 * t));
    for (let xx = x - half; xx <= x + half; xx += 1) {
      const edge = xx === x - half || xx === x + half;
      put(xx, yy, edge ? colors.dark : colors.main);
    }
  }
  // блик слева на тулье
  for (let yy = crownTop + 3; yy <= crownTop + 9; yy += 1) {
    for (let xx = x - Math.round(r * 0.5); xx <= x - Math.round(r * 0.2); xx += 1) {
      put(xx, yy, colors.light);
    }
  }
  if (template.pompom) {
    for (let yy = crownTop - 5; yy <= crownTop - 1; yy += 1) {
      for (let xx = x - 3; xx <= x + 3; xx += 1) {
        const dx = xx - x;
        const dy = yy - (crownTop - 3);
        if (dx * dx + dy * dy > 9) continue;
        put(xx, yy, colors.light);
      }
    }
  }
  if (template.ridges) {
    for (let index = 1; index < template.ridges; index += 1) {
      const xx = x - Math.round(r * 0.6) + Math.round((index * r * 1.2) / template.ridges);
      for (let yy = crownTop + 2; yy <= y - r + 1; yy += 1) {
        put(xx, yy, colors.dark);
      }
    }
  }
  // поля: у шляпы они обязательны
  drawHatBrim(image, x, y - r + 1, Math.round(r * 1.5), Math.max(3, Math.round(r * 0.3)), colors);
  return { drawn };
}

/* ------------------------------------------------------------------ */
/* отладочные входы: stampImage / stampAll (check-logo, debug-logo)    */
/* ------------------------------------------------------------------ */

/**
 * Перерисовывает кофту и рисует мышку в ткани — один кадр.
 *
 * Оставлен для отладочных скриптов (check-logo, debug-logo): пайплайн
 * использует dressAll, который согласует якорь по всей позе.
 */
export function stampImage(image, options = {}) {
  fabricLayer(image);
  const { hole, legacy, print } = erasePrints(image);
  const mask = options.mask ?? garmentMask(image);
  if (!mask) return { image, spot: null, removed: legacy };
  if (hole.size) {
    for (const key of hole) {
      mask.shade[key] = 1;
      mask.surface[key] = 1;
    }
  }

  const anchor =
    options.anchor ?? (print && !print.legacy ? print.anchor : findLogoSpot(image, mask));
  if (!anchor) return { image, spot: null, removed: legacy };

  drawMouse(image, anchor, { mask, hole });
  return { image, spot: anchor, removed: legacy };
}

/**
 * Ставит мышку на все базовые кадры (прежнее имя пайплайнного прогона).
 *
 * Теперь это dressAll: слои ткани, принта и глаз с согласованием якоря по
 * позам.
 */
export function stampAll(dirPath = dir) {
  return dressAll(dirPath);
}

/* ------------------------------------------------------------------ */
/* прогон                                                              */
/* ------------------------------------------------------------------ */

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { stamped, skipped } = await dressAll();
  const { poses, anchored } = await refreshGazeAnchors();
  console.log(`слои модели: ${stamped.length} кадров`);
  console.log(`якоря взгляда: ${anchored} поз из ${poses}`);
  if (skipped.length) console.log(`пропущено (худи не видно): ${skipped.join(', ')}`);
}
