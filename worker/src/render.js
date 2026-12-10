/** 展示页：服务端直接吐 HTML，扫完立刻看到内容，不依赖前端 JS 渲染 */

export function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(u) {
  if (typeof u !== 'string') return '';
  // 只允许 http(s) 和站内相对路径，挡掉 javascript: 之类的注入
  if (/^https?:\/\//i.test(u) || /^\/[^/]/.test(u)) return u;
  return '';
}

function renderBlock(block) {
  if (!block || !block.type) return '';

  if (block.type === 'text') {
    const text = escapeHtml(block.text);
    return `<p class="t">${text}</p>`;
  }

  if (block.type === 'image') {
    const src = safeUrl(block.url);
    if (!src) return '';
    return `<figure class="m"><img src="${escapeHtml(src)}" alt="${escapeHtml(
      block.alt || ''
    )}" loading="lazy"></figure>`;
  }

  if (block.type === 'video') {
    const src = safeUrl(block.url);
    if (!src) return '';
    const poster = safeUrl(block.poster);
    const posterAttr = poster ? ` poster="${escapeHtml(poster)}"` : '';
    return `<figure class="m"><video src="${escapeHtml(
      src
    )}"${posterAttr} controls playsinline webkit-playsinline preload="metadata"></video></figure>`;
  }

  return '';
}

function formatDate(ts) {
  try {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate()
    ).padStart(2, '0')}`;
  } catch (e) {
    return '';
  }
}

const CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{
  background:#f5f6f8;color:#1b1d23;
  font:16px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  -webkit-text-size-adjust:100%;
}
.wrap{max-width:680px;margin:0 auto;padding:20px 18px 56px}
.card{background:#fff;border-radius:18px;padding:26px 22px;box-shadow:0 2px 18px rgba(20,24,40,.06)}
h1{font-size:24px;line-height:1.4;margin:0 0 10px;letter-spacing:.2px;word-break:break-word}
.meta{font-size:13px;color:#9aa0ab;margin-bottom:22px;display:flex;gap:14px;flex-wrap:wrap}
.t{font-size:16px;line-height:1.85;margin:0 0 18px;white-space:pre-wrap;word-break:break-word;color:#33373f}
.t:last-child{margin-bottom:0}
.m{margin:0 0 18px}
.m:last-child{margin-bottom:0}
.m img,.m video{display:block;width:100%;height:auto;border-radius:12px;background:#0e1015}
.foot{max-width:680px;margin:0 auto;padding:18px;text-align:center;font-size:12px;color:#a8adb8;line-height:1.7}
@media (prefers-color-scheme:dark){
  body{background:#101216;color:#e8eaef}
  .card{background:#191c22;box-shadow:none}
  .t{color:#cfd4de}
  .meta{color:#7b8291}
}
`;

export function renderPage(page) {
  const title = escapeHtml(page.title || '未命名内容');
  const blocks = (page.blocks || []).map(renderBlock).join('\n');
  const date = formatDate(page.createdAt);
  const views = page.views ? `<span>${page.views} 次浏览</span>` : '';
  const desc = (page.blocks || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join(' ')
    .slice(0, 80);

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#ffffff">
<title>${title}</title>
<meta name="description" content="${escapeHtml(desc)}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${escapeHtml(desc)}">
<meta property="og:type" content="article">
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>${title}</h1>
    <div class="meta"><span>${date}</span>${views}</div>
    <article>
${blocks}
    </article>
  </div>
</div>
<div class="foot">扫码即看 · 图文与视频直达</div>
</body>
</html>`;
}

export function renderNotFound() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>内容不存在</title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>内容不存在</h1>
    <p class="t">这个二维码对应的内容可能已被删除，或者链接输错了。</p>
  </div>
</div>
</body>
</html>`;
}