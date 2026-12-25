'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const IGNORED = new Set(['node_modules', '.git', '.svn', 'dist', 'build', '.next', '__pycache__', '.venv']);
const MAX_READ_BYTES = 200 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 400;
const MAX_MATCHES = 200;
const MAX_SEARCH_BYTES = 512 * 1024;
const SEARCH_BATCH = 16;

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description:
        'Содержимое папки рабочего проекта. Возвращает список подпапок и файлов с размерами.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Путь относительно рабочей папки. Пустая строка — корень проекта.',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Прочитать текстовый файл рабочего проекта. Возвращает содержимое с нумерацией строк.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь к файлу относительно рабочей папки.' },
          maxBytes: { type: 'integer', description: 'Сколько байт прочитать максимум (по умолчанию 200 КБ).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Создать или перезаписать текстовый файл в рабочей папке. Папки создаются автоматически.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь к файлу относительно рабочей папки.' },
          content: { type: 'string', description: 'Полное содержимое файла.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description:
        'Найти файлы по имени или по тексту внутри рабочей папки. Возвращает совпадения с номерами строк.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Имя файла (подстрока) либо текст для поиска.' },
          path: { type: 'string', description: 'Где искать. Пустая строка — весь проект.' },
          mode: {
            type: 'string',
            enum: ['name', 'content'],
            description: 'Искать по имени файла (name) или по содержимому (content).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_pet_state',
      description:
        'Управление пиксельным котом: сменить позу и показать текст в облачке. ' +
        'Позы: idle, work, waiting, review, failed, wave, jump, celebrate, coffee, phone, chips, ramen.',
      parameters: {
        type: 'object',
        properties: {
          pose: {
            type: 'string',
            enum: ['idle', 'work', 'waiting', 'review', 'failed', 'wave', 'jump', 'celebrate', 'coffee', 'phone', 'chips', 'ramen'],
            description: 'Поза кота.',
          },
          message: { type: 'string', description: 'Короткий текст в облачке, максимум 240 символов.' },
        },
        required: ['pose'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_note',
      description: 'Дописать заметку в файл notes.md в рабочей папке. Удобно для итогов и списков дел.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Текст заметки.' },
        },
        required: ['text'],
      },
    },
  },
];

