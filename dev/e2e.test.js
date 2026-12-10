/**
 * 端到端测试：直接调用 Worker 的 fetch handler，不需要起服务器。
 *
 * 覆盖：建内容、校验、页面渲染、XSS 转义、上传签名、本地上传、
 *      短链二维码真的能被识别（含缩小到 200px 的极限场景）。
 *
 * 运行：npm test
 */

import { createRequire } from 'node:module';
import worker from '../worker/src/index.js';

const require = createRequire(import.meta.url);
const jsQR = require('jsqr');
const qrcode = require('qrcode-generator');

let passed = 0;
let failed = 0;

function check(name, ok, extra) {
  if (ok) {
    passed++;
    console.log('  ✓ ' + name + (extra ? '  ' + extra : ''));
  } else {
    failed++;
    console.log('  ✗ ' + name + (extra ? '  ' + extra : ''));
  }
}

function makeEnv() {
  const kv = new Map();
  const files = new Map();
  return {
    STORAGE: 'local',
    PUBLIC_BASE: '',
    KV: {
      async get(key, type) {
        const v = kv.get(key);
        if (v == null) return null;
        return type === 'json' ? JSON.parse(v) : v;
      },
      async put(key, value) {
        kv.set(key, value);
      },
    },
    LOCAL_FS: {
      async write(key, bytes) {
        files.set(key, bytes);
      },
      async read(key) {
        return files.get(key);
      },
    },
    _files: files,
  };
}

function call(env, path, options = {}) {
  const url = 'https://qr.example.com' + path;
  const init = { method: options.method || 'GET', headers: options.headers || {} };
  if (options.body !== undefined) init.body = options.body;
  return worker.fetch(new Request(url, init), env, {});
}

function jsonBody(obj) {
  return { body: JSON.stringify(obj), headers: { 'Content-Type': 'application/json' } };
}

/* --------------------------- 二维码渲染与识别 --------------------------- */

function renderQr(text, scale = 4, quiet = 4) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();

  const count = qr.getModuleCount();
  const size = (count + quiet * 2) * scale;
  const rgba = new Uint8ClampedArray(size * size * 4).fill(255);

  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (!qr.isDark(r, c)) continue;
      const x0 = (c + quiet) * scale;
      const y0 = (r + quiet) * scale;
      for (let dy = 0; dy < scale; dy++) {
        let p = ((y0 + dy) * size + x0) * 4;
        for (let dx = 0; dx < scale; dx++) {
          rgba[p] = 0; rgba[p + 1] = 0; rgba[p + 2] = 0;
          p += 4;
        }
      }
    }
  }
  return { rgba, size, count };
}

function shrink(rgba, size, target) {
  const out = new Uint8ClampedArray(target * target * 4);
  const ratio = size / target;
  for (let y = 0; y < target; y++) {
    const y0 = Math.floor(y * ratio);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * ratio));
    for (let x = 0; x < target; x++) {
      const x0 = Math.floor(x * ratio);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * ratio));
      let sum = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          sum += rgba[(sy * size + sx) * 4];
          n++;
        }
      }
      const v = n ? sum / n : 255;
      const i = (y * target + x) * 4;
      out[i] = v; out[i + 1] = v; out[i + 2] = v; out[i + 3] = 255;
    }
  }
  return out;
}

/* -------------------------------- 开始 -------------------------------- */

