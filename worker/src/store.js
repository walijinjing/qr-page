/**
 * 内容存储。
 * 生产环境用 Cloudflare KV（免费额度每天 10 万次读、1000 次写）；
 * 本地开发用 dev/server.js 提供的磁盘 KV，接口保持一致：get / put。
 */

export async function getPage(env, id) {
  const raw = await env.KV.get('page:' + id, 'json');
  return raw || null;
}

export async function putPage(env, page) {
  await env.KV.put('page:' + page.id, JSON.stringify(page));
}

export async function countView(env, id) {
  // 浏览量不做强一致，失败不影响主流程
  try {
    const page = await getPage(env, id);
    if (!page) return;
    page.views = (page.views || 0) + 1;
    await putPage(env, page);
  } catch (e) {
    // 忽略
  }
}