# duanju · 短剧与粉丝社区平台

开源的短剧／短视频与粉丝社区平台：作品与分集、分片上传与离线 FFmpeg 转码（HLS 多画质）、受控播放、评论弹幕、社区与私信、积分商城与卡牌、问答抽赏、后台审核与 RBAC、站点统计等。

技术栈：Cloudflare Workers + Static Assets + D1 + 私有 R2 + Durable Objects；前端 React + Vite；API 使用 Hono（`/api/v1`）。

> **关于素材**：本仓库源自「武凯凯武主群」站点。原站的角色插画、真人照片、贴纸、卡包与收款码等素材**不随本仓库开源**，已替换为同尺寸的占位图（`public/art`、`public/icons`、`public/cards`、`public/quiz` 部分文件，以及 `android/` 内图片）。部署自己的站点时请换成你有权使用的素材。
>
> **部署前请替换占位值**：`wrangler.jsonc` 中的 `<CLOUDFLARE_ACCOUNT_ID>`、`<D1_STAGING_DATABASE_ID>`、`<TURNSTILE_SITE_KEY>`、`<CF_IP_LIST_ID>` 及 `duanju.example.com` / `noreply@example.com`；`migrations/0045_ip_blocks.sql` 内的 IP 为文档示例地址（RFC 5737）。

需求映射见 [REQUIREMENTS.md](REQUIREMENTS.md)，验收记录见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)，技术决策见 [docs/DECISIONS.md](docs/DECISIONS.md)。

## 当前进度

| 阶段 | 状态 |
|---|---|
| A 基础：迁移、站主初始化、邀请、登录、TOTP 二次验证、RBAC、审计、后台工作人员管理 | 已实现，staging 已部署 |
| B 官方内容：作品/集数、分片上传、离线 FFmpeg 处理工具、版本审核、发布/排程/下架、受控 HLS 播放、观看进度 | 已实现，staging 已部署 |
| C–G | 未开始 |

staging：https://wkkw-web-staging.<your-subdomain>.workers.dev（邀请制）。操作说明见 [docs/ADMIN_GUIDE.md](docs/ADMIN_GUIDE.md)。

## 本地开发

需要 Node 22+、pnpm 10+。

```sh
pnpm install
cp .dev.vars.example .dev.vars        # 填入随机值（文件内有生成命令）
pnpm db:migrate:local                 # 本地 D1（miniflare）
pnpm bootstrap-owner                  # 打印一次性站主初始化链接（15 分钟）
pnpm dev                              # http://localhost:5173
```

打开初始化链接 → 创建站主账号 → 用验证器 App 绑定二次验证 → 保存恢复码 → 进入 `/admin`。

清空本地数据：删除 `.wrangler/state` 后重新执行迁移。

## 测试

```sh
pnpm typecheck
pnpm test          # 在 workerd + 本地 D1 中运行集成测试
```

本地测试不等于远端 D1 验证；远端并发/回滚测试在 staging 资源建立后执行（见 ACCEPTANCE）。

## 部署到 staging（已建立：D1 wkkw-staging、R2 wkkw-staging-uploads / wkkw-staging-media）

首次建立资源的步骤（已执行，供重建参考）：

```sh
wrangler d1 create wkkw-staging                 # 把返回的 database_id 填入 wrangler.jsonc env.staging
wrangler r2 bucket create wkkw-staging-uploads
wrangler r2 bucket create wkkw-staging-media
wrangler secret put SESSION_SIGNING_KEY --env staging
wrangler secret put MFA_ENCRYPTION_KEY --env staging
wrangler secret put PLAYBACK_SIGNING_KEY_CURRENT --env staging
pnpm db:migrate:staging
pnpm build:staging && wrangler deploy --env staging
pnpm bootstrap-owner -- --env staging --origin https://wkkw-web-staging.<账户子域>.workers.dev
```

两个 R2 bucket 保持私有，不开启 `r2.dev`，不绑定公开自定义域名。

## 目录

```text
src/client/        前台、后台页面
src/worker/        API（routes）、认证与权限（auth）、工具（lib）、适配器（providers）、定时任务（jobs）
src/shared/        错误码、权限注册表、请求 schema（前后端共用）
migrations/        D1 迁移（只新增，不删除数据）
scripts/           bootstrap-owner；后续加入 media/ 与 operations/
tests/integration/ 集成测试
docs/              决策、验收
```

## 许可证

[MIT](LICENSE)。占位图之外的原站素材不在授权范围内。
