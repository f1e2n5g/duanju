# REQUIREMENTS · 武凯凯武主群

本文件把《武凯凯武主群_完整规格书_v1.0.md》（下称“规格”）与《Claude实施说明》映射到路由、服务、数据表和验收项。规格原文保存在 `../spec/v1.0/`。字段、枚举、API 路径以规格第 05 部分为唯一契约；默认值以第 06 部分为准；用户后续明确决定优先。

状态列只允许：`未开始` / `进行中` / `已实现（本地验证）` / `已实现（staging 验证）` / `外部阻塞`。“写了测试”不等于“通过”；“本地 miniflare 通过”不等于“远端 D1 验证”。

## 0. 冲突与偏差登记

| 编号 | 规格要求 | 实施选择 | 理由 / 后续 |
|---|---|---|---|
| DEV-01 | 密码使用受维护库的安全哈希 | WebCrypto PBKDF2-SHA256，100,000 次迭代（Workers 运行时上限），16 字节随机盐，哈希字符串带算法与参数前缀 | Workers 不支持原生 argon2/bcrypt；格式带版本，可在登录时透明升级到 argon2id(WASM)。详见 `docs/DECISIONS.md` |
| DEV-02 | 关键并发须在真实 D1 验证 | P0 先用 miniflare（workerd + 本地 SQLite）跑集成测试；远端 D1 测试脚本另列 | 远端 D1 需要 Cloudflare 账号资源，创建前需站主同意 |
| DEV-03 | 管理员 MFA 用经验证实现 | TOTP（RFC 6238）使用 `otpauth` 库；密钥以 AES-GCM（`MFA_ENCRYPTION_KEY` secret）加密保存；恢复码只存 SHA-256 哈希 | |

## 1. 阶段与范围

| 阶段 | 可验证成果 | 状态 |
|---|---|---|
| A 基础 | 构建、staging/production 绑定模板、迁移、品牌布局、一次性 Owner 初始化、邀请/登录/MFA/RBAC、审计 | 已实现（本地验证；远端 D1 SQL 层已验证；staging 已部署） |
| B 官方内容 | 作品/集数、上传隔离区、离线 FFmpeg 工具、处理任务、审核版本、发布、受控 HLS 播放 | 已实现（本地验证 + staging 已部署） |
| C 社区 | 点赞、追剧、评论、举报、申诉、粉丝投稿、审核、通知 | 未开始 |
| D 积分 | 签到、日历、积分账本、演示装扮兑换、人工调整申请 | 未开始 |
| E 商业与后台 | 商品版本、测试订单/权益/退款、全部设置、服务状态、审计和运维 | 未开始 |
| F 验收 | 远端 D1 测试、端到端、响应式、可访问性、备份恢复、报告 | 未开始 |
| G 正式接入 | 正式域名、身份/支付/保护、内地交付、发布资料 | 外部阻塞 |

## 2. 服务分层（src/worker）

| 服务 | 职责 | 主要表 |
|---|---|---|
| identity | 账号、密码、会话、MFA、邀请、Owner 初始化 | users, public_identities, sessions, mfa_credentials, mfa_challenges, account_invitations, staff_invitations |
| authz | 权限注册表、角色、范围、附加权限、检查顺序（会话→账号→权限键→范围→业务状态→字段白名单） | staff_memberships, role_assignments, role_scopes, permission_grants, official_badges, identity_delegations |
| content | 作品、集数、内容、版本、审核、发布、下架 | series, contents, episodes, content_revisions, revision_assets, content_series_links, content_episode_links, revision_access_rules, revision_rights, submission_rights, review_records, publication_jobs |
| media | 上传、资产、媒体版本、资源、处理任务、播放会话、进度 | upload_sessions, upload_parts, media_assets, media_versions, media_resources, media_jobs, playback_sessions, watch_progress, service_principals |
| community | 互动目标、点赞、追剧、评论、举报、申诉、通知、工单 | interaction_targets, likes, series_follows, comments, comment_revisions, moderation_actions, reports, appeals, notifications, notification_preferences, support_tickets, ticket_messages |
| points | 签到、积分账户、账本、日计数、规则、人工调整、装扮兑换 | points_accounts, points_policies, check_ins, points_daily_counters, points_ledger, point_adjustment_requests, rewards, reward_versions, reward_redemptions, cosmetic_grants |
| commerce | 商品、订单、占位、支付尝试、回调、收款、退款、商业账本、权益、对账 | products, product_versions, orders, order_items, purchase_reservations, payment_attempts, webhook_inbox, payment_receipts, refunds, commerce_ledger, entitlement_grants, reconciliation_runs, reconciliation_items |
| settings | 设置版本/指针、站点/社区/保护策略、首页、协议、通知模板、服务接入状态 | settings_versions, settings_heads, playback_protection_policies, homepage_versions, homepage_slots, legal_documents, legal_document_versions, notification_templates, notification_jobs, provider_connections |
| audit/ops | 审计、高风险申请、幂等、限流、outbox、后台任务 | audit_events, admin_change_requests, idempotency_records, rate_limit_counters, outbox_events, background_jobs, privacy_requests |

适配器（src/worker/providers）：`StorageProvider`、`MediaProcessor`、`PlaybackProtectionProvider`、`SmsProvider`、`IdentityVerificationProvider`、`PaymentProvider`。未接入的实现返回 `SERVICE_NOT_CONFIGURED`，不伪造成功。

