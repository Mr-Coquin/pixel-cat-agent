#!/usr/bin/env python3
"""
Снимает наушники с костюмов, где у кота есть головной убор.

Голова кота в комплекте Claude Design жёсткая: во всех кадрах это те же
пиксели мастер-кадра, только сдвинутые (а при беге вправо и в торможении —
отражённые). Поэтому:

1. По базовому `idle_0.png` строится шаблон наушников: голова с ушами
   заливается от центра морды и не пересекает контур, тёмные амбушюры и
   корпус наушников; всё остальное в зоне дуги и чашек — наушники.
2. В каждом кадре костюма шаблон ищется перебором сдвигов (и зеркала).
3. Пиксели, совпавшие с шаблоном, стираются; то, что поверх наушников
   нарисовал костюм (поля шляп, лапы, конфетти), не совпадает и остаётся.
4. Вязаная шапка и тыква сидели под дугой — их тянет вверх до внешнего края
   дуги, чтобы помпон и хвостик не висели в воздухе.
5. Мелкие обрывки дуги убираются, открывшийся край обводится контуром.

Скрипт идемпотентен: на уже обработанном костюме ему нечего стирать.
Нужны Python 3, Pillow и NumPy.

    python scripts/strip-headphones.py            # все костюмы из HAT_COSTUMES
    python scripts/strip-headphones.py winter     # один костюм
"""
import json
import sys
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image

HAT_COSTUMES = ['halloween', 'winter', 'pirate', 'wizard']

ROOT = Path(__file__).resolve().parent.parent / 'renderer' / 'assets'
N = 160  # логическая сетка: файл 320×320 — это пиксели 2×2

OUT = (2, 2, 31)
PAD = {(21, 26, 56), (45, 50, 80), (72, 72, 103), (85, 111, 129)}  # амбушюры
SHELL = {(235, 100, 26), (125, 37, 19)}  # корпус: в шерсти этих тонов нет
HP_ONLY = {(235, 100, 26), (125, 37, 19), (82, 32, 25), (162, 55, 33)}
HAT_PALETTE = {
    'winter': {(240, 106, 110), (216, 66, 79), (156, 42, 66), (106, 22, 48)},
    'halloween': {(255, 178, 74), (240, 122, 26), (184, 80, 12), (122, 50, 8)},
}
PROPS = {
    (233, 228, 242), (169, 163, 191), (127, 209, 255), (60, 127, 196), (255, 215, 94),
    (243, 194, 79), (226, 68, 63), (161, 42, 53), (217, 221, 232), (246, 223, 154),
    (138, 90, 59), (142, 149, 173), (120, 184, 255), (143, 224, 122), (79, 184, 74),
}


def load(path):
    image = Image.open(path).convert('RGBA')
    if image.size != (N, N):
        image = image.resize((N, N), Image.NEAREST)
    return np.array(image)


def save(array, path):
    Image.fromarray(array).resize((N * 2, N * 2), Image.NEAREST).save(path)


def rgb(a, x, y):
    return tuple(int(v) for v in a[y, x, :3])


def build_template():
    """Пиксели наушников базового кота и ширина головы по строкам."""
    base = load(ROOT / 'idle_0.png')
    head = {(80, 80)}
    queue = deque(head)
    while queue:
        x, y = queue.popleft()
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= nx < N and 0 <= ny <= 98 and (nx, ny) not in head:
                c = rgb(base, nx, ny)
                if base[ny, nx, 3] == 0 or c == OUT or c in PAD or c in SHELL:
                    continue
                head.add((nx, ny))
                queue.append((nx, ny))
    keep = set(head)
    for x, y in head:
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if base[ny, nx, 3] and rgb(base, nx, ny) == OUT:
                keep.add((nx, ny))
    points, colors = [], []
    for y in range(96):
        for x in range(N):
            if base[y, x, 3] == 0 or (x, y) in keep:
                continue
            if y <= 50 or (x <= 57 and y <= 93) or (x >= 111 and y <= 94):
                points.append((x, y))
                colors.append(base[y, x])
    span = {}
    for x, y in keep:
        lo, hi = span.get(y, (999, -1))
        span[y] = (min(lo, x), max(hi, x))
    if len(points) < 500:
        sys.exit('шаблон наушников не найден: в базовом idle_0.png нет наушников?')
    return np.array(points), np.array(colors, dtype=np.uint8), span


PTS, COLS, SPAN = build_template()
SOLID = ~np.all(COLS[:, :3] == np.array(OUT), axis=1)


def place(dx, dy, flip):
    x = PTS[:, 0] + dx
    y = PTS[:, 1] + dy
    if flip:
        x = N - 1 - x
    return x, y


def score(a, dx, dy, flip):
    x, y = place(dx, dy, flip)
    ok = (x >= 0) & (x < N) & (y >= 0) & (y < N) & SOLID
    return int(np.all(a[y[ok], x[ok]] == COLS[ok], axis=1).sum())


def find_head(a, hint=None):
    """Сдвиг шаблона: сначала рядом с подсказкой, иначе полный перебор."""
    if hint:
        dx0, dy0, flip = hint
        cands = [(dx0 + i, dy0 + j, flip) for i in range(-3, 4) for j in range(-3, 4)]
    else:
        cands = [(dx, dy, f) for f in (False, True) for dy in range(-30, 61) for dx in range(-45, 46)]
    best = max(cands, key=lambda c: score(a, *c))
    return best, score(a, *best) / SOLID.sum()


def neighbours8(x, y):
    for i in (-1, 0, 1):
        for j in (-1, 0, 1):
            if (i or j) and 0 <= x + i < N and 0 <= y + j < N:
                yield x + i, y + j