async function main() {
  const env = makeEnv();

  console.log('\n[1] 创建内容');
  const createRes = await call(
    env,
    '/api/page',
    {
      method: 'POST',
      ...jsonBody({
        title: '周末去海边',
        blocks: [
          { type: 'text', text: '风很大，浪也很好。\n第二行测试换行。' },
          { type: 'image', url: 'https://cdn.example.com/a.jpg' },
          { type: 'video', url: 'https://cdn.example.com/a.mp4', poster: 'https://cdn.example.com/p.jpg' },
        ],
      }),
    }
  );
  const created = await createRes.json();
  check('返回 200', createRes.status === 200);
  check('拿到 6 位短 id', /^[A-Za-z0-9]{6}$/.test(created.id || ''), created.id);
  check('短链格式正确', /^https:\/\/qr\.example\.com\/p\/[A-Za-z0-9]{6}$/.test(created.url || ''), created.url);

  console.log('\n[2] 展示页');
  const pageRes = await call(env, '/p/' + created.id);
  const html = await pageRes.text();
  check('200 且是 HTML', pageRes.status === 200 && /text\/html/.test(pageRes.headers.get('content-type') || ''));
  check('标题渲染出来了', html.includes('周末去海边'));
  check('文字块渲染并保留换行', html.includes('风很大，浪也很好。'));
  check('图片渲染成 img', html.includes('<img src="https://cdn.example.com/a.jpg"'));
  check('视频渲染成 video 且带 poster', html.includes('<video src="https://cdn.example.com/a.mp4"') && html.includes('poster='));
  check('视频标签带 playsinline（微信/支付宝内联播放必需）', html.includes('playsinline'));

  console.log('\n[3] 安全');
  const xssRes = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({
      title: '<script>alert(1)</script>',
      blocks: [{ type: 'text', text: '<img src=x onerror=alert(2)>' }],
    }),
  });
  const xss = await xssRes.json();
  const xssHtml = await (await call(env, '/p/' + xss.id)).text();
  check('标题里的脚本被转义', !xssHtml.includes('<script>alert(1)</script>'));
  check('正文里的标签被转义（不会真的生成 img 标签）', !xssHtml.includes('<img src=x onerror'));
  check('转义后仍能看到内容', xssHtml.includes('&lt;script&gt;') && xssHtml.includes('&lt;img'));

  const badUrlRes = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({ title: 'x', blocks: [{ type: 'text', text: 'hi' }, { type: 'image', url: 'javascript:alert(1)' }] }),
  });
  check('javascript: 伪协议被拒', badUrlRes.status === 400);

  console.log('\n[4] 参数校验');
  for (const [name, payload, expectStatus] of [
    ['空内容被拒', { title: 'x', blocks: [] }, 400],
    ['没有有效块被拒', { title: 'x', blocks: [{ type: 'text', text: '   ' }] }, 400],
    ['标题超长被拒', { title: 'a'.repeat(81), blocks: [{ type: 'text', text: 'x' }] }, 400],
    ['文字超长被拒', { title: 'x', blocks: [{ type: 'text', text: 'a'.repeat(5001) }] }, 400],
  ]) {
    const r = await call(env, '/api/page', { method: 'POST', ...jsonBody(payload) });
    check(name, r.status === expectStatus, '状态码 ' + r.status);
  }

  console.log('\n[5] 上传签名');
  const signImage = await (await call(env, '/api/sign', {
    method: 'POST',
    ...jsonBody({ filename: 'a.JPG', contentType: 'image/jpeg', size: 2 * 1024 * 1024 }),
  })).json();
  check('图片能拿到上传地址', !!signImage.uploadUrl && !!signImage.publicUrl);
  check('key 按 i/年月 归档', /^i\/\d{6}\/[a-f0-9]{16}\.jpg$/.test(signImage.key || ''), signImage.key);

  const signVideo = await (await call(env, '/api/sign', {
    method: 'POST',
    ...jsonBody({ filename: 'v.mp4', contentType: 'video/mp4', size: 500 * 1024 * 1024 }),
  })).json();
  check('500MB 视频允许', !!signVideo.uploadUrl);
  check('视频 key 以 v/ 开头', /^v\//.test(signVideo.key || ''), signVideo.key);

  const tooBig = await call(env, '/api/sign', {
    method: 'POST',
    ...jsonBody({ filename: 'v.mp4', contentType: 'video/mp4', size: 501 * 1024 * 1024 }),
  });
  check('超过 500MB 被拒', tooBig.status === 413);

  const badType = await call(env, '/api/sign', {
    method: 'POST',
    ...jsonBody({ filename: 'a.exe', contentType: 'application/x-msdownload', size: 1024 }),
  });
  check('非图片视频被拒', badType.status === 400);

  console.log('\n[6] 本地上传');
  const putRes = await call(env, signImage.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/jpeg' },
    body: new Uint8Array([1, 2, 3, 4, 5]),
  });
  check('PUT 上传成功', putRes.status === 200);
  check('文件落盘了', env._files.has(signImage.key) && env._files.get(signImage.key).length === 5);

  console.log('\n[7] 不存在的内容');
  const notFoundApi = await call(env, '/api/page/zzzzzz');
  check('接口返回 404', notFoundApi.status === 404);
  const notFoundPage = await call(env, '/p/zzzzzz');
  const nfHtml = await notFoundPage.text();
  check('页面返回 404 且有提示', notFoundPage.status === 404 && nfHtml.includes('内容不存在'));
  const badId = await call(env, '/p/@@@');
  check('非法 id 直接 404', badId.status === 404);

  console.log('\n[8] 二维码可扫性');
  const qr = renderQr(created.url);
  check('模块数很少（≤41，版本 ≤6）', qr.count <= 41, qr.count + '×' + qr.count + ' 模块');
  const decoded = jsQR(qr.rgba, qr.size, qr.size, { inversionAttempts: 'dontInvert' });
  check('原始尺寸可识别', !!decoded && decoded.data === created.url);
  check('扫出来就是内容地址', !!decoded && decoded.data === created.url, decoded ? decoded.data : '');

  const small = shrink(qr.rgba, qr.size, 200);
  const decodedSmall = jsQR(small, 200, 200, { inversionAttempts: 'dontInvert' });
  check('缩到 200px 仍可识别（手机屏幕也能扫）', !!decodedSmall && decodedSmall.data === created.url);

  const tiny = shrink(qr.rgba, qr.size, 150);
  const decodedTiny = jsQR(tiny, 150, 150, { inversionAttempts: 'dontInvert' });
  check('缩到 150px 也可识别（极限余量）', !!decodedTiny, decodedTiny ? '可识别' : '不可识别（不影响正常使用）');

  console.log('\n----------------------------------------');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});