## 3. 前台路由（src/client）

| 路由 | 依赖 API | 阶段 |
|---|---|---|
| `/` 首页 | `GET /site/bootstrap`、`GET /home`、`GET /me/progress` | A（壳）/B |
| `/discover` | `GET /discover` | C |
| `/series/:slug` | `GET /series/by-slug/{slug}`、`GET /series/{id}/episodes` | B |
| `/watch/:episodeId` | `GET /episodes/{id}`、`POST /playback/sessions`、refresh、`PUT /me/progress/{content_id}` | B |
| `/following` | `PUT/DELETE /series/{id}/follow` | C |
| `/community`、`/posts/:id` | `GET /community`、`GET /contents/{id}`、评论 API | C |
| `/submit`、`/me/submissions` | 投稿与上传 API | C |
| `/me`、`/me/check-in`、`/me/points`、`/rewards` | 签到、积分、兑换 API | A（我的）/D |
| `/membership`、`/orders`、`/orders/:id` | 商业 API | E |
| `/notifications`、`/settings/account`、`/help`、`/tickets/:id`、`/legal/:document` | 通知、会话、工单、协议 API | A（账号会话）/C/E |
| `/login`、`/invite/:token`、`/setup/owner`、`/mfa` | 认证 API | A |
| `/admin/*` 独立布局 | `/api/v1/admin/*` | A 起 |

移动端底部导航：首页 / 发现 / 追剧 / 社区 / 我的。

## 4. API（统一 `/api/v1`；媒体字节例外 `/media/sessions/{sessionId}/…`）

阶段 A 实现：

| 接口 | 权限 | 验收 |
|---|---|---|
| `GET /site/bootstrap` | 访客 | 不返回秘密；返回环境、访问模式、功能状态 |
| `POST /auth/owner-bootstrap/accept` | 有效一次性初始化令牌（15 分钟） | ID01 |
| `POST /auth/invitations/accept` | 有效邀请 | ID01 |
| `POST /auth/sessions` | 未登录＋限流 | 统一错误；429 |
| `POST /auth/mfa/verify` | 有效 challenge | 一次使用、过期 |
| `POST /auth/mfa/enrollment`、`POST /auth/mfa/confirm` | 本人近期验证 | 恢复码只显示一次 |
| `DELETE /auth/sessions/current` | 当前会话 | 重复安全 |
| `GET /me`、`GET /me/sessions`、`DELETE /me/sessions/{id}`、`PATCH /me/profile` | 本人 | 401/404/409 |
| `GET /admin/dashboard` | 有效工作人员＋MFA | 按权限裁剪 |
| `GET /admin/staff`、`POST /admin/staff/invitations`、`DELETE /admin/staff/invitations/{id}` | `staff.invite` | 不越级授权 |
| `PATCH /admin/staff/{id}/roles` | `staff.roles.manage`／`staff.owner.manage` | A01、A02、A03、ID02、ID03 |
| `POST /admin/staff/{id}/suspension` | `staff.roles.manage` | 最后 Owner 原子保护；撤销会话 |
| `GET /admin/audit-events` | `audit.read` | A18 |
| `POST /admin/account-invitations` | `user.invite`（Owner/超管） | 邀请观众账号 |

其余接口按规格 05 第 9–12 节，在对应阶段补入并更新 `openapi.yaml`。

## 5. 不变条件 → 实现手段

| 不变条件 | 手段 |
|---|---|
| 至少一位有效 Owner（A02） | SQLite trigger 在撤销 owner 角色、停用工作人员、停用用户时检查剩余有效 Owner，不足则 `RAISE(ABORT,'LAST_OWNER_PROTECTED')`；与变更同一 batch |
| 撤权立即生效（A03） | 每个请求从 D1 读取会话、用户状态、`auth_version`、角色与范围；角色变更提升 `auth_version` 并撤销会话 |
| 禁止自升权 | 服务端比较 actor 与 target；superadmin 不能授予 owner/superadmin |
| 审计只追加 | trigger 禁止 UPDATE/DELETE `audit_events`、`review_records`、`points_ledger`、`commerce_ledger` 等 |
| 邀请/会话只存哈希 | SHA-256(token)；token 32 字节随机 |
| 字段白名单 | zod `.strict()` schema，未知字段 422 |
| CSRF | 写请求要求 `Content-Type: application/json` 且 `Origin` 等于站点来源；Cookie `SameSite=Lax` |
| 签到唯一（A07–A10） | `UNIQUE(user_id,business_date)`、来源键唯一、余额 `CHECK(>=0)`、单 batch |
| 播放授权（PL01–PL05） | 会话路径 Cookie、60 秒 TTL、20 秒续签、每次字节请求校验、资源仅经 `media_resources` 映射 |

## 6. 验收映射

规格 02 §9 的 A01–A18、05 §14 的 12 项补充、06 §12 的总验收表全部登记在 `docs/ACCEPTANCE.md`，每项写明环境、操作、期望、实际证据与状态。

## 7. 外部阻塞（不阻止 P0 代码）

正式角色/演员/海报与成片；运营主体与发行合作方；作品制作地与发布材料；会员价格与退款方案；正式域名与商户；手机与身份服务；DRM 与内地交付供应商；Cloudflare staging 账号资源（D1、R2、Secrets 的创建需站主同意）。
