/**
 * 本地开发服务器：把 Cloudflare Worker 的 fetch handler 跑在 node:http 上。
 *
 * 好处是本地和线上跑的是同一份 worker/src/index.js，
 * 不会出现"本地能跑、部署就挂"的情况。
 *
 * 用法：npm start  →  http://localhost:8787
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const DATA = path.join(ROOT, '.data');
const KV_DIR = path.join(DATA, 'kv');
const FILES_DIR = path.join(DATA, 'files');
const PARTS_DIR = path.join(DATA, 'parts');
const PORT = Number(process.env.PORT) || 8787;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.ico': 'image/x-icon',
};

/* ---------------------------- 磁盘 KV ---------------------------- */

const kv = {
  async get(key, type) {
    try {
      const raw = await fs.readFile(path.join(KV_DIR, key.replace(/[:/]/g, '_') + '.json'), 'utf8');
      return type === 'json' ? JSON.parse(raw) : raw;
    } catch (e) {
      return null;
    }
  },
  async put(key, value) {
    await fs.mkdir(KV_DIR, { recursive: true });
    await fs.writeFile(path.join(KV_DIR, key.replace(/[:/]/g, '_') + '.json'), value, 'utf8');
  },
  async delete(key) {
    try {
      await fs.unlink(path.join(KV_DIR, key.replace(/[:/]/g, '_') + '.json'));
    } catch (e) {
      /* 本来就不存在 */
    }
  },
};

/* --------------------------- 本地文件存储 --------------------------- */

const localFs = {
  async write(relKey, bytes) {
    const target = path.join(FILES_DIR, relKey);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
  },
  async read(relKey) {
    return fs.readFile(path.join(FILES_DIR, relKey));
  },

  /* ---------------- 分片：先落临时目录，合并时拼成完整文件 ---------------- */

  async writePart(uploadId, partNumber, bytes) {
    const dir = path.join(PARTS_DIR, String(uploadId).replace(/[^\w-]/g, ''));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, String(partNumber).padStart(5, '0')), bytes);
  },

  async mergeParts(uploadId, relKey, partCount) {
    const dir = path.join(PARTS_DIR, String(uploadId).replace(/[^\w-]/g, ''));
    const target = path.join(FILES_DIR, relKey);
    await fs.mkdir(path.dirname(target), { recursive: true });

    const handle = await fs.open(target, 'w');
    let size = 0;
    try {
      for (let i = 1; i <= partCount; i++) {
        const buf = await fs.readFile(path.join(dir, String(i).padStart(5, '0')));
        await handle.write(buf);
        size += buf.byteLength;
      }
    } finally {
      await handle.close();
    }
    await fs.rm(dir, { recursive: true, force: true });
    return size;
  },

  async dropParts(uploadId) {
    const dir = path.join(PARTS_DIR, String(uploadId).replace(/[^\w-]/g, ''));
    await fs.rm(dir, { recursive: true, force: true });
  },
};

/* ----------------------------- 静态资源 ----------------------------- */

async function serveStatic(request) {
  const url = new URL(request.url);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';

  // 开发期上传的文件
  if (pathname.startsWith('/files/')) {
    try {
      const buf = await localFs.read(pathname.slice('/files/'.length));
      return new Response(buf, {
        headers: {
          'Content-Type': MIME[path.extname(pathname).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        },
      });
    } catch (e) {
      return new Response('Not Found', { status: 404 });
    }
  }

  const filePath = path.join(WEB, path.normalize(pathname).replace(/^([/\\])+/, ''));
  if (!filePath.startsWith(WEB)) return new Response('Forbidden', { status: 403 });

  try {
    const buf = await fs.readFile(filePath);
    return new Response(buf, {
      headers: { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'text/plain; charset=utf-8' },
    });
  } catch (e) {
    // 前端的 /p/xxx 由 worker 处理，其余未知路径回 index.html
    try {
      const buf = await fs.readFile(path.join(WEB, 'index.html'));
      return new Response(buf, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    } catch (e2) {
      return new Response('Not Found', { status: 404 });
    }
  }
}

const env = {
  STORAGE: 'local',
  PUBLIC_BASE: '',
  R2_BUCKET: 'qr-page',
  KV: kv,
  LOCAL_FS: localFs,
  ASSETS: { fetch: serveStatic },
};

/* ------------------------------ HTTP ------------------------------ */

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(',') : v);
    }

    const request = new Request(url, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });

    const response = await worker.fetch(request, env, {});
    const ab = await response.arrayBuffer();

    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(ab));
  } catch (e) {
    console.error(e);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('服务器错误：' + (e && e.message));
  }
});

server.listen(PORT, () => {
  console.log(`本地开发服务器：http://localhost:${PORT}`);
  console.log(`数据目录：${DATA}`);
});