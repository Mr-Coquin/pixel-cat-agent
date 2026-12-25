/**
 * Проверка ассетов кота.
 *
 * Спрайты, манифест и таблица поз в коде расходились: манифест обещал
 * четыре кадра, а код показывал один, и студия с котом показывали разное.
 * Проверка ловит такое до сборки.
 *
 * Проверяется:
 *   1. кадры поз лежат на диске, длительности по числу кадров;
 *   2. таблица поз в renderer/app.js совпадает с манифестом — и по именам
 *      кадров, и по длительностям (переходные клипы в app.js не живут и
 *      проверяются отдельно);
 *   3. новые поля манифеста (стойка, цикл, паузы, переходы) согласованы:
 *      переходные кадры существуют, interruptAt не выходит за позу;
 *   4. у всех кадров одной стойки одна и та же точка опоры — кот не прыгает
 *      между позами; исключение — намеренно оторванные от пола кадры прыжка
 *      и праздника (они не выше SUPPORT_LINE − 16 px, и в позе есть кадр на полу);
 *   5. у каждого костюма полный набор кадров.
 *
 * Запуск: node scripts/asset-check.mjs
 */
import { readFile, readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, alphaBounds } from './png.mjs';
import { measureSupport, SUPPORT_LINE } from './normalize-sprites.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = join(root, 'renderer', 'assets');
const costumesDir = join(assetsDir, 'costumes');

const problems = [];
const note = (message) => problems.push(message);

const manifest = JSON.parse(await readFile(join(assetsDir, 'manifest.json'), 'utf8'));
const poses = manifest.poses ?? {};

// --- 1. кадры поз лежат на диске -------------------------------------------
const baseFiles = new Set((await readdir(assetsDir)).filter((name) => name.endsWith('.png')));
for (const [pose, spec] of Object.entries(poses)) {
  for (const frame of spec.frames ?? []) {
    if (!baseFiles.has(`${frame}.png`)) note(`поза ${pose}: нет кадра ${frame}.png`);
  }
  if (!(spec.frames ?? []).length) note(`поза ${pose}: пустой набор кадров`);
  if ((spec.frames ?? []).length !== (spec.durations ?? []).length) {
    note(`поза ${pose}: кадров ${(spec.frames ?? []).length}, а длительностей ${(spec.durations ?? []).length}`);
  }
}

// --- 2. таблица поз в app.js совпадает с манифестом -----------------------
/**
 * Разбирает строку вида `idle: { label: …, frames: seq('idle', 6), durations: […] }`.
 *
 * Раньше проверка искала в строке имена кадров вроде 'idle_0' и ничего не
 * находила: в коде кадры заданы через seq('idle', 6), и сравнение молча
 * пропускалось. Теперь разбираем выражение и сверяем и имена, и количество,
 * и длительности.
 */
function parsePoseRow(source, key) {
  const line = source.split(/\r?\n/).find((item) => item.trim().startsWith(`${key}: {`));
  if (!line) return null;

  const seqMatch = line.match(/frames:\s*seq\('([^']+)',\s*(\d+)\)/);
  if (!seqMatch) return { frames: null, durations: null };
  const count = Number(seqMatch[2]);
  const frames = Array.from({ length: count }, (_, index) => `${seqMatch[1]}_${index}`);

  let durations = null;
  const listMatch = line.match(/durations:\s*\[([^\]]*)\]/);
  if (listMatch) {
    durations = listMatch[1].split(',').map((item) => Number(item.trim()));
  } else {
    const evenMatch = line.match(/durations:\s*even\((\d+),\s*(\d+)\)/);
    if (evenMatch) {
      const size = Number(evenMatch[1]);
      const last = Number(evenMatch[2]);
      durations = Array.from({ length: size }, (_, index) => (index === size - 1 ? last : 120));
    }
  }
  return { frames, durations };
}

const appSource = await readFile(join(root, 'renderer', 'app.js'), 'utf8');
for (const [pose, spec] of Object.entries(poses)) {
  // Переходные клипы (lie-down, wake, brake) — это вход и выход из позы, а не
  // сама поза: в таблице поз в app.js их нет, и быть не должно.
  if (spec.role === 'transition') continue;

  const row = parsePoseRow(appSource, pose);
  if (!row) {
    note(`app.js: поза ${pose} есть в манифесте, но её нет в таблице POSES`);
    continue;
  }
  if (!row.frames) {
    note(`app.js: поза ${pose} — не удалось разобрать frames (ожидается seq('имя', N))`);
    continue;
  }
  if (row.frames.join(',') !== spec.frames.join(',')) {
    note(
      `app.js: поза ${pose} — кадры [${row.frames.join(', ')}] против манифеста [${spec.frames.join(', ')}]`,
    );
  }
  if (row.durations && JSON.stringify(row.durations) !== JSON.stringify(spec.durations ?? [])) {
    note(
      `app.js: поза ${pose} — длительности [${row.durations.join(', ')}] против манифеста [${(spec.durations ?? []).join(', ')}]`,
    );
  }
}

// --- 3. новые поля манифеста согласованы ----------------------------------
const STANCES = new Set(['stand', 'sit', 'lie', 'run']);
const LOOP_MODES = new Set(['forward', 'pingpong']);

