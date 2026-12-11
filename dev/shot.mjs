/**
 * 给已有内容页截一张手机宽度的整页图（可选带口令）。
 *
 * 用法：node dev/shot.mjs <id> <输出png> [pin]
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const PORT = 9334;

const id = process.argv[2];
const out = process.argv[3];
const pin = process.argv[4] || '';

const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qr-shot-'));
const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDir, 'about:blank',
], { stdio: 'ignore' });

let ws;
let seq = 0;
const pending = new Map();
function send(method, params = {}) {
  const n = ++seq;
  ws.send(JSON.stringify({ id: n, method, params }));
  return new Promise((res, rej) => {
    pending.set(n, { res, rej });
    setTimeout(() => pending.has(n) && (pending.delete(n), rej(new Error('超时 ' + method))), 30000);
  });
}
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

try {
  let target = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) {}
    await sleep(250);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (!m.id) return;
    const s = pending.get(m.id);
    if (!s) return;
    pending.delete(m.id);
    m.error ? s.rej(new Error(m.error.message)) : s.res(m.result);
  });
  await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 900, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: BASE + '/robots.txt' });
  await sleep(800);

  const form = pin
    ? `{ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'pin=' + ${JSON.stringify(pin)} }`
    : `{ method: 'GET' }`;
  await evalJs(`(async () => {
    const html = await (await fetch('/p/${id}', ${form})).text();
    document.open(); document.write(html); document.close();
    await new Promise(r => setTimeout(r, 1500));
    return document.body.innerText.trim().length;
  })()`);

  // SCROLL=2 时先滚到第三张（一屏一张的模式用）
  const scrollTo = Number(process.env.SCROLL || 0);
  if (scrollTo) {
    await evalJs(`(() => {
      const items = document.querySelectorAll('.m');
      const el = items[${scrollTo}];
      if (el) el.scrollIntoView({ block: 'start' });
      return items.length;
    })()`);
    await sleep(600);
  }

  const { data } = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: !scrollTo,
  });
  await fs.writeFile(out, Buffer.from(data, 'base64'));
  console.log('已保存：' + out);
} finally {
  try { ws && ws.close(); } catch (e) {}
  edge.kill();
  await fs.rm(userDir, { recursive: true, force: true }).catch(() => {});
}