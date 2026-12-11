import { createId, isValidId } from './ids.js';
import { getPage, putPage, countView } from './store.js';
import {
  initUpload,
  putPart,
  completeUpload,
  abortUpload,
  readObject,
  buildKey,
  extFor,
  isValidKey,
  MAX_VIDEO_BYTES,
  MAX_IMAGE_BYTES,
  PART_SIZE,
} from './storage.js';
import { renderPage, renderNotFound, renderLocked, renderNoAccess } from './render.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    },
  });
}

function fail(message, status = 400) {
  return json({ error: message }, status);
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

/* ---------------------------- 微信身份（openid） ---------------------------- */

/**
 * 小程序 wx.login 拿到 code → 这里换 openid → 签一个会话令牌给前端。
 * AppSecret 只在 Worker 里（wrangler secret），永远不下发到小程序代码。
 */
async function apiWxLogin(request, env) {
  if (!env.WX_APPID || !env.WX_SECRET) return fail('没有配置小程序 AppID / AppSecret', 500);

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return fail('请求格式不对');
  }

  const code = String((body && body.code) || '').trim();
  if (!code) return fail('缺少 code');

  const url =
    'https://api.weixin.qq.com/sns/jscode2session?appid=' + encodeURIComponent(env.WX_APPID) +
    '&secret=' + encodeURIComponent(env.WX_SECRET) +
    '&js_code=' + encodeURIComponent(code) +
    '&grant_type=authorization_code';

  let data = {};
  try {
    const res = await fetch(url);
    data = await res.json();
  } catch (e) {
    return fail('连不上微信服务器', 502);
  }

  if (!data.openid) return fail('微信登录失败：' + (data.errmsg || '未知错误'), 401);

  return json({
    openid: data.openid,
    token: await signSession(env, data.openid),
  });
}

/** 令牌 = base64url(openid).签名，签名用 SESSION_SECRET 做 HMAC，前端改不了 */
function b64urlEncode(str) {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s) {
  const p = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = p.length % 4 ? '='.repeat(4 - (p.length % 4)) : '';
  return atob(p + pad);
}

async function signSession(env, openid) {
  const secret = env.SESSION_SECRET || env.WX_SECRET || 'qr-page-dev';
  const payload = b64urlEncode(openid);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return payload + '.' + hex;
}

/** 校验令牌拿回 openid，失败返回空字符串 */
async function readSession(env, request) {
  const raw = request.headers.get('Authorization') || '';
  return readSessionFromToken(env, raw.replace(/^Bearer\s+/i, '').trim());
}

async function readSessionFromToken(env, token) {
  if (!token) return '';

  const dot = token.lastIndexOf('.');
  if (dot < 1) return '';
  const payload = token.slice(0, dot);
  const expected = (await signSession(env, b64urlDecode(payload))).split('.')[1];
  if (token.slice(dot + 1) !== expected) return '';

  try {
    return b64urlDecode(payload);
  } catch (e) {
    return '';
  }
}

/** 认领：把当前 openid 写成这一页的主人，之后只有他能看 */
async function apiClaimPage(request, id, env) {
  if (!isValidId(id)) return fail('内容不存在', 404);
  const page = await getPage(env, id);
  if (!page) return fail('内容不存在', 404);

  if (page.owner) {
    const me = await readSession(env, request);
    if (me !== page.owner) return fail('这一页已经被认领了', 403);
    return json({ ok: true, owner: page.owner });
  }

  const openid = await readSession(env, request);
  if (!openid) return fail('先登录微信再认领', 401);

  page.owner = openid;
  page.pin = undefined; // 改成按身份校验后，口令就没必要了
  await putPage(env, page);
  return json({ ok: true, owner: openid });
}

/* ---------------------------- 内容校验 ---------------------------- */

const MAX_BLOCKS = 30;
const MAX_TEXT = 5000;

