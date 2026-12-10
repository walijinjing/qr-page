/**
 * 分片上传。
 *
 * 大视频不进服务器内存、也不写进仓库，做法是：
 *   浏览器/小程序把文件切成固定大小的片 → 逐片 PUT 给 Worker
 *   → Worker 边收边写进 R2 的 multipart upload → 最后合并成一个对象。
 *
 * 为什么不签预签名地址让浏览器直传 R2：
 *   1. 小程序没法可靠地做 PUT 直传（wx.request 传 ArrayBuffer 有大小限制）；
 *   2. 预签名要额外在后台生成一对 R2 密钥，部署门槛变高。
 * 分片走 Worker 的好处是两端一套代码、不需要任何密钥，
 * 单片 20MB 也完全在 Workers 免费版 100MB 的请求体上限之内。
 *
 * 本地开发用 STORAGE=local：分片先落到 .data/parts，合并时拼成完整文件，
 * 接口形态和线上完全一致，所以前端代码不用区分环境。
 */

export const MAX_VIDEO_BYTES = 500 * 1024 * 1024; // 500MB
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20MB

export const PART_SIZE = 20 * 1024 * 1024; // 默认 20MB 一片
export const PART_SIZE_MIN = 5 * 1024 * 1024; // R2 要求除最后一片外不小于 5MB
export const PART_SIZE_MAX = 50 * 1024 * 1024;
export const MAX_PARTS = 200;

const EXT_BY_TYPE = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

export function extFor(filename, contentType) {
  const byType = EXT_BY_TYPE[contentType];
  if (byType) return byType;
  const m = /\.([a-z0-9]{2,5})$/i.exec(filename || '');
  return m ? m[1].toLowerCase() : 'bin';
}

export function buildKey(kind, ext) {
  const d = new Date();
  const ym = d.getUTCFullYear() + '' + String(d.getUTCMonth() + 1).padStart(2, '0');
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return `${kind === 'video' ? 'v' : 'i'}/${ym}/${rand}.${ext}`;
}

const KEY_RE = /^[iv]\/\d{6}\/[a-f0-9]{16}\.[a-z0-9]{2,5}$/;

export function isValidKey(key) {
  return KEY_RE.test(String(key || ''));
}

export function clampPartSize(n) {
  const v = Number(n) || PART_SIZE;
  if (v < PART_SIZE_MIN) return PART_SIZE_MIN;
  if (v > PART_SIZE_MAX) return PART_SIZE_MAX;
  return Math.round(v);
}

export function publicUrlFor(env, key) {
  const base = String(env.PUBLIC_BASE || '').replace(/\/+$/, '');
  return base ? `${base}/${key}` : `/f/${key}`;
}

const TYPE_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};

export function contentTypeFor(key) {
  const m = /\.([a-z0-9]+)$/i.exec(key);
  return TYPE_BY_EXT[((m && m[1]) || '').toLowerCase()] || 'application/octet-stream';
}

/**
 * 把文件读出来给浏览器，支持 Range（视频拖动进度条要靠它）。
 *
 * 为什么不用 R2 的公开域名：国内直接访问 *.r2.dev 大概率解析不到，
 * 走同一个域名输出才能保证"页面能打开的地方，图和视频一定也能加载"。
 */
export async function readObject(env, key, request) {
  const rangeHeader = request.headers.get('Range') || '';
  const cache = 'public, max-age=31536000, immutable';

  if (env.STORAGE === 'local') {
    let buf;
    try {
      buf = await env.LOCAL_FS.read(key);
    } catch (e) {
      return null;
    }
    if (!buf) return null;
    return new Response(buf, {
      headers: {
        'Content-Type': contentTypeFor(key),
        'Content-Length': String(buf.byteLength),
        'Cache-Control': cache,
      },
    });
  }

  const obj = rangeHeader
    ? await env.BUCKET.get(key, { range: request.headers })
    : await env.BUCKET.get(key);
  if (!obj) return null;

  const headers = new Headers();
  headers.set('Content-Type', (obj.httpMetadata && obj.httpMetadata.contentType) || contentTypeFor(key));
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', cache);
  headers.set('ETag', obj.httpEtag);

  if (obj.range) {
    const r = obj.range;
    headers.set('Content-Range', `bytes ${r.offset}-${r.offset + r.length - 1}/${obj.size}`);
    headers.set('Content-Length', String(r.length));
    return new Response(obj.body, { status: 206, headers });
  }

  headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

/** 开一个分片上传会话，返回 key / uploadId / 每片大小 */
export async function initUpload(env, { key, contentType, size, partSize }) {
  const ps = clampPartSize(partSize);
  const partCount = Math.max(1, Math.ceil(size / ps));
  if (partCount > MAX_PARTS) return { error: `分片太多（${partCount} 片），请用更大的分片` };

  if (env.STORAGE === 'local') {
    return {
      key,
      uploadId: crypto.randomUUID(),
      partSize: ps,
      partCount,
      publicUrl: publicUrlFor(env, key),
      mode: 'local',
    };
  }

  const mp = await env.BUCKET.createMultipartUpload(key, {
    httpMetadata: { contentType },
  });

  return {
    key,
    uploadId: mp.uploadId,
    partSize: ps,
    partCount,
    publicUrl: publicUrlFor(env, key),
    mode: 'r2',
  };
}

/** 收一片，写进 R2 */
export async function putPart(env, { key, uploadId, partNumber, request }) {
  const buf = await request.arrayBuffer();
  if (!buf.byteLength) return { error: '分片内容为空' };

  if (env.STORAGE === 'local') {
    await env.LOCAL_FS.writePart(uploadId, partNumber, new Uint8Array(buf));
    return { partNumber, etag: `local-${partNumber}-${buf.byteLength}` };
  }

  const mp = env.BUCKET.resumeMultipartUpload(key, uploadId);
  const part = await mp.uploadPart(partNumber, buf);
  return { partNumber, etag: part.etag };
}

/** 合并所有分片 */
export async function completeUpload(env, { key, uploadId, parts, partCount }) {
  if (env.STORAGE === 'local') {
    const size = await env.LOCAL_FS.mergeParts(uploadId, key, partCount);
    return { ok: true, publicUrl: publicUrlFor(env, key), size };
  }

  const mp = env.BUCKET.resumeMultipartUpload(key, uploadId);
  const obj = await mp.complete(
    parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) }))
  );
  return { ok: true, publicUrl: publicUrlFor(env, key), size: obj.size };
}

/** 放弃这次上传（用户删了或者传失败） */
export async function abortUpload(env, { key, uploadId }) {
  if (!uploadId) return { ok: true };
  if (env.STORAGE === 'local') {
    if (env.LOCAL_FS.dropParts) await env.LOCAL_FS.dropParts(uploadId);
    return { ok: true };
  }
  try {
    const mp = env.BUCKET.resumeMultipartUpload(key, uploadId);
    await mp.abort();
  } catch (e) {
    // 已经完成或已丢弃，忽略
  }
  return { ok: true };
}