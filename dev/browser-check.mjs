/**
 * 用本机 Edge 的无头模式跑一遍真实网页流程：
 *   选中文件 → 等上传完成 → 生成二维码 → 读回接口数据核对。
 * 主要用来验证「PDF 转长图」「私密口令」这两条链路，node 里没法跑 canvas，只能借浏览器。
 *
 * 用法：
 *   node dev/browser-check.mjs --files a.pdf,b.jpg --title "标题" --pin 1234
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const PORT = 9333;

function arg(name, fallback = '') {
  const i = process.argv.indexOf('--' + name);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const files = arg('files').split(',').map((s) => s.trim()).filter(Boolean);
const title = arg('title', '浏览器自测');
const pin = arg('pin', '');
const shot = arg('shot', '');

let intro = arg('text', '');
if (intro.startsWith('@')) intro = await fs.readFile(intro.slice(1), 'utf8');

const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qr-edge-'));

const edge = spawn(EDGE, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + userDir,
  'about:blank',
], { stdio: 'ignore' });

let ws;
let seq = 0;
const pending = new Map();

function send(method, params = {}) {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('CDP 超时: ' + method));
      }
    }, 60000);
  });
}

async function evalJs(expression) {
  const r = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) {
    throw new Error('页面报错: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
}

async function waitFor(expr, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evalJs(expr)) return true;
    await sleep(300);
  }
  throw new Error('等待超时: ' + label);
}

async function main() {
  // 等调试端口起来
  let target = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch (e) {
      /* 还没起来 */
    }
    await sleep(250);
  }
  if (!target) throw new Error('Edge 调试端口没起来');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (!msg.id) {
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (text) console.log('  [页面日志] ' + text.slice(0, 300));
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        console.log('  [页面异常] ' + (d.exception?.description || d.text || '').slice(0, 400));
      }
      return;
    }
    const slot = pending.get(msg.id);
    if (!slot) return;
    pending.delete(msg.id);
    if (msg.error) slot.reject(new Error(msg.error.message));
    else slot.resolve(msg.result);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  await send('Page.navigate', { url: BASE + '/' });
  await waitFor('document.readyState === "complete"', 30000, '页面加载');

  if (title) {
    await evalJs(`(() => { const t = document.querySelector('#title'); t.value = ${JSON.stringify(title)}; t.dispatchEvent(new Event('input')); return true; })()`);
  }

  // 先加一段文字（作品集的开头介绍）
  if (intro) {
    await evalJs(`(() => {
      document.querySelector('[data-add="text"]').click();
      const areas = document.querySelectorAll('#blocks textarea');
      const ta = areas[areas.length - 1];
      ta.value = ${JSON.stringify(intro)};
      ta.dispatchEvent(new Event('input'));
      return true;
    })()`);
  }

  // 选中文件（会触发 change，页面开始 PDF 转换 + 分片上传）
  const { root } = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#fileImage' });
  if (!nodeId) throw new Error('找不到文件输入框');
  await send('DOM.setFileInputFiles', { nodeId, files });
  console.log('已选中文件：' + files.map((f) => path.basename(f)).join(', '));

  if (process.argv.includes('--debug')) {
    await sleep(3000);
    const info = await evalJs(`(async () => {
      const out = { lib: typeof window.pdfjsLib };
      if (window.pdfjsLib) out.workerSrc = window.pdfjsLib.GlobalWorkerOptions.workerSrc;
      out.workerFetch = (await fetch('/vendor/pdf.worker.min.js')).status;
      out.libFetch = (await fetch('/vendor/pdf.min.js')).status;
      try {
        const resp = await Promise.race([
          fetch('/api/up/init', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => 'http ' + r.status),
          new Promise(r => setTimeout(() => r('timeout'), 5000))
        ]);
        out.api = resp;
      } catch (e) { out.api = 'err ' + e.message; }
      return out;
    })()`);
    console.log('调试信息：' + JSON.stringify(info));
  }

  // 等所有块都上传完成（进度条满、没有失败、提示条不忙）
  await waitFor(
    `(() => {
      const blocks = Array.from(document.querySelectorAll('#blocks .block'));
      if (!blocks.length) return false;
      if (document.querySelectorAll('#blocks .block.failed').length) return false;
      const txt = document.querySelector('#hint').textContent || '';
      if (/正在|上传/.test(txt)) return false;
      return blocks.every((b) => {
        if (b.querySelector('textarea')) return true;
        const bar = b.querySelector('.bar > i');
        return bar && bar.style.width === '100%';
      });
    })()`,
    240000,
    '文件处理与上传'
  );

  // 长图实际尺寸
  console.log('提示条：' + (await evalJs(`document.querySelector('#hint').textContent`)));
  console.log('块结构：' + (await evalJs(`document.querySelector('#blocks').innerHTML`)).replace(/\s+/g, ' ').slice(0, 400));
  const dims = await evalJs(`(async () => {
    const img = document.querySelector('#blocks img.thumb');
    if (!img) return null;
    await img.decode().catch(() => {});
    return { w: img.naturalWidth, h: img.naturalHeight, src: img.src };
  })()`);
  console.log('长图尺寸：' + JSON.stringify(dims));

  if (pin) {
    await evalJs(`(() => {
      const c = document.querySelector('#priv');
      c.checked = true;
      c.dispatchEvent(new Event('change'));
      const p = document.querySelector('#pin');
      p.value = ${JSON.stringify(pin)};
      p.dispatchEvent(new Event('input'));
      return true;
    })()`);
  }

  await evalJs(`document.querySelector('#submit').click(), true`);
  await waitFor(`!!document.querySelector('#url').textContent.trim()`, 60000, '生成短链');
  const url = await evalJs(`document.querySelector('#url').textContent.trim()`);
  console.log('生成的页面：' + url);

  const id = url.split('/p/')[1];
  const api = await evalJs(`(async () => {
    const r = await fetch('/api/page/${id}');
    return await r.json();
  })()`);
  console.log('接口返回：' + JSON.stringify(api).slice(0, 400));

  if (api.blocks && api.blocks[0] && api.blocks[0].url) {
    const media = await evalJs(`(async () => {
      const r = await fetch(${JSON.stringify(api.blocks[0].url)});
      const b = await r.blob();
      const bmp = await createImageBitmap(b);
      return { status: r.status, type: b.type, bytes: b.size, w: bmp.width, h: bmp.height };
    })()`);
    console.log('落库的图：' + JSON.stringify(media));
  }

  // 私密页：源码里不该有正文，口令错要拦，口令对要放行
  if (pin) {
    const marker = (api.blocks && api.blocks[0] && api.blocks[0].url) || '';
    const locked = await evalJs(`(async () => {
      const marker = ${JSON.stringify(marker)};
      const html = await (await fetch('/p/${id}')).text();
      const bad = await (await fetch('/p/${id}', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'pin=0000'
      })).text();
      const good = await (await fetch('/p/${id}', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'pin=' + ${JSON.stringify(pin)}
      })).text();
      return {
        源码泄露正文: html.includes('class="zoom"') || (!!marker && html.includes(marker)),
        有口令框: html.includes('输入口令'),
        错误口令被拦: bad.includes('口令不对') && !bad.includes('class="zoom"'),
        正确口令放行: good.includes('class="zoom"') && !good.includes('输入口令')
      };
    })()`);
    console.log('私密校验：' + JSON.stringify(locked));
  }

  // 截一张手机宽度的整页图，肉眼确认排版
  if (shot) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: 430, height: 900, deviceScaleFactor: 2, mobile: true,
    });
    const form = pin
      ? `{ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'pin=' + ${JSON.stringify(pin)} }`
      : `{ method: 'GET' }`;
    await evalJs(`(async () => {
      const html = await (await fetch('/p/${id}', ${form})).text();
      document.open(); document.write(html); document.close();
      await new Promise(r => setTimeout(r, 1200));
      return true;
    })()`);
    const { data } = await send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true,
    });
    await fs.writeFile(shot, Buffer.from(data, 'base64'));
    console.log('已截图：' + shot);
  }
}

try {
  await main();
  console.log('✅ 浏览器流程通过');
} catch (e) {
  console.error('❌ ' + e.message);
  process.exitCode = 1;
} finally {
  try { ws && ws.close(); } catch (e) {}
  edge.kill();
  await fs.rm(userDir, { recursive: true, force: true }).catch(() => {});
}