async function hashPin(pin) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('qr-page|' + pin));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 连续试错就锁一会儿，防止 4 位口令被暴力试出来 */
async function checkPin(env, page, pin) {
  const key = 'try:' + page.id;
  const raw = await env.KV.get(key);
  const tries = Number(raw || 0);
  if (tries >= 8) return { ok: false, error: '试的次数太多了，过十分钟再试' };

  if (await hashPin(pin) === page.pin) {
    await env.KV.delete(key);
    return { ok: true };
  }

  await env.KV.put(key, String(tries + 1), { expirationTtl: 600 });
  return { ok: false, error: '口令不对' };
}

function safeUrl(u) {
  if (typeof u !== 'string') return '';
  const s = u.trim();
  if (/^https?:\/\//i.test(s)) return s.slice(0, 2000);
  if (/^\/[^/]/.test(s)) return s.slice(0, 2000); // 本地开发用的站内相对路径
  return '';
}

function validatePage(input) {
  if (!input || typeof input !== 'object') return { error: '请求内容为空' };

  let title = typeof input.title === 'string' ? input.title.trim() : '';
  if (title.length > 80) return { error: '标题最多 80 个字' };
  if (!title) title = '未命名内容';

  if (!Array.isArray(input.blocks) || input.blocks.length === 0) {
    return { error: '至少要有一段文字、图片或视频' };
  }
  if (input.blocks.length > MAX_BLOCKS) {
    return { error: `最多 ${MAX_BLOCKS} 个内容块` };
  }

  const blocks = [];
  for (const raw of input.blocks) {
    if (!raw || typeof raw !== 'object') continue;

    if (raw.type === 'text') {
      const text = typeof raw.text === 'string' ? raw.text.trim() : '';
      if (!text) continue;
      if (text.length > MAX_TEXT) return { error: `单段文字最多 ${MAX_TEXT} 字` };
      blocks.push({ type: 'text', text });
      continue;
    }

    if (raw.type === 'image' || raw.type === 'video') {
      const url = safeUrl(raw.url);
      if (!url) return { error: '图片或视频地址不合法' };
      const block = { type: raw.type, url };
      if (raw.type === 'image') {
        if (Number(raw.w) > 0) block.w = Math.round(Number(raw.w));
        if (Number(raw.h) > 0) block.h = Math.round(Number(raw.h));
        if (typeof raw.alt === 'string') block.alt = raw.alt.slice(0, 100);
      }
      if (raw.type === 'video') {
        const poster = safeUrl(raw.poster);
        if (poster) block.poster = poster;
      }
      blocks.push(block);
    }
  }

  if (blocks.length === 0) return { error: '没有有效的文字、图片或视频' };

  // 可选口令：4-8 位数字，别人扫码后要先输对口令才能看到内容
  let pin = '';
  if (typeof input.pin === 'string' && input.pin.trim()) {
    pin = input.pin.trim();
    if (!/^\d{4,8}$/.test(pin)) return { error: '口令只能是 4-8 位数字' };
  }

  // 可选：纯图模式，页面上不显示标题、日期、页脚
  const bare = input.bare === true || input.bare === 'true';
  const paged = input.paged === true || input.paged === 'true';

  return { title, blocks, pin, bare, paged };
}

/* ------------------------------ 接口 ------------------------------ */

async function apiCreatePage(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return fail('请求格式不对');
  }

  const result = validatePage(body);
  if (result.error) return fail(result.error);

  const page = {
    id: createId(),
    title: result.title,
    blocks: result.blocks,
    createdAt: Date.now(),
    views: 0,
  };
  if (result.pin) page.pin = await hashPin(result.pin);
  if (result.bare) page.bare = true;
  if (result.paged) page.paged = true;

  await putPage(env, page);

  const origin = new URL(request.url).origin;
  return json({
    id: page.id,
    url: `${origin}/p/${page.id}`,
    title: page.title,
    blockCount: page.blocks.length,
    locked: !!page.pin,
    bare: !!page.bare,
    paged: !!page.paged,
  });
}

