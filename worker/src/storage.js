/**
 * 上传目标。
 *
 * 生产的做法是「浏览器/小程序直接传 R2」，Worker 只负责签发一个预签名地址：
 *   - 绕开 Worker 的请求体大小限制（免费版 100MB）
 *   - 大视频不经过服务器中转，也不占 Worker 的 CPU 时间
 *
 * 本地开发用 STORAGE=local，直接把文件写到 .data/files 下，接口形态完全一样，
 * 所以前端代码不用区分环境。
 */

export const MAX_VIDEO_BYTES = 500 * 1024 * 1024; // 500MB
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20MB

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

/**
 * @returns {{key:string, uploadUrl:string, publicUrl:string, method:string, headers:Object}}
 */
export async function createUploadTarget(env, { key, contentType }) {
  if (env.STORAGE === 'local') {
    return {
      key,
      uploadUrl: `/api/upload?key=${encodeURIComponent(key)}`,
      publicUrl: `${env.PUBLIC_BASE || ''}/files/${key}`,
      method: 'PUT',
      headers: { 'Content-Type': contentType || 'application/octet-stream' },
    };
  }

  // 生产：用 R2 的 S3 兼容接口签发预签名 PUT（15 分钟有效）
  const { AwsClient } = await import('aws4fetch');
  const r2 = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto',
  });

  const endpoint =
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/` +
    `${env.R2_BUCKET}/${key}?X-Amz-Expires=900`;

  const signed = await r2.sign(
    new Request(endpoint, { method: 'PUT' }),
    { aws: { signQuery: true } }
  );

  return {
    key,
    uploadUrl: signed.url,
    publicUrl: `${env.PUBLIC_BASE}/${key}`,
    method: 'PUT',
    headers: { 'Content-Type': contentType || 'application/octet-stream' },
  };
}

/** 本地开发：接收 PUT 写盘 */
export async function putLocalObject(env, key, request) {
  const buf = await request.arrayBuffer();
  const safeKey = key.replace(/\.\./g, '');
  await env.LOCAL_FS.write(safeKey, new Uint8Array(buf));
  return buf.byteLength;
}