/** Resolves a user supplied path inside the working root and refuses every escape. */
function resolveInside(root, relative) {
  const base = path.resolve(root);
  const raw = String(relative ?? '').trim();
  const candidate = path.resolve(base, raw || '.');
  const withSep = base.endsWith(path.sep) ? base : base + path.sep;
  if (candidate !== base && !candidate.startsWith(withSep)) {
    throw new Error(`Путь "${raw}" выходит за пределы рабочей папки.`);
  }
  // A symlink or a junction inside the folder must not lead outside it: the
  // deepest existing part of the path is checked after resolving links.
  const realBase = realOrSelf(base);
  // lstat, not exists: a link to a file that is not there yet counts as well,
  // because writing through it would create that file outside.
  let probe = candidate;
  let stat = lstatOrNull(probe);
  while (!stat && path.dirname(probe) !== probe) {
    probe = path.dirname(probe);
    stat = lstatOrNull(probe);
  }
  const realProbe = realOrSelf(probe);
  if (stat?.isSymbolicLink() && realProbe === probe) {
    throw new Error(`Путь "${raw}" ведёт по ссылке, которую нельзя проверить.`);
  }
  const realWithSep = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
  if (realProbe !== realBase && !realProbe.startsWith(realWithSep)) {
    throw new Error(`Путь "${raw}" выходит за пределы рабочей папки.`);
  }
  return candidate;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function realOrSelf(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

function relativeTo(root, target) {
  const rel = path.relative(path.resolve(root), target);
  return rel === '' ? '.' : rel;
}

async function walk(dir, limit) {
  const found = [];
  const queue = [dir];
  while (queue.length && found.length < limit) {
    const current = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (found.length >= limit) break;
      if (IGNORED.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        found.push(full);
        if (found.length >= limit) break;
      }
    }
  }
  return found;
}

/** The text of a file for the search; null for a large, binary or unreadable one. */
async function readSearchable(file) {
  try {
    if ((await fsp.stat(file)).size > MAX_SEARCH_BYTES) return null;
    const text = await fsp.readFile(file, 'utf8');
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

function createTools({ getRoot, onPetState }) {
  const root = () => path.resolve(getRoot());

  const handlers = {
    async list_files(args) {
      const base = root();
      const target = resolveInside(base, args.path);
      const entries = await fsp.readdir(target, { withFileTypes: true });
      const visible = entries.filter((entry) => !IGNORED.has(entry.name));
      const rows = await Promise.all(visible.slice(0, MAX_ENTRIES).map(async (entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'dir' : 'file',
        size: entry.isFile()
          ? await fsp.stat(path.join(target, entry.name)).then((stat) => stat.size, () => null)
          : null,
      })));
      rows.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
      return {
        root: base,
        path: relativeTo(base, target),
        entries: rows,
        truncated: visible.length > MAX_ENTRIES,
      };
    },

    async read_file(args) {
      const base = root();
      const target = resolveInside(base, args.path);
      const max = Math.max(1, Math.min(Math.floor(Number(args.maxBytes)) || MAX_READ_BYTES, MAX_READ_BYTES));
      // Only the part that is shown is read: a file of several gigabytes must
      // not be pulled into memory whole.
      const handle = await fsp.open(target, 'r');
      let stat;
      let slice;
      try {
        stat = await handle.stat();
        if (!stat.isFile()) throw new Error('Это не файл.');
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(max, stat.size)), 0);
        slice = buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
      const text = slice.toString('utf8');
      const lines = text.split('\n');
      const numbered = lines.map((line, index) => `${String(index + 1).padStart(4, ' ')} | ${line}`).join('\n');
      return {
        path: relativeTo(base, target),
        size: stat.size,
        truncated: stat.size > slice.length,
        lines: lines.length,
        content: numbered,
      };
    },

    async write_file(args) {
      const base = root();
      const target = resolveInside(base, args.path);
      const content = String(args.content ?? '');
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > MAX_WRITE_BYTES) {
        throw new Error(`Файл слишком большой (${bytes} байт, максимум ${MAX_WRITE_BYTES}).`);
      }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, content, 'utf8');
      return { path: relativeTo(base, target), bytes, written: true };
    },

    async search_files(args) {
      const base = root();
      const query = String(args.query ?? '').trim();
      if (!query) throw new Error('Пустой поисковый запрос.');
      const mode = args.mode === 'content' ? 'content' : 'name';
      const scope = args.path ? resolveInside(base, args.path) : base;
      const files = await walk(scope, 5000);
      const matches = [];
      const needle = query.toLowerCase();

      if (mode === 'name') {
        for (const file of files) {
          if (matches.length >= MAX_MATCHES) break;
          if (path.basename(file).toLowerCase().includes(needle)) {
            matches.push({ path: relativeTo(base, file), line: null, text: '' });
          }
        }
        return { mode, query, count: matches.length, matches };
      }

      // The files are read in small batches and looked through in order.
      for (let start = 0; start < files.length && matches.length < MAX_MATCHES; start += SEARCH_BATCH) {
        const batch = files.slice(start, start + SEARCH_BATCH);
        const texts = await Promise.all(batch.map(readSearchable));
        for (const [index, text] of texts.entries()) {
          if (!text?.toLowerCase().includes(needle)) continue;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i += 1) {
            if (lines[i].toLowerCase().includes(needle)) {
              matches.push({ path: relativeTo(base, batch[index]), line: i + 1, text: lines[i].trim().slice(0, 200) });
            }
          }
        }
      }
      return { mode, query, count: matches.length, matches };
    },

    async set_pet_state(args) {
      const pose = String(args.pose ?? 'idle');
      const message = String(args.message ?? '').slice(0, 240);
      await onPetState?.({ pose, message, source: 'agent' });
      return { pose, message };
    },

    async save_note(args) {
      const base = root();
      const target = resolveInside(base, 'notes.md');
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
      const text = String(args.text ?? '').trim();
      if (!text) throw new Error('Пустая заметка.');
      // Appending never rewrites the notes that are already there.
      const header = lstatOrNull(target) ? '' : '# Заметки\n';
      await fsp.appendFile(target, `${header}\n- [${stamp}] ${text}\n`, 'utf8');
      return { path: 'notes.md', appended: text };
    },
  };

  return {
    definitions: TOOL_DEFINITIONS,
    async execute(name, rawArgs) {
      const handler = handlers[name];
      if (!handler) throw new Error(`Неизвестный инструмент: ${name}`);
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
      return handler(args);
    },
  };
}

module.exports = { createTools, TOOL_DEFINITIONS, resolveInside };