async function apiGetPage(id, env, request) {
  if (!isValidId(id)) return fail('内容不存在', 404);
  const page = await getPage(env, id);
  if (!page) return fail('内容不存在', 404);

  if (page.owner) {
    const me = await readSession(env, request);
    if (me !== page.owner) return fail('这一页只有主人能看', 403);
  } else if (page.pin) {
    return json({ id: page.id, title: page.title, createdAt: page.createdAt, locked: true });
  }

  return json({
    id: page.id,
    title: page.title,
    blocks: page.blocks,
    createdAt: page.createdAt,
    views: page.views || 0,
    bare: !!page.bare,
    paged: !!page.paged,
  });
}

async function apiUnlockPage(request, id, env) {
  if (!isValidId(id)) return fail('内容不存在', 404);
  const page = await getPage(env, id);
  if (!page) return fail('内容不存在', 404);

  // 已经认领过的页面只认 openid，口令不再生效
  if (page.owner) {
    const me = await readSession(env, request);
    if (me !== page.owner) return fail('这一页只有主人能看', 403);
    return json({
      id: page.id,
      title: page.title,
      blocks: page.blocks,
      createdAt: page.createdAt,
      views: page.views || 0,
      bare: !!page.bare,
      paged: !!page.paged,
    });
  }

  if (!page.pin) {
    return json({ id: page.id, title: page.title, blocks: page.blocks, createdAt: page.createdAt, bare: !!page.bare, paged: !!page.paged });
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return fail('请求格式不对');
  }

  const check = await checkPin(env, page, String(body.pin || '').trim());
  if (!check.ok) return fail(check.error, 403);

  return json({
    id: page.id,
    title: page.title,
    blocks: page.blocks,
    createdAt: page.createdAt,
    views: page.views || 0,
    bare: !!page.bare,
    paged: !!page.paged,
  });
}

/* --------------------------- 分片上传 --------------------------- */

async function apiInitUpload(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return fail('请求格式不对');
  }

  const contentType = String(body.contentType || '');
  const isImage = contentType.startsWith('image/');
  const isVideo = contentType.startsWith('video/');
  if (!isImage && !isVideo) return fail('只支持图片和视频');

  const size = Number(body.size) || 0;
  if (size <= 0) return fail('文件大小无效');

  const limit = isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (size > limit) {
    return fail(`文件超出上限（${Math.round(limit / 1024 / 1024)}MB）`, 413);
  }

  const key = buildKey(isVideo ? 'video' : 'image', extFor(body.filename, contentType));
  const result = await initUpload(env, {
    key,
    contentType,
    size,
    partSize: body.partSize || PART_SIZE,
  });
  if (result.error) return fail(result.error, 413);
  return json(result);
}

async function apiPutPart(request, env, url) {
  const key = url.searchParams.get('key') || '';
  const uploadId = url.searchParams.get('uploadId') || '';
  const partNumber = Number(url.searchParams.get('part')) || 0;

  if (!isValidKey(key)) return fail('key 不合法');
  if (!uploadId) return fail('缺少 uploadId');
  if (partNumber < 1 || partNumber > 200) return fail('分片序号不合法');

  const result = await putPart(env, { key, uploadId, partNumber, request });
  if (result.error) return fail(result.error);
  return json(result);
}

async function apiUploadDone(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return fail('请求格式不对');
  }

  const key = String(body.key || '');
  const uploadId = String(body.uploadId || '');
  const parts = Array.isArray(body.parts) ? body.parts : [];
  const partCount = Number(body.partCount) || parts.length;

  if (!isValidKey(key)) return fail('key 不合法');
  if (!uploadId) return fail('缺少 uploadId');
  if (parts.length !== partCount) return fail('分片没收全');

  const result = await completeUpload(env, { key, uploadId, parts, partCount });
  return json(result);
}

