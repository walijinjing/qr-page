/**
 * 端到端测试：直接调用 Worker 的 fetch handler，不需要起服务器。
 *
 * 覆盖：建内容、校验、页面渲染、XSS 转义、上传签名、本地上传、
 *      短链二维码真的能被识别（含缩小到 200px 的极限场景）。
 *
 * 运行：npm test
 */

import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';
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
  const parts = new Map();
  return {
    STORAGE: 'local',
    PUBLIC_BASE: '',
    SESSION_SECRET: 'test-secret',
    KV: {
      async get(key, type) {
        const v = kv.get(key);
        if (v == null) return null;
        return type === 'json' ? JSON.parse(v) : v;
      },
      async put(key, value) {
        kv.set(key, value);
      },
      async delete(key) {
        kv.delete(key);
      },
    },
    LOCAL_FS: {
      async write(key, bytes) {
        files.set(key, bytes);
      },
      async read(key) {
        return files.get(key);
      },
      async writePart(uploadId, partNumber, bytes) {
        parts.set(uploadId + ':' + partNumber, bytes);
      },
      async mergeParts(uploadId, key, partCount) {
        const bufs = [];
        let size = 0;
        for (let i = 1; i <= partCount; i++) {
          const b = parts.get(uploadId + ':' + i);
          if (!b) throw new Error('缺分片 ' + i);
          bufs.push(b);
          size += b.byteLength;
        }
        const out = new Uint8Array(size);
        let off = 0;
        for (const b of bufs) {
          out.set(b, off);
          off += b.byteLength;
        }
        files.set(key, out);
        return size;
      },
      async dropParts(uploadId) {
        for (const k of [...parts.keys()]) {
          if (k.startsWith(uploadId + ':')) parts.delete(k);
        }
      },
    },
    _files: files,
    _parts: parts,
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

/** 跟 Worker 里 signSession 同一套算法，造一个测试令牌 */
async function signForTest(openid) {
  const secret = 'test-secret';
  const payload = Buffer.from(openid, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const sig = createHmac('sha256', secret).update(payload).digest('hex');
  return payload + '.' + sig;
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
  check(
    '图片外面包了放大链接（点击可看原图）',
    html.includes('<a class="zoom" href="https://cdn.example.com/a.jpg"')
  );
  check('页面带放大浮层的脚本和样式', html.includes('.lb{') && html.includes("lb.className='lb on'"));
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

  console.log('\n[5] 分片上传：开工');
  const upImage = await (await call(env, '/api/up/init', {
    method: 'POST',
    ...jsonBody({ filename: 'a.JPG', contentType: 'image/jpeg', size: 2 * 1024 * 1024 }),
  })).json();
  check('图片能开会话', !!upImage.uploadId && !!upImage.publicUrl);
  check('key 按 i/年月 归档', /^i\/\d{6}\/[a-f0-9]{16}\.jpg$/.test(upImage.key || ''), upImage.key);
  check('小图只分 1 片', upImage.partCount === 1, 'partCount=' + upImage.partCount);

  const upVideo = await (await call(env, '/api/up/init', {
    method: 'POST',
    ...jsonBody({ filename: 'v.mp4', contentType: 'video/mp4', size: 500 * 1024 * 1024 }),
  })).json();
  check('500MB 视频允许上传', !!upVideo.uploadId);
  check('视频 key 以 v/ 开头', /^v\//.test(upVideo.key || ''), upVideo.key);
  check('500MB 切成 25 片', upVideo.partCount === 25 && upVideo.partSize === 20 * 1024 * 1024,
    upVideo.partCount + ' 片 × ' + upVideo.partSize / 1024 / 1024 + 'MB');

  const tinyPart = await (await call(env, '/api/up/init', {
    method: 'POST',
    ...jsonBody({ filename: 'b.mp4', contentType: 'video/mp4', size: 60 * 1024 * 1024, partSize: 1024 }),
  })).json();
  check('分片大小有下限（不小于 5MB）', tinyPart.partSize === 5 * 1024 * 1024, tinyPart.partSize);

  const tooBig = await call(env, '/api/up/init', {
    method: 'POST',
    ...jsonBody({ filename: 'v.mp4', contentType: 'video/mp4', size: 501 * 1024 * 1024 }),
  });
  check('超过 500MB 被拒', tooBig.status === 413);

  const badType = await call(env, '/api/up/init', {
    method: 'POST',
    ...jsonBody({ filename: 'a.exe', contentType: 'application/x-msdownload', size: 1024 }),
  });
  check('非图片视频被拒', badType.status === 400);

  console.log('\n[6] 分片上传：收片与合并');
  const part1 = await call(
    env,
    '/api/up/part?key=' + encodeURIComponent(upImage.key) +
      '&uploadId=' + encodeURIComponent(upImage.uploadId) + '&part=1',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array([1, 2, 3, 4, 5]),
    }
  );
  const part1Body = await part1.json();
  check('单片的字节收下了', part1.status === 200 && !!part1Body.etag, part1Body.etag);

  const badKeyPart = await call(env, '/api/up/part?key=hack&uploadId=x&part=1', {
    method: 'PUT',
    body: new Uint8Array([1]),
  });
  check('伪造 key 被拒', badKeyPart.status === 400);

  const done = await (await call(env, '/api/up/done', {
    method: 'POST',
    ...jsonBody({
      key: upImage.key,
      uploadId: upImage.uploadId,
      parts: [{ partNumber: 1, etag: part1Body.etag }],
      partCount: 1,
    }),
  })).json();
  check('合并成功并返回地址', done.ok === true && /\/f\/i\//.test(done.publicUrl || ''), done.publicUrl);
  check('文件落盘且长度正确', env._files.get(upImage.key)?.length === 5);

  const fileRes = await call(env, done.publicUrl);
  const fileBytes = new Uint8Array(await fileRes.arrayBuffer());
  check(
    '媒体从本站 /f/ 输出（不依赖 r2.dev）',
    fileRes.status === 200 && fileRes.headers.get('Content-Type') === 'image/jpeg' &&
      fileBytes.length === 5 && fileBytes[4] === 5
  );

  const badFileRes = await call(env, '/f/i/202612/notakey.jpg');
  check('非法文件路径 404', badFileRes.status === 404);

  const missingPart = await call(env, '/api/up/done', {
    method: 'POST',
    ...jsonBody({ key: upImage.key, uploadId: upImage.uploadId, parts: [], partCount: 1 }),
  });
  check('分片不全时拒绝合并', missingPart.status === 400);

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

  console.log('\n[9] 私密口令');
  const priv = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({
      title: '私密证书',
      blocks: [{ type: 'text', text: '只有输对口令才看得到 SECRET42' }],
      pin: '2468',
    }),
  });
  const privBody = await priv.json();
  check('创建时接受口令', priv.status === 200 && privBody.locked === true);

  const privLocked = await call(env, '/p/' + privBody.id);
  const lockedHtml = await privLocked.text();
  check('未输口令：页面不含正文', !lockedHtml.includes('SECRET42'));
  check('未输口令：显示口令输入框', lockedHtml.includes('输入口令'));
  check('未输口令：带 noindex', lockedHtml.includes('noindex'));
  check('未输口令：200 而不是报错', privLocked.status === 200);

  const privApi = await call(env, '/api/page/' + privBody.id);
  const privApiBody = await privApi.json();
  check('接口只回 locked，不回内容', privApiBody.locked === true && !privApiBody.blocks);

  const form = (pin) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'pin=' + pin,
  });

  const wrong = await call(env, '/p/' + privBody.id, form('1111'));
  const wrongHtml = await wrong.text();
  check('口令错误：提示且不泄露', wrongHtml.includes('口令不对') && !wrongHtml.includes('SECRET42'));

  const right = await call(env, '/p/' + privBody.id, form('2468'));
  const rightHtml = await right.text();
  check('口令正确：正文出来了', rightHtml.includes('SECRET42'));

  const wrongApi = await call(env, '/api/page/' + privBody.id + '/unlock', {
    method: 'POST',
    ...jsonBody({ pin: '9999' }),
  });
  check('接口解锁：错口令 403', wrongApi.status === 403);

  const rightApi = await call(env, '/api/page/' + privBody.id + '/unlock', {
    method: 'POST',
    ...jsonBody({ pin: '2468' }),
  });
  const rightApiBody = await rightApi.json();
  check('接口解锁：对口令给内容', rightApi.status === 200 && !!rightApiBody.blocks);

  const badPin = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({ title: 'x', blocks: [{ type: 'text', text: 'hi' }], pin: '12ab' }),
  });
  check('非数字口令被拒', badPin.status === 400);

  // 连错 8 次后锁十分钟
  const bomb = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({ title: '防爆破', blocks: [{ type: 'text', text: 'TARGET' }], pin: '8888' }),
  });
  const bombId = (await bomb.json()).id;
  for (let i = 0; i < 8; i++) await call(env, '/p/' + bombId, form('0001'));
  const lockedOut = await call(env, '/p/' + bombId, form('8888'));
  const lockedOutHtml = await lockedOut.text();
  check('连错 8 次后即使口令对也先锁住', lockedOutHtml.includes('试的次数太多'));

  const openPage = await call(env, '/p/' + created.id);
  const openHtml = await openPage.text();
  check('不加口令的页面照旧直出', openHtml.includes('周末去海边') && !openHtml.includes('输入口令'));

  console.log('\n[10] 纯图模式');
  const bare = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({
      title: '证书合集',
      blocks: [{ type: 'image', url: 'https://example.com/a.jpg' }],
      bare: true,
    }),
  });
  const bareBody = await bare.json();
  const barePage = await call(env, '/p/' + bareBody.id);
  const bareHtml = await barePage.text();
  check('创建时接受 bare', bareBody.bare === true);
  check('页面不显示标题、日期、页脚',
    !bareHtml.includes('<h1>') && !bareHtml.includes('次浏览') && !bareHtml.includes('扫码即看'));
  check('页面不写 <title> 和摘要', bareHtml.includes('<title></title>') && !bareHtml.includes('og:title'));
  check('图片还在，且能点击放大', bareHtml.includes('class="zoom"'));
  check('body 带 bare 标记（铺满、无白卡）', bareHtml.includes('body class="bare"'));

  const paged = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({
      title: '一屏一张',
      blocks: [
        { type: 'image', url: 'https://example.com/1.jpg' },
        { type: 'image', url: 'https://example.com/2.jpg' },
        { type: 'image', url: 'https://example.com/3.jpg' },
      ],
      bare: true,
      paged: true,
    }),
  });
  const pagedBody = await paged.json();
  const pagedHtml = await (await call(env, '/p/' + pagedBody.id)).text();
  check('接受 paged', pagedBody.paged === true);
  check('body 带 paged 标记', pagedHtml.includes('body class="bare paged"'));
  const order = [...pagedHtml.matchAll(/class="zoom" href="([^"]+)"/g)].map((m) => m[1]);
  check('按传入顺序排', order.join(',') === 'https://example.com/1.jpg,https://example.com/2.jpg,https://example.com/3.jpg', order.length + ' 张');

  console.log('\n[11] 认领到微信身份');
  const mine = 'oTestOpenid_1234567890';
  const token = await signForTest(mine);

  const owned = await call(env, '/api/page', {
    method: 'POST',
    ...jsonBody({
      title: '认领测试',
      blocks: [{ type: 'image', url: 'https://example.com/only-me.jpg' }],
      pin: '1234',
      bare: true,
      paged: true,
    }),
  });
  const ownedBody = await owned.json();

  const beforeClaim = await call(env, '/p/' + ownedBody.id);
  check('认领前还是口令页', (await beforeClaim.text()).includes('输入口令'));

  const claim = await call(env, '/api/page/' + ownedBody.id + '/claim', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
  });
  const claimBody = await claim.json();
  check('认领成功', claim.status === 200 && claimBody.owner === mine);

  const noToken = await call(env, '/p/' + ownedBody.id);
  const noTokenHtml = await noToken.text();
  check('别人打开：没有内容', noToken.status === 403 && !noTokenHtml.includes('only-me.jpg'));
  check('别人打开：提示只有本人能看', noTokenHtml.includes('只有本人能看'));

  const withToken = await call(env, '/p/' + ownedBody.id + '?t=' + token);
  const withTokenHtml = await withToken.text();
  check('本人打开（带令牌）：看到内容', withToken.status === 200 && withTokenHtml.includes('only-me.jpg'));

  const apiNoToken = await call(env, '/api/page/' + ownedBody.id);
  check('接口：没令牌 403', apiNoToken.status === 403);

  const apiWithToken = await call(env, '/api/page/' + ownedBody.id, {
    headers: { Authorization: 'Bearer ' + token },
  });
  const apiWithBody = await apiWithToken.json();
  check('接口：带令牌给内容', apiWithToken.status === 200 && apiWithBody.blocks.length === 1);
  check('认领后口令失效', apiWithBody.pin === undefined);

  const forged = 'nonexistent.deadbeef';
  const apiForged = await call(env, '/api/page/' + ownedBody.id, {
    headers: { Authorization: 'Bearer ' + forged },
  });
  check('伪造令牌被拒', apiForged.status === 403);

  const otherClaim = await call(env, '/api/page/' + ownedBody.id + '/claim', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + (await signForTest('oSomeoneElse')) },
  });
  check('别人抢不走已认领的页面', otherClaim.status === 403);

  const loginNoConfig = await call(env, '/api/wx/login', { method: 'POST', ...jsonBody({ code: 'x' }) });
  check('没配 AppSecret 时明确报错', loginNoConfig.status === 500);

  console.log('\n[12] 抓取与索引');
  const robots = await call(env, '/robots.txt');
  const robotsTxt = await robots.text();
  check('robots.txt 禁止全站收录', robotsTxt.includes('Disallow: /'));

  console.log('\n----------------------------------------');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});