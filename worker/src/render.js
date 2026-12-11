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
    // 包一层链接：JS 正常时是浮层放大，JS 失效时也能直接打开原图
    return `<figure class="m"><a class="zoom" href="${escapeHtml(src)}" target="_blank" rel="noopener"><img src="${escapeHtml(src)}" alt="${escapeHtml(
      block.alt || ''
    )}" loading="lazy"></a></figure>`;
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
.zoom{display:block;cursor:zoom-in;-webkit-tap-highlight-color:transparent}
.lb{position:fixed;inset:0;z-index:99;display:flex;align-items:center;justify-content:center;
  background:rgba(8,10,14,.95);opacity:0;pointer-events:none;transition:opacity .18s ease}
.lb.on{opacity:1;pointer-events:auto}
.lb img{max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;display:block}
.lb-x{position:fixed;top:14px;right:14px;width:38px;height:38px;border:0;border-radius:50%;
  background:rgba(255,255,255,.16);color:#fff;font-size:22px;line-height:38px;text-align:center;cursor:pointer}
.lock{display:flex;gap:10px;margin-top:6px}
.lock input{
  flex:1;min-width:0;padding:12px 14px;font-size:16px;border-radius:12px;
  border:1px solid #dfe2e8;background:#fff;color:#171a20;letter-spacing:.18em;
}
.lock input:focus{outline:none;border-color:#3b6ef5}
.lock button{
  padding:12px 20px;font-size:15px;border:0;border-radius:12px;background:#171a20;color:#fff;cursor:pointer;
}
.lock button:active{opacity:.86}
.lockerr{color:#d94040;font-size:14px;margin:0 0 12px}
.dimtxt{color:#9aa0ab;font-size:14px;margin:0 0 18px}
@media (prefers-color-scheme:dark){
  .lock input{background:#11141a;border-color:#2c313b;color:#e8eaef}
  .lock button{background:#e8eaef;color:#171a20}
}
.foot{max-width:680px;margin:0 auto;padding:18px;text-align:center;font-size:12px;color:#a8adb8;line-height:1.7}
/* 纯图模式：不显示标题、日期、页脚，图片铺满 */
body.bare{background:#fff}
body.bare .wrap{max-width:100%;padding:0}
body.bare .card{background:transparent;border-radius:0;padding:0;box-shadow:none}
body.bare .m{margin:0}
body.bare .m img,body.bare .m video{border-radius:0}
body.bare .t{margin:16px 16px 0}
/* 一屏一张：上下滑动翻页，每张完整显示不裁切 */
body.paged{overflow:hidden}
body.paged .wrap{max-width:100%;height:100vh;padding:0;overflow-y:auto;scroll-snap-type:y mandatory;-webkit-overflow-scrolling:touch}
body.paged .m{height:100vh;margin:0;scroll-snap-align:start;scroll-snap-stop:always;display:flex;align-items:center;justify-content:center;background:#fff}
body.paged .m img,body.paged .m video{width:auto;max-width:100%;max-height:100vh;height:auto;object-fit:contain;border-radius:0}
@media (prefers-color-scheme:dark){
  body{background:#101216;color:#e8eaef}
  .card{background:#191c22;box-shadow:none}
  .t{color:#cfd4de}
  .meta{color:#7b8291}
  body.bare{background:#0e1015}
}
`;

const ZOOM_JS = `<script>
(function(){
  var lb=null,im=null;
  function walk(el){
    while(el&&el!==document.body){
      if(el.className&&(' '+el.className+' ').indexOf(' zoom ')>-1) return el;
      el=el.parentNode;
    }
    return null;
  }
  function close(){
    if(!lb) return;
    lb.className='lb';
    document.body.style.overflow='';
  }
  function open(src){
    if(!lb){
      lb=document.createElement('div');lb.className='lb';
      im=document.createElement('img');
      var x=document.createElement('button');x.className='lb-x';x.setAttribute('aria-label','关闭');
      x.innerHTML='&times;';
      lb.appendChild(im);lb.appendChild(x);
      document.body.appendChild(lb);
      lb.addEventListener('click',function(e){
        if(e.target===lb||e.target.className==='lb-x') close();
      });
      document.addEventListener('keydown',function(e){ if(e.keyCode===27) close(); });
    }
    im.src=src;lb.className='lb on';document.body.style.overflow='hidden';
  }
  document.addEventListener('click',function(e){
    var a=walk(e.target);
    if(!a) return;
    if(e.preventDefault) e.preventDefault();
    open(a.getAttribute('href'));
  },false);
})();
</script>`;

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

  // 纯图模式：页面上只有图片，没有标题、日期、页脚，连 <title> 和摘要都不写
  if (page.bare) {
    const bodyClass = page.paged ? 'bare paged' : 'bare';
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#ffffff">
<title></title>
<meta name="robots" content="noindex,nofollow,noarchive">
<style>${CSS}</style>
</head>
<body class="${bodyClass}">
<div class="wrap">
  <article>
${blocks}
  </article>
</div>
${ZOOM_JS}
</body>
</html>`;
  }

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
<meta name="robots" content="noindex,nofollow,noarchive">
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
${ZOOM_JS}
</body>
</html>`;
}

/** 需要口令才能看：这个页面源码里不含任何正文内容 */
export function renderLocked(id, error) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>需要口令</title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>这是一份私密内容</h1>
    <p class="dimtxt">输入 4-8 位口令查看。内容不在页面源码里，输对才会下发。</p>
    ${error ? `<p class="lockerr">${escapeHtml(error)}</p>` : ''}
    <form class="lock" method="post" action="/p/${escapeHtml(id)}">
      <input name="pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8"
             autocomplete="off" placeholder="输入口令" required autofocus>
      <button type="submit">打开</button>
    </form>
  </div>
</div>
<div class="foot">扫码即看 · 私密内容</div>
</body>
</html>`;
}

/** 认领过的页面：不是本人打的，什么都不给 */
export function renderNoAccess() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow,noarchive">
<title></title>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>只有本人能看</h1>
    <p class="dimtxt">这一页绑定了主人的微信，其他人打开不会有内容。</p>
  </div>
</div>
</body>
</html>`;
}

/** 一次性内容已经被看过了：什么都不给，连标题都不吐 */
export function renderConsumed() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#ffffff">
<meta name="robots" content="noindex,nofollow,noarchive">
<title></title>
<style>${CSS}
.done{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
  text-align:center;padding:32px;gap:10px}
.done h1{font-size:19px;margin:0;font-weight:600}
.done p{margin:0;color:#9aa0ab;font-size:14px;line-height:1.7}
</style>
</head>
<body>
<div class="done">
  <h1>这份内容已经看过了</h1>
  <p>一次性链接，打开过一次就失效。</p>
</div>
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