async function apiUploadAbort(request, env) {
  let body = {};
  try {
    body = await request.json();
  } catch (e) {}
  return json(await abortUpload(env, { key: String(body.key || ''), uploadId: String(body.uploadId || '') }));
}

async function showPage(id, env, ctx, request) {
  if (!isValidId(id)) return html(renderNotFound(), 404);
  const page = await getPage(env, id);
  if (!page) return html(renderNotFound(), 404);

  // 认领过的页面：只按 openid 判断，浏览器里带 ?t=令牌 看
  if (page.owner) {
    const url = new URL(request.url);
    const queryToken = url.searchParams.get('t') || '';
    const me = queryToken ? await readSessionFromToken(env, queryToken) : await readSession(env, request);
    if (me !== page.owner) {
      return new Response(renderNoAccess(), {
        status: 403,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
  }

  // 带口令的内容：页面源码里不含任何正文，输对口令才吐出来
  if (page.pin && !page.owner) {
    let error = '';
    if (request && request.method === 'POST') {
      let form = null;
      try {
        form = await request.formData();
      } catch (e) {
        form = null;
      }
      const pin = form ? String(form.get('pin') || '').trim() : '';
      if (pin) {
        const check = await checkPin(env, page, pin);
        if (check.ok) {
          if (ctx && ctx.waitUntil) ctx.waitUntil(countView(env, id));
          return new Response(renderPage(page), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
          });
        }
        error = check.error;
      }
    }
    return new Response(renderLocked(id, error), {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  if (ctx && ctx.waitUntil) ctx.waitUntil(countView(env, id));

  return new Response(renderPage(page), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
    },
  });
}

/* ------------------------------ 路由 ------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    try {
      if (path === '/api/page' && request.method === 'POST') {
        return await apiCreatePage(request, env);
      }

      if (path === '/api/wx/login' && request.method === 'POST') {
        return await apiWxLogin(request, env);
      }

      if (path.startsWith('/api/page/') && path.endsWith('/claim') && request.method === 'POST') {
        return await apiClaimPage(
          request,
          path.slice('/api/page/'.length, -'/claim'.length).replace(/\/$/, ''),
          env
        );
      }

      if (path.startsWith('/api/page/') && path.endsWith('/unlock') && request.method === 'POST') {
        return await apiUnlockPage(
          request,
          path.slice('/api/page/'.length, -'/unlock'.length).replace(/\/$/, ''),
          env
        );
      }

      if (path.startsWith('/api/page/') && request.method === 'GET') {
        return await apiGetPage(path.slice('/api/page/'.length).replace(/\/$/, ''), env, request);
      }

      if (path === '/api/up/init' && request.method === 'POST') {
        return await apiInitUpload(request, env);
      }

      if (path === '/api/up/part' && request.method === 'PUT') {
        return await apiPutPart(request, env, url);
      }

      if (path === '/api/up/done' && request.method === 'POST') {
        return await apiUploadDone(request, env);
      }

      if (path === '/api/up/abort' && request.method === 'POST') {
        return await apiUploadAbort(request, env);
      }

      if (path.startsWith('/f/') && (request.method === 'GET' || request.method === 'HEAD')) {
        const key = path.slice(3).replace(/\/$/, '');
        if (!isValidKey(key)) return new Response('Not Found', { status: 404 });
        const res = await readObject(env, key, request);
        return res || new Response('Not Found', { status: 404 });
      }

      if (path.startsWith('/p/')) {
        return await showPage(path.slice(3).replace(/\/$/, ''), env, ctx, request);
      }

      // 全部页面都不该被搜索引擎收录
      if (path === '/robots.txt') {
        return new Response('User-agent: *\nDisallow: /\n', {
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
        });
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response('Not Found', { status: 404 });
    } catch (e) {
      return json({ error: '服务异常：' + (e && e.message ? e.message : 'unknown') }, 500);
    }
  },
};