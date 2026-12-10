# 扫码即看 · QR Page

把文字、图片、视频做成**一个二维码**。微信扫一扫、支付宝扫一扫，扫完直接看到内容，不用点链接、不用跳浏览器、不用装 App。

面向场景：发朋友圈、贴海报、印名片、活动现场物料 —— 一个码，图文和视频都在里面。

## 为什么二维码里不直接放内容

先算一笔账：二维码最大容量是 2953 字节。一张手机拍的照片 3MB，一条短视频 50MB。差三个数量级，**任何说"把原图塞进二维码"的方案，本质都是把图压成几十像素的缩略图**。

所以这里的做法是：内容存云端，二维码里只放一个 6 位编码的短链。

这样反而带来两个好处：

- **二维码极度清爽**。`https://域名/p/aB3k9x` 只有 40 来个字符，生成出来是 **29×29 模块**（版本 3），缩到 200 像素还能被识别 —— 见下方测试数据。
- **原图原视频零损失**。文件直传对象存储，扫码打开的是原文件，不做任何转码压缩。

## 它是怎么跑起来的

```
                    ┌──────────────────────────────┐
  手机浏览器          │  Cloudflare Worker           │
  上传文字/图片/视频 ─►│  /api/sign   签发直传地址     │
                    │  /api/page   保存内容并返回短链│
                    └───────┬──────────────┬───────┘
                            │              │
                  预签名直传 │              │ 读写内容
                            ▼              ▼
                      ┌──────────┐   ┌──────────┐
                      │ R2 对象存储│   │    KV    │
                      └──────────┘   └──────────┘
                            │
   微信/支付宝扫一扫 ───────►│  GET /p/{id}  → 服务端直出 HTML
                            ▼
                     直接看到图文 + 视频
```

三个关键设计：

1. **大文件不经过服务器**。Worker 只签发 15 分钟有效的预签名 URL，浏览器直接 PUT 到 R2。500MB 视频也不占 Worker 的请求体（免费版上限 100MB）和 CPU 时间。
2. **展示页服务端渲染**。`GET /p/{id}` 直接返回拼好的 HTML，零 JS 依赖。微信和支付宝的内置浏览器都能秒开，不会出现白屏等 JS 执行。
3. **一个码两端通吃**。码里是标准 https 链接，微信、支付宝、系统相机扫出来都是同一套 H5，行为一致。

## 二维码可扫性（有测试数据）

`npm test` 里会真的把短链生成二维码、渲染成图、再用解码库扫回来：

| 场景 | 结果 |
| --- | --- |
| 模块数 | 29×29（版本 3，纠错 M） |
| 原始尺寸识别 | ✅ |
| 缩到 200px | ✅ |
| 缩到 150px | ✅（极限余量） |

对比一下：如果硬把图片塞进二维码，会是 133×133 甚至 173×173 模块，屏幕上扫十次有三次失败。这就是"清晰好扫"的来源 —— 少装东西，才能扫得动。

## 目录结构

```
qr-page/
├── worker/                Cloudflare Worker（后端 + 展示页渲染）
│   ├── src/index.js       路由与接口
│   ├── src/render.js      展示页 HTML（服务端直出）
│   ├── src/storage.js     预签名上传（本地模式会退化成写磁盘）
│   ├── src/store.js       内容读写（KV）
│   ├── src/ids.js         6 位短 id
│   └── wrangler.toml
├── web/                   上传端 H5（纯静态，无构建）
│   ├── index.html
│   ├── app.js             分块编辑 + 带进度上传 + 本地生成二维码
│   └── vendor/qrcode.js   qrcode-generator（MIT）
├── miniprogram/           微信小程序
│   ├── pages/create/      创建内容
│   ├── pages/view/        扫码查看
│   └── utils/             接口封装、二维码绘制
└── dev/                   本地开发与测试
    ├── server.js          把 Worker 跑在 node:http 上
    └── e2e.test.js        33 项端到端断言
```

## 快速开始（本地）

```bash
npm install
npm start          # → http://localhost:8787
```

打开后就能上传图片视频、生成二维码。本地模式把文件写到 `.data/`，内容存在磁盘 KV 里，不需要任何云账号。

跑测试：

```bash
npm test
```

33 项断言，覆盖建内容、参数校验、XSS 转义、上传签名、超限拒绝、404、以及**二维码在 200px / 150px 下仍可被识别**。

## 部署到 Cloudflare

1. 建 KV 与 R2

```bash
npx wrangler kv namespace create KV          # 拿到 id 填进 wrangler.toml
npx wrangler r2 bucket create qr-page
```

2. 给 R2 开公开访问（自定义域名或 `r2.dev`），把域名填到 `PUBLIC_BASE`。

3. 建 R2 API Token（对象读写权限），设置密钥：

```bash
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
```

4. 部署

```bash
npx wrangler deploy --config worker/wrangler.toml
```

5. R2 的 CORS 需要允许你的站点发 PUT 请求：

```json
[{ "AllowedOrigins": ["https://你的域名"], "AllowedMethods": ["PUT", "GET"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600 }]
```

## 小程序

```bash
# 微信开发者工具 → 导入项目 → 目录选 miniprogram/
```

- 改 `miniprogram/utils/config.js` 里的 `BASE_URL` 为你的 Worker 域名
- `project.config.json` 里的 `appid` 换成自己的（现在是 `touristappid` 游客模式）
- 正式发布前，把域名加到小程序后台「开发管理 → 服务器域名 → request 合法域名」

小程序内单文件上限 100MB，更大的视频走网页端（支持到 500MB）。

## 成本

跑在免费额度里基本不花钱：

| 资源 | 免费额度 |
| --- | --- |
| Workers | 10 万次请求/天 |
| KV | 10 万次读/天、1000 次写/天 |
| R2 | 10GB 存储，**出网流量免费** |

R2 出网不收费这点很关键：视频被反复播放也不会产生流量账单。

## 已知限制

- 二维码是**标准 https 短链**。微信扫普通链接会打开内置浏览器，顶部有一条"网页由 xxx 提供"的地址栏。想让它直接进小程序页面、去掉这条栏，需要把域名 ICP 备案，然后在微信后台配置「扫普通链接二维码打开小程序」—— 代码不用改，只改配置。
- 内容谁都能看，没有密码保护、没有过期时间、没有删除入口（后续可加）。
- 一个码对应一份内容，改内容要重新生成码。

## Roadmap

- [ ] 内容编辑与删除（管理口令）
- [ ] 访问密码 / 有效期
- [ ] 小程序端大文件分片上传
- [ ] 微信「扫普通链接二维码打开小程序」配置指引
- [ ] 访问统计看板

## 许可

MIT。第三方库 `qrcode-generator`（MIT, Kazuhiko Arase）已内联在 `web/vendor` 与 `miniprogram/vendor`。

---

如果这个项目帮你省了半天时间，点个 ⭐ 就是最好的支持。