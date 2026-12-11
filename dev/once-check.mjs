/**
 * 一次性查看的端到端自检：node dev/once-check.mjs
 * 覆盖：首次打开能看 → 同设备可刷新 → 换设备失效 → 图片裸链失效 → 签名链可用 → 接口后门关闭
 */

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const IMG1 = '/f/i/202612/723d9214a9544977.jpg';
const IMG2 = '/f/i/202612/bd340a9be0204410.jpg';

let pass = 0;
let fail = 0;

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    fail++;
    console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''));
  }
}

function cookieOf(res) {
  const raw = res.headers.get('set-cookie') || '';
  const m = /qrsid=([a-f0-9]+)/.exec(raw);
  return m ? 'qrsid=' + m[1] : '';
}

async function main() {
  console.log('一次性查看自检 · ' + BASE);

  const create = await fetch(BASE + '/api/page', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '一次性自检',
      blocks: [
        { type: 'image', url: IMG1 },
        { type: 'image', url: IMG2 },
      ],
      once: true,
      bare: true,
      paged: true,
    }),
  });
  const created = await create.json();
  ok('创建一次性页面', create.status === 200 && created.once === true, JSON.stringify(created));
  const id = created.id;
  if (!id) return done();

  /* 1. 第一次打开：能看到内容（不要求输入任何东西） */
  const first = await fetch(BASE + '/p/' + id, { redirect: 'manual' });
  const firstHtml = await first.text();
  const myCookie = cookieOf(first);
  ok('首次打开返回 200', first.status === 200);
  ok('首次打开直接给内容（无口令页）', firstHtml.includes(IMG1.slice(3)) && !firstHtml.includes('name="pin"'));
  ok('下发会话 cookie', myCookie.startsWith('qrsid='));
  ok('内容是签名后的临时地址', firstHtml.includes('?t=v1.'));

  const signed = (firstHtml.match(/\/f\/[^"']+\.jpg\?t=v1\.[^"']+/) || [''])[0];
  ok('抓到签名地址', !!signed);

  /* 2. 图片：带 token 能看，裸地址被拒 */
  if (signed) {
    const media = await fetch(BASE + signed);
    ok('签名地址可取图', media.status === 200, 'status=' + media.status);
  }
  const bareMedia = await fetch(BASE + IMG1);
  ok('裸地址被拒（403）', bareMedia.status === 403, 'status=' + bareMedia.status);

  /* 3. 同一台设备刷新：还算这一次 */
  const again = await fetch(BASE + '/p/' + id, { headers: { Cookie: myCookie } });
  const againHtml = await again.text();
  ok('同设备刷新仍可看', again.status === 200 && againHtml.includes('?t=v1.'));

  /* 4. 换设备（没有 cookie）：已经用掉 */
  const other = await fetch(BASE + '/p/' + id);
  const otherHtml = await other.text();
  ok('换设备打开 → 410', other.status === 410, 'status=' + other.status);
  ok('换设备看不到任何正文', !otherHtml.includes('.jpg') && otherHtml.includes('已经看过'));

  /* 5. 接口后门：不能再从 API 拉内容 */
  const api = await fetch(BASE + '/api/page/' + id);
  ok('GET /api/page/:id → 410', api.status === 410, 'status=' + api.status);

  const unlock = await fetch(BASE + '/api/page/' + id + '/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  ok('POST /unlock → 410', unlock.status === 410, 'status=' + unlock.status);

  /* 6. 伪造 token 打不开图 */
  if (signed) {
    const tampered = signed.replace(/\.jpg\?t=v1\./, '.jpg?t=v1.x');
    const bad = await fetch(BASE + tampered);
    ok('篡改 token → 403', bad.status === 403, 'status=' + bad.status);

    // 拿 A 图的 token 去开 B 图
    const tokenA = signed.split('?t=')[1];
    const crossRes = await fetch(BASE + IMG2 + '?t=' + tokenA);
    ok('拿 A 图 token 开 B 图 → 403', crossRes.status === 403, 'status=' + crossRes.status);
  }

  done();
}

function done() {
  console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});