for (const [pose, spec] of Object.entries(poses)) {
  const frames = spec.frames ?? [];

  if (spec.stance && !STANCES.has(spec.stance)) {
    note(`поза ${pose}: неизвестная стойка ${spec.stance}`);
  }
  if (spec.loop?.mode && !LOOP_MODES.has(spec.loop.mode)) {
    note(`поза ${pose}: неизвестный режим цикла ${spec.loop.mode}`);
  }
  for (const index of spec.interruptAt ?? []) {
    if (!Number.isInteger(index) || index < 0 || index >= frames.length) {
      note(`поза ${pose}: interruptAt [${index}] выходит за позу (кадров ${frames.length})`);
    }
  }
  for (const hold of spec.hold ?? []) {
    if (!Number.isInteger(hold.frame) || hold.frame < 0 || hold.frame >= frames.length) {
      note(`поза ${pose}: пауза на кадре ${hold.frame} выходит за позу (кадров ${frames.length})`);
    }
    if (!(hold.ms > 0)) note(`поза ${pose}: пауза на кадре ${hold.frame} без длительности`);
  }
  for (const key of ['intro', 'outro']) {
    for (const frame of spec[key] ?? []) {
      if (!baseFiles.has(`${frame}.png`)) {
        note(`поза ${pose}: в ${key} нет кадра ${frame}.png`);
      }
    }
  }
}

// --- 4. одна точка опоры у кадров одной стойки ----------------------------
/**
 * Точка опоры — нижняя строка, где лежит сплошная масса тела (лапы,
 * корпус). Одиночные пиксели (кончик хвоста, угол ноутбука) и предметы
 * в лапе в расчёт не берутся: из-за них кот «зависал» над полом и
 * «нырял» при переходе между позами.
 *
 * Критерий плана (P0-7): внутри одной стойки разброс опоры — 0 px.
 */
const byStance = new Map();
for (const [pose, spec] of Object.entries(poses)) {
  const stance = spec.stance ?? 'sit';
  if (!byStance.has(stance)) byStance.set(stance, []);
  byStance.get(stance).push({ pose, frames: spec.frames ?? [] });
}

const stanceReport = [];
// В прыжке и празднике кот намеренно отрывается от опоры. Остальные позы
// обязаны стоять на SUPPORT_LINE; для этих двух требуем хотя бы один
// приземлённый кадр и не разрешаем улетать выше 16 px.
const AIRBORNE_POSES = new Set(['jump', 'celebrate']);
const MAX_AIRBORNE_LIFT = 16;
for (const [stance, list] of byStance) {
  const supports = new Map();
  let airborne = 0;
  for (const { pose, frames } of list) {
    let grounded = false;
    for (const frame of frames) {
      const image = decodePng(await readFile(join(assetsDir, `${frame}.png`)));
      const support = measureSupport(image);
      if (!supports.has(frame)) supports.set(frame, support);
      if (support !== SUPPORT_LINE) {
        if (AIRBORNE_POSES.has(pose) && support >= SUPPORT_LINE - MAX_AIRBORNE_LIFT) {
          airborne += 1;
        } else {
          note(
            `стойка ${stance}: кадр ${frame} стоит на опоре ${support}, а не на ${SUPPORT_LINE} (поза ${pose})`,
          );
        }
      } else {
        grounded = true;
      }
    }
    if (AIRBORNE_POSES.has(pose) && !grounded) {
      note(`поза ${pose}: ни один кадр не стоит на опоре ${SUPPORT_LINE}`);
    }
  }
  const values = [...supports.values()];
  const spread = values.length ? Math.max(...values) - Math.min(...values) : 0;
  stanceReport.push({ stance, frames: values.length, spread, values: [...new Set(values)].sort(), airborne });
}

// --- 5. костюмы: у каждого полный набор кадров -----------------------------
const costumeManifest = JSON.parse(await readFile(join(costumesDir, 'manifest.json'), 'utf8'));
const costumeIds = Object.keys(costumeManifest.costumes ?? {});
const costumeDirs = (await readdir(costumesDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

for (const id of costumeDirs) {
  if (!costumeIds.includes(id)) note(`костюм ${id}: папка есть, а в манифесте костюмов его нет`);
}
for (const id of costumeIds) {
  if (!costumeDirs.includes(id)) {
    note(`костюм ${id}: есть в манифесте, но папки нет`);
    continue;
  }
  const files = new Set((await readdir(join(costumesDir, id))).filter((name) => name.endsWith('.png')));
  const missing = [...baseFiles].filter((name) => !files.has(name));
  if (missing.length) note(`костюм ${id}: нет ${missing.length} кадров (например ${missing[0]})`);
}

// --- 6. костюмы из app.js есть на диске -----------------------------------
const costumeBlock = appSource.slice(
  appSource.indexOf('const COSTUMES = ['),
  appSource.indexOf('const readJson ='),
);
for (const [, id] of costumeBlock.matchAll(/id:\s*'([a-z]+)'/g)) {
  if (id === 'base') continue;
  if (!costumeDirs.includes(id)) note(`app.js: костюм ${id} есть в коде, но папки нет`);
}

// --- 7. у каждого костюма свой манифест с числом кадров ---------------------
for (const [id, spec] of Object.entries(costumeManifest.costumes ?? {})) {
  const files = (await readdir(join(costumesDir, id))).filter((name) => name.endsWith('.png'));
  if (spec.frames !== files.length) {
    note(`костюм ${id}: в манифесте ${spec.frames} кадров, на диске ${files.length}`);
  }
}

// --- итог ------------------------------------------------------------------
console.log('стойки:');
for (const row of stanceReport) {
  console.log(
    `  ${row.stance.padEnd(6)} кадров ${String(row.frames).padStart(3)}  опора ${row.values.join(',')}  разброс ${row.spread} px${row.airborne ? `  в воздухе ${row.airborne}` : ''}`,
  );
}

if (problems.length) {
  console.log(`проблем: ${problems.length}`);
  for (const problem of problems) console.log(`  — ${problem}`);
  process.exitCode = 1;
} else {
  console.log(
    `всё в порядке: ${Object.keys(poses).length} поз, ${costumeDirs.length} костюмов, опора одна на всех стойках`,
  );
}
