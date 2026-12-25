/**
 * Снимок студии в широком окне: через CDP переопределяем вьюпорт, открываем
 * нужную вкладку и снимаем экран целиком.
 *
 * Запуск: node scripts/studio-shot.mjs <вкладка> <файл> [ширина] [высота]
 */
import { request } from 'node:http';
import { writeFile } from 'node:fs/promises';

const tab = process.argv[2] ?? 'anim';
const out = process.argv[3] ?? 'docs/studio-shot.png';
const width = Number(process.argv[4] ?? 1500);
const height = Number(process.argv[5] ?? 1100);

const list = await new Promise((resolve, reject) => {
  request(`http://127.0.0.1:${process.env.CDP_PORT ?? 9222}/json/list`, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
    });
  }).on('error', reject).end();
});

const pages = list.filter((item) => item.type === 'page' && item.webSocketDebuggerUrl);
const target = pages.find((item) => !item.url.includes('mode=window')) ?? pages[0];
if (!target) {
  console.error('нет открытых окон приложения');
  process.exit(1);
}

const socket = new WebSocket(target.webSocketDebuggerUrl);
let nextId = 0;
const pending = new Map();

const send = (method, params) => new Promise((resolve, reject) => {
  const id = ++nextId;
  const timer = setTimeout(() => reject(new Error(`нет ответа от ${method}`)), 20000);
  pending.set(id, { resolve, reject, timer });
  socket.send(JSON.stringify({ id, method, params }));
});

socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(new Error(message.error.message));
  else entry.resolve(message.result);
});

await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve);
  socket.addEventListener('error', reject);
});

await send('Emulation.setDeviceMetricsOverride', {
  width, height, deviceScaleFactor: 1, mobile: false,
});
await send('Runtime.evaluate', {
  expression: `window.catStudio.open('${tab}'); 'ok'`,
  returnByValue: true,
});
await new Promise((resolve) => setTimeout(resolve, 1400));
const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
await writeFile(out, Buffer.from(shot.data, 'base64'));
console.log(`снимок: ${out} (${width}×${height})`);
socket.close();
