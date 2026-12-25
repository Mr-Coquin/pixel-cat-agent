/**
 * Мини-клиент к DevTools-протоколу Electron: выполняет JS в открытом окне
 * приложения и печатает результат. Нужен, чтобы измерить вёрстку вживую —
 * окно кота маленькое, и на глаз обрезанную кнопку не увидеть.
 *
 * Запуск: node scripts/cdp-eval.mjs "<выражение JS>" [--page=окно|панель]
 */
import { request } from 'node:http';
import { readFile } from 'node:fs/promises';

const fileArg = process.argv.find((item) => item.startsWith('--file='))?.slice(7);
const expression = fileArg
  ? await readFile(fileArg, 'utf8')
  : (process.argv[2] ?? '1');
const pageArg = process.argv.find((item) => item.startsWith('--page='))?.slice(7) ?? 'окно';

const list = await new Promise((resolve, reject) => {
  request(`http://127.0.0.1:${process.env.CDP_PORT ?? 9222}/json/list`, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
  }).on('error', reject).end();
});

const pages = list.filter((item) => item.type === 'page' && item.webSocketDebuggerUrl);
const target = pages.find((item) => (pageArg === 'панель' ? !item.url.includes('mode=window') : item.url.includes('mode=window')))
  ?? pages[0];
if (!target) {
  console.error('нет открытых окон приложения');
  process.exit(1);
}

const socket = new WebSocket(target.webSocketDebuggerUrl);
const shotPath = process.argv.find((item) => item.startsWith('--shot='))?.slice(7);

const send = (socket_, id, method, params) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`нет ответа от ${method}`)), 20000);
  const handler = (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== id) return;
    clearTimeout(timer);
    socket_.removeEventListener('message', handler);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  };
  socket_.addEventListener('message', handler);
  socket_.send(JSON.stringify({ id, method, params }));
});

const result = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('нет ответа от DevTools')), 20000);
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true },
    }));
  });
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== 1) return;
    clearTimeout(timer);
    if (message.result?.exceptionDetails) {
      reject(new Error(message.result.exceptionDetails.text ?? 'ошибка в выражении'));
      return;
    }
    resolve(message.result?.result?.value);
  });
  socket.addEventListener('error', reject);
});

if (shotPath) {
  const shot = await send(socket, 2, 'Page.captureScreenshot', { format: 'png' });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(shotPath, Buffer.from(shot.data, 'base64'));
  console.log(`снимок: ${shotPath}`);
}
socket.close();

if (typeof result === 'string') console.log(result);
else console.log(JSON.stringify(result, null, 2));
