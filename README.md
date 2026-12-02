<div align="center">

<img src="docs/images/banner.jpg" alt="duanju — 开源短剧与粉丝社区平台" width="100%" />

<h1>duanju · 短剧</h1>

<p><b>一套代码搭起你自己的短剧站：竖屏刷剧、HLS 多画质转码、弹幕社区、小说播客、积分卡牌和完整后台。</b><br/>
全部跑在 Cloudflare 上（Workers + D1 + R2 + Durable Objects），不用自己管服务器。</p>

<p>
<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-a855f7?style=flat-square"></a>
<a href="https://github.com/f1e2n5g/duanju/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/f1e2n5g/duanju/ci.yml?branch=main&style=flat-square&label=CI"></a>
<img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers%20%7C%20D1%20%7C%20R2-F38020?style=flat-square&logo=cloudflare&logoColor=white">
<img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black">
<img alt="Hono" src="https://img.shields.io/badge/Hono-4-E36002?style=flat-square&logo=hono&logoColor=white">
<img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white">
<img alt="Tests" src="https://img.shields.io/badge/tests-404%20passing-22c55e?style=flat-square">
<a href="CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-ec4899?style=flat-square"></a>
</p>

<p>
<a href="#-功能一览">功能</a> ·
<a href="#-截图">截图</a> ·
<a href="#-架构">架构</a> ·
<a href="#-快速开始">快速开始</a> ·
<a href="#-部署">部署</a> ·
<a href="#-参与贡献">贡献</a>
</p>

</div>

---

## 📸 截图

<img src="docs/images/showcase-mobile.jpg" alt="手机端：竖屏刷剧、剧集详情、贴吧社区、个人中心" width="100%" />

<table>
<tr>
<td width="50%"><img src="docs/images/screenshot-watch.jpg" alt="桌面端播放页" /><p align="center"><sub>桌面端播放页：HLS 自适应画质、弹幕、选集</sub></p></td>
<td width="50%"><img src="docs/images/screenshot-admin-media.jpg" alt="后台媒体处理" /><p align="center"><sub>后台「媒体处理」：上传 → 离线 FFmpeg 转码 → 服务端核验</sub></p></td>
</tr>
</table>

<sub>截图里的剧照、图标与 Logo 都是为开源版本重新用 AI 生成的示例素材，剧集与帖子是示例数据。</sub>

## ✨ 功能一览

<table>
<tr>
<td valign="top" width="33%">

**🎬 短剧播放**
- 首页全屏竖滑刷剧（推荐 / 精选）
- 作品、季、集，正片 / 预告 / 花絮 / 幕后
- HLS 多画质（1080p / 720p / 480p / 360p），AES-128 分片加密
- 签名 Cookie 控制播放权限（公开 / 登录 / 会员）
- 观看进度、追剧、选集、倒序
- 弹幕、清屏、横屏全屏、分享
- 实时「正在看」人数

</td>
<td valign="top" width="33%">

**💬 社区与创作**
- 贴吧：发帖、图片 / 音频、@提及、附投票
- 评论、点赞、举报、申诉
- 粉丝二创投稿、联合投稿、审核流
- 小说连载与阅读器，AI 朗读（TTS）
- 播客上传与播放
- 私信与群聊（Durable Objects 实时）
- 浏览器推送通知

</td>
<td valign="top" width="33%">

**🎁 运营玩法**
- 签到、积分账本、积分商城
- 卡牌盲盒、集卡册、卡牌交换
- 答题抽赏（一番赏）
- 投票、每周必看榜单
- 会员等级与徽章
- AI 续写（按次计费积分）
- 打赏引导

</td>
</tr>
<tr>
<td valign="top">

**🛠 管理后台**
- 工作台待办、实时在线
- 作品与集数、排程发布、下架
- 审核中心（内容 / 二创 / 帖子 / 评论 / 小说）
- 媒体处理任务与处理机凭证
- 会员、客服工单、违规记录
- 站点设置（带版本历史）