def strip(a, costume, offset):
    dx, dy, flip = offset
    x, y = place(dx, dy, flip)
    inside = (x >= 0) & (x < N) & (y >= 0) & (y < N)
    # Нет корпуса наушников — нечего снимать (повторный запуск ничего не трогает).
    if not np.any(np.all(a[:, :, :3] == np.array((235, 100, 26)), axis=2)):
        return 0
    match = inside.copy()
    match[inside] = np.all(a[y[inside], x[inside]] == COLS[inside], axis=1)
    removed = set(zip(x[match].tolist(), y[match].tolist()))
    for px, py in removed:
        a[py, px] = 0
    footprint = set(zip(x[inside].tolist(), y[inside].tolist()))
    arc = {(int(x[i]), int(y[i])) for i in range(len(PTS)) if PTS[i, 1] <= 50} & removed

    # 4. Шапка под дугой дотягивается до её внешнего края.
    filled = set()
    palette = HAT_PALETTE.get(costume)
    if palette:
        columns = {}
        for px, py in arc:
            columns.setdefault(px, []).append(py)
        for px, ys in columns.items():
            ys.sort()
            runs, run = [], [ys[0]]
            for py in ys[1:]:
                if py == run[-1] + 1:
                    run.append(py)
                else:
                    runs.append(run)
                    run = [py]
            runs.append(run)
            for run in runs:
                below = run[-1] + 1
                if below < N and a[below, px, 3] and rgb(a, px, below) in palette:
                    for py in run:
                        a[py, px] = a[below, px]
                        filled.add((px, py))
                    a[run[0], px] = (*OUT, 255)

    def beside_head(px, py):
        ty = py - dy
        tx = (N - 1 - px) - dx if flip else px - dx
        if ty < 49 or ty not in SPAN:
            return False
        lo, hi = SPAN[ty]
        return tx < lo or tx > hi

    wide = {(px + i, py + j) for px, py in footprint for i in (-2, -1, 0, 1, 2) for j in (-2, -1, 0, 1, 2)}
    extra = set()

    # 5a. Небольшие куски, целиком лежащие на месте наушников или сбоку от головы.
    def small_pieces(area, limit, must_be_beside):
        seen = set()
        for sx, sy in area:
            if not (0 <= sx < N and 0 <= sy < N) or not a[sy, sx, 3] or rgb(a, sx, sy) == OUT or (sx, sy) in seen:
                continue
            piece, queue, big = [], deque([(sx, sy)]), False
            seen.add((sx, sy))
            while queue:
                px, py = queue.popleft()
                piece.append((px, py))
                big = big or len(piece) > limit
                for nx, ny in ((px + 1, py), (px - 1, py), (px, py + 1), (px, py - 1)):
                    if 0 <= nx < N and 0 <= ny < N and a[ny, nx, 3] and rgb(a, nx, ny) != OUT and (nx, ny) not in seen:
                        seen.add((nx, ny))
                        queue.append((nx, ny))
            if big or any(p not in area or p in filled for p in piece):
                continue
            if must_be_beside and not all(beside_head(*p) for p in piece):
                continue
            if any(rgb(a, *p) in PROPS for p in piece):
                continue
            for px, py in piece:
                a[py, px] = 0
                extra.add((px, py))

    small_pieces(footprint, 20, False)
    small_pieces(wide, 10, True)

    # 5b. Тона, которые бывают только у наушников.
    for px, py in footprint:
        if 0 <= px < N and 0 <= py < N and a[py, px, 3] and (px, py) not in filled and rgb(a, px, py) in HP_ONLY:
            a[py, px] = 0
            extra.add((px, py))

    # 5c. Контур, у которого не осталось ничего, что он обводит.
    def orphans(area, only_beside):
        changed = True
        while changed:
            changed = False
            for px, py in area:
                if not (0 <= px < N and 0 <= py < N) or not a[py, px, 3] or rgb(a, px, py) != OUT:
                    continue
                if only_beside and not beside_head(px, py):
                    continue
                if not any(a[ny, nx, 3] and rgb(a, nx, ny) != OUT for nx, ny in neighbours8(px, py)):
                    a[py, px] = 0
                    extra.add((px, py))
                    changed = True

    orphans(footprint, False)
    orphans(wide, True)

    # 5d. Открывшийся край обводится контуром.
    opened = (removed - filled) | extra
    outline = []
    for px, py in opened:
        if a[py, px, 3]:
            continue
        for nx, ny in ((px + 1, py), (px - 1, py), (px, py + 1), (px, py - 1)):
            if 0 <= nx < N and 0 <= ny < N and a[ny, nx, 3] and rgb(a, nx, ny) != OUT and (nx, ny) not in opened:
                outline.append((px, py))
                break
    for px, py in outline:
        a[py, px] = (*OUT, 255)
    return len(removed)


def main():
    costumes = sys.argv[1:] or HAT_COSTUMES
    manifest = json.loads((ROOT / 'manifest.json').read_text(encoding='utf8'))
    frames = ['base'] + [f for pose in manifest['poses'].values() for f in pose['frames']]
    hints = {}
    for name in frames:
        hints[name], _ = find_head(load(ROOT / f'{name}.png'))
    for costume in costumes:
        total = 0
        for name in frames:
            path = ROOT / 'costumes' / costume / f'{name}.png'
            a = load(path)
            offset, _ = find_head(a, hints[name])
            removed = strip(a, costume, offset)
            if removed:
                save(a, path)
                total += 1
        print(f'{costume}: наушники сняты в {total} кадрах из {len(frames)}')


if __name__ == '__main__':
    main()
