import { createId, isValidId } from './ids.js';
import { getPage, putPage, countView } from './store.js';
import {
  createUploadTarget,
  putLocalObject,
  buildKey,
  extFor,
  MAX_VIDEO_BYTES,
  MAX_IMAGE_BYTES,
} from './storage.js';
import { renderPage, renderNotFound } from './render.js';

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

/* ---------------------------- 内容校验 ---------------------------- */

const MAX_BLOCKS = 30;
const MAX_TEXT = 5000;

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
  return { title, blocks };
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

  await putPage(env, page);

  const origin = new URL(request.url).origin;
  return json({
    id: page.id,
    url: `${origin}/p/${page.id}`,
    title: page.title,
    blockCount: page.blocks.length,
  });
}

async function apiGetPage(id, env) {
  if (!isValidId(id)) return fail('内容不存在', 404);
  const page = await getPage(env, id);
  if (!page) return fail('内容不存在', 404);
  return json({
    id: page.id,
    title: page.title,
    blocks: page.blocks,
    createdAt: page.createdAt,
    views: page.views || 0,
  });
}

async function apiSign(request, env) {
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
  const target = await createUploadTarget(env, { key, contentType });
  return json(target);
}

async function localUpload(request, env, url) {
  if (env.STORAGE !== 'local') return fail('未开启本地上传', 403);
  const key = url.searchParams.get('key') || '';
  if (!key || key.includes('..')) return fail('key 不合法');
  const size = await putLocalObject(env, key, request);
  return json({ ok: true, size });
}

async function showPage(id, env, ctx) {
  if (!isValidId(id)) return html(renderNotFound(), 404);
  const page = await getPage(env, id);
  if (!page) return html(renderNotFound(), 404);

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

      if (path.startsWith('/api/page/') && request.method === 'GET') {
        return await apiGetPage(path.slice('/api/page/'.length).replace(/\/$/, ''), env);
      }

      if (path === '/api/sign' && request.method === 'POST') {
        return await apiSign(request, env);
      }

      if (path === '/api/upload' && request.method === 'PUT') {
        return await localUpload(request, env, url);
      }

      if (path.startsWith('/p/')) {
        return await showPage(path.slice(3).replace(/\/$/, ''), env, ctx);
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