</td>
<td valign="top">

**🔐 安全**
- 一次性站主初始化链接，不存在默认密码
- RBAC 角色 + 按作品授权范围
- 管理员 TOTP 二次验证、恢复码
- 敏感操作需要重新验证身份
- 全量审计日志
- CSRF 防护、幂等键、频率限制
- Turnstile 人机验证、IP 封锁名单

</td>
<td valign="top">

**☁️ 部署与运维**
- 一个 Worker 同时提供前端与 API
- D1：91 个只增不删的迁移
- R2：上传隔离区 + 媒体库，均为私有
- 邮件：Cloudflare Email，Resend 备援
- Cron 定时任务、站点统计
- 附带 Android 外壳 App

</td>
</tr>
</table>

## 🏗 架构

```mermaid
flowchart LR
    subgraph Client["浏览器 / Android App"]
        UI["React 19 + Vite<br/>hls.js 播放器"]
    end
    subgraph CF["Cloudflare"]
        W["Worker（Hono）<br/>/api/v1 · 静态资源 · 播放鉴权"]
        D1[("D1<br/>用户 / 内容 / 积分 / 审计")]
        UP[("R2 上传隔离区<br/>原始视频")]
        MED[("R2 媒体库<br/>HLS 分片 + 封面")]
        DO["Durable Objects<br/>私信 / 群聊"]
    end
    MW["离线处理机<br/>FFmpeg + wkkw-media.mjs"]

    UI -- "API / 分片上传" --> W
    UI -- "签名 Cookie 拉流" --> W
    W --> D1
    W --> UP
    W --> MED
    W <--> DO
    MW -- "领取任务 · 下载源文件" --> W
    MW -- "上传 HLS · 提交核验" --> W
```

**一支影片从上传到可以播放：**

```mermaid
sequenceDiagram
    autonumber
    participant A as 运营（后台）
    participant W as Worker
    participant R as R2
    participant M as 处理机（FFmpeg）
    A->>W: 建立上传（分片，最大 32 MiB/片）
    A->>W: PUT 各分片
    W->>R: 写入上传隔离区
    A->>W: 完成上传
    W->>W: 读文件头判断真实格式，建立转码任务
    M->>W: 领取任务（处理机凭证）
    M->>R: 下载源文件
    M->>M: ffprobe → 按源清晰度生成多档 HLS（不放大）
    M->>W: 上传分片与清单，计算 SHA-256
    W->>W: 核验通过 → 媒体版本 ready
    A->>W: 送审 → 审核 → 发布 / 排程
```

## 🧰 技术栈

| 层 | 选型 |
|---|---|
| 运行时 | Cloudflare Workers（`nodejs_compat`）、Static Assets、Cron Triggers |
| 数据 | D1（SQLite）、R2（私有）、Durable Objects（SQLite 存储） |
| API | [Hono](https://hono.dev) 4，[Zod](https://zod.dev) 4 校验，OpenAPI 描述见 [`openapi.yaml`](openapi.yaml) |
| 前端 | React 19、React Router、Vite、[hls.js](https://github.com/video-dev/hls.js) |
| 媒体 | FFmpeg / ffprobe，H.264 + AAC HLS，配方 `hls_h264_v1` |
| 测试 | Vitest + `@cloudflare/vitest-pool-workers`（在 workerd + 本地 D1 中跑集成测试） |
| 移动端 | `android/` WebView 外壳 |

## 🚀 快速开始

需要 Node 22+、pnpm 11+；转码需要本机装好 [FFmpeg](https://ffmpeg.org/download.html)。

```sh
git clone https://github.com/f1e2n5g/duanju.git
cd duanju
pnpm install
cp .dev.vars.example .dev.vars        # 填入随机值（文件内有生成命令）
pnpm db:migrate:local                 # 本地 D1（miniflare）
pnpm bootstrap-owner                  # 打印一次性站主初始化链接（15 分钟有效）
pnpm dev                              # http://localhost:5173
```

打开初始化链接 → 创建站主账号 → 进入 `/admin`。

**放一部剧进去看看：**

1. 后台「作品与集数」新建作品，再建立第 1 集。
2. 在这一集里上传一支 mp4 / mov。
3. 后台「媒体处理」生成处理机凭证，保存到文件，然后在项目目录运行：
   ```sh
   WKKW_MEDIA_TOKEN=$(cat media-token.txt) node scripts/media/wkkw-media.mjs work --server http://localhost:5173
   ```
4. 转码完成后回到这一集：送审 → 审核通过 → 发布，并把作品设为「可见」。首页就会出现这一集。

> 只有一位站主时，系统会以「单人运营模式」允许自审，并如实记录在审计日志里。

清空本地数据：删除 `.wrangler/state` 后重新执行迁移。

## ✅ 测试

```sh
pnpm typecheck
pnpm test          # 在 workerd + 本地 D1 中运行集成测试
```

## ☁️ 部署

1. 建立 Cloudflare 资源：
   ```sh
   wrangler d1 create duanju-staging
   wrangler r2 bucket create duanju-staging-uploads
   wrangler r2 bucket create duanju-staging-media
   ```
2. 把 `wrangler.jsonc` 里的占位值换成你的：`<CLOUDFLARE_ACCOUNT_ID>`、`<D1_STAGING_DATABASE_ID>`、`<TURNSTILE_SITE_KEY>`、`<CF_IP_LIST_ID>`，以及 `duanju.example.com` / `noreply@example.com`。
3. 写入密钥并部署：
   ```sh
   wrangler secret put SESSION_SIGNING_KEY --env staging
   wrangler secret put MFA_ENCRYPTION_KEY --env staging
   wrangler secret put PLAYBACK_SIGNING_KEY_CURRENT --env staging
   pnpm db:migrate:staging
   pnpm build:staging && wrangler deploy --env staging
   pnpm bootstrap-owner -- --env staging --origin https://你的域名
   ```

两个 R2 bucket 保持私有，不开启 `r2.dev`，也不要绑定公开域名，播放一律经过 Worker 鉴权。更多运营说明见 [docs/ADMIN_GUIDE.md](docs/ADMIN_GUIDE.md)。

## 📁 目录

```text
src/client/        前台与后台页面（React）
src/worker/        API 路由、认证与权限、服务、定时任务、Durable Objects
src/shared/        错误码、权限注册表、请求 schema（前后端共用）
migrations/        D1 迁移（只新增，不删除数据）
scripts/           站主初始化、离线媒体处理工具、运维脚本
tests/integration/ 集成测试
android/           Android 外壳 App
docs/              技术决策、验收记录、后台指南、安全报告
```

延伸阅读：[技术决策](docs/DECISIONS.md) · [验收记录](docs/ACCEPTANCE.md) · [安全加固报告](docs/SECURITY_HARDENING_REPORT.md) · [需求映射](REQUIREMENTS.md)

## 🎨 关于素材

本仓库源自一个粉丝社区站点。原站的真人照片、角色插画、贴纸、卡包与收款码**不随本仓库开源**。

- Logo、App 图标、导航与互动图标、等级徽章、示例剧照：为开源版本重新制作，随代码以 MIT 授权提供。
- 答题、卡包、角色头像等其余图片：同尺寸的「短剧」占位图，部署时请换成你有权使用的素材。
- 界面里的站点名称、文案可以在后台设置或源码中修改。

## 🤝 参与贡献

欢迎 Issue 和 PR！开始之前请看 [CONTRIBUTING.md](CONTRIBUTING.md)。发现安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开开 Issue。

如果这个项目对你有帮助，点一个 ⭐ 就是最大的支持。

## 📄 许可证

[MIT](LICENSE)
