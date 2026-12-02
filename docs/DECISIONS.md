# 技术决策记录

## D-001 版本锁定（2026-11-19）
wrangler 4.165.0、vite 8.3.8、@cloudflare/vite-plugin 1.70.0、hono 4.13.19、react 19.3.1、react-router 8.5.2、zod 4.6.7、otpauth 9.6.0、hls.js 1.7.4、vitest 4.1.12、@cloudflare/vitest-plugin 1.8.5（原 `@cloudflare/vitest-pool-workers` 已更名弃用）、TypeScript 5.9.3。lockfile 已提交。pnpm 的 minimumReleaseAge 对上述较新版本自动加入了排除列表，见 `pnpm-workspace.yaml`。

## D-002 密码哈希（规格偏差 DEV-01）
Workers 运行时无原生 argon2/bcrypt。使用 WebCrypto PBKDF2-SHA256，100,000 次迭代（Workers 允许的上限），16 字节随机盐。存储格式 `pbkdf2-sha256$迭代$盐$哈希`，可在登录时透明升级。低于 OWASP 对 PBKDF2 的 600,000 次建议，P1 前评估 argon2id(WASM)。
注意：PBKDF2 计算约数十毫秒 CPU，Workers 免费计划的 10ms CPU 上限可能导致登录失败；staging/production 建议使用 Workers 付费计划。

## D-003 二次验证
TOTP（RFC 6238，SHA1/6 位/30 秒，容差 ±1 步），库 `otpauth`。密钥以 AES-256-GCM（`MFA_ENCRYPTION_KEY`）加密存库；记录 `last_used_step` 拒绝重放。10 个恢复码只存 SHA-256、一次使用、只显示一次。提升到 MFA 强度时轮换会话令牌。

## D-004 会话与 CSRF
32 字节随机令牌，库内只存 SHA-256。Cookie `HttpOnly; SameSite=Lax; Path=/`，https 环境加 `Secure`，staging/production 使用 `__Host-` 前缀。每个请求从 D1 读取会话、账号状态、`auth_version`、角色与范围，撤权立即生效。写请求要求 `Origin` 与站点一致（或 `Sec-Fetch-Site: same-origin`）且为 JSON。后台：MFA 会话、12 小时上限、空闲 30 分钟需重新验证；敏感操作需 5 分钟内重新验证。

## D-005 D1 原子性：批次守卫与触发器
D1 batch 是事务，但 `UPDATE … WHERE` 影响 0 行不是错误。做法：
- `batch_guard(code, ok)` 表 + 按错误码的 BEFORE INSERT 触发器。在条件写入后插入 `changes() = 1`，不成立则 `RAISE(ABORT, '<CODE>')`，整个批次回滚，API 映射为对应业务错误。
- 最后站主保护用触发器实现（撤销 owner 角色、停用成员、停用账号、撤销 MFA 时检查 `effective_owners` 视图），所有写入路径都受保护。
- 审计、角色记录禁止删除/篡改（触发器 `APPEND_ONLY`）。
本地 miniflare 已验证；`changes()` 在远端 D1 batch 中的行为须在 staging 复验（ACCEPTANCE OPS-D1）。

## D-006 一次性令牌放在 URL 片段
邀请与站主初始化链接形如 `/invite#token=…`，片段不会发送到服务器、日志或 Referer；页面读取后立即从地址栏清除。

## D-007 观众端暂未提供 QR 码
绑定验证器时显示密钥供手动输入，并提供 `otpauth://` 链接（手机上可直接添加）。如需 QR 码，后续加入自托管生成库，不使用外部 CDN。

## D-008 上传经 Worker 转发的 R2 multipart（规格 03 §4 的等价实现）
浏览器不持有任何 R2 凭证，也不需要 S3 presign 密钥：`POST /api/v1/uploads` 由服务端决定对象 key 并创建 multipart；每个 32 MiB 分片 `PUT /api/v1/uploads/{id}/parts/{n}` 经 Worker 写入私有上传 bucket（低于 Workers 付费计划 100 MB 请求体上限）。每片请求都重新验证登录、归属、状态、期限与分片大小；完成时核对对象大小与文件头真实格式。上传任务有效期 24 小时，过期由定时任务 abort。代价：上传流量经过 Worker（计入请求数，不计 CPU 时长的流式部分）。以后如需浏览器直传，可加 presign 适配器，API 不变。

## D-009 播放资源路径
采用 `/media/sessions/{sessionId}/r/{相对路径}`（规格示例为 `resources/{resource_id}`）。HLS 清单使用相对 URI，嵌套引用自然落在同一会话路径内，无需逐会话改写清单；服务端只按 `(媒体版本, 相对路径)` 查已登记资源，不拼接任意 R2 key。播放 Cookie 为 HMAC(会话, 媒体版本, 到期)，60 秒，Path 限定会话目录。

## D-010 衍生文件上传与文件数上限
处理工具逐个上传衍生文件（≤32 MiB），服务端计算 SHA-256 与登记值比对。版本、任务状态与全部资源登记放在同一 D1 事务中；为控制单次调用查询数，一个版本最多 900 个文件——工具会按时长自动加大分片时长（4 秒起，每次 +2 秒）。

## D-011 播放器
优先浏览器原生 HLS（Safari、新版 Chrome），否则懒加载自托管 hls.js（不使用外部 CDN；CSP 增加 `worker-src blob:`）。清晰度菜单仅在 hls.js 路径显示，原生路径由浏览器自动切换。

## D-012 停用二次验证（站主决定，2026-11-19）
站主明确要求关闭并隐藏二次验证。后台改为仅密码登录；敏感操作（改角色、生成处理凭证、单人审核、修改公开设置）仍需 5 分钟内重新输入密码。密码规则改为至少 8 位且须同时包含英文字母与数字。“有效站主”不再以已绑定验证器为条件（迁移 0003）。MFA 代码与数据表保留，可随时重新启用。风险：后台安全仅依赖密码，建议站主使用独立的长密码。

## D-013 公开观看与开放注册（站主可切换）
`site.public_access` 开启后，未登录访客可浏览目录、刷剧，并匿名观看观看范围为“公开”的集数（规格 03 §6.1 允许免费公开内容签发匿名短期会话）；匿名会话以 HttpOnly 匿名标识 Cookie 归属，同样 60 秒令牌与续签核验。点赞、评论、追剧、签到需登录。`site.registration_mode=open` 开启自助注册（每 IP 每小时 5 次）。两项均仅站主可改，需重新验证并写入历史与审计。
注意：workers.dev 域名在中国内地的可达性未经测试，可能不稳定或被拦截；面向内地正式宣传前建议绑定自有域名并做三网实测。

## D-014 刷剧界面
首页与观看页采用全屏竖向 scroll-snap 滑动（参考短剧 App 的交互方向，不复制任何平台的界面或素材）。只有当前片段建立播放会话，离开即结束会话；浏览器禁止有声自动播放时先静音播放并提示开启声音。

## D-015 全屏与横屏观看
刷剧右侧增加“全屏 / 横屏”按钮（电脑另有 F 键、空格暂停、↑↓ 切集）。优先使用浏览器元素全屏（含水印），横屏影片尝试锁定横向；浏览器不支持（iPhone）或 1.5 秒内未响应时改用“网页全屏”铺满屏幕；竖握手机看横屏影片且无法锁定方向时，将画面旋转 90° 横向显示。全屏期间显示原生控制条（可拖动进度、调音量），固定当前集不重建播放会话。实测：本机 Chrome 桌面与 390px 竖屏模拟；iPhone Safari、Android 实机未测。

## D-016 防下载与防侧录：能做什么、不能做什么（2026-11-19）
已实施：
- 影片始终在私有 R2，只经 `/media/sessions/{id}/r/…` 读取，每次请求校验 60 秒签名 Cookie（HttpOnly，路径限定），无公开 MP4。
- 新处理的影片采用 HLS AES-128 分片加密（每个媒体版本独立密钥），密钥同样只能在有效播放会话内取得、`no-store`。旧影片需“重新处理”才加密。
- 媒体路由拒绝跨站请求（`Sec-Fetch-Site`），加 `Cross-Origin-Resource-Policy: same-origin`；其他网站无法嵌入或盗链。
- 前端：屏蔽右键、长按保存、拖拽；可开关的快捷键屏蔽（F12、Ctrl+Shift+I/J/C、Ctrl+U/S/P）。
- 水印：固定角标“wkkw”+ 移动的“wkkw · 观看识别码”+ 全画面极淡平铺识别码；识别码映射到播放会话与账号，可追溯外流来源。
不能保证：
- 网页无法真正阻止开发者工具或浏览器下载插件抓取正在播放的数据（浏览器能播放，就能被录取）；AES-128 不是 DRM，密钥在播放时会下发到浏览器。
- 网页没有任何 API 能侦测电脑或手机上的录屏软件或系统录屏，也无法阻止外部摄像机拍摄。
- 要让多数系统录屏变黑屏，需要商业 DRM（Widevine/FairPlay/PlayReady，硬件级安全）并接入 DRM 服务商（例如阿里云视频点播私有加密、PallyCon、EZDRM、BuyDRM 等，需付费与另行评估）；适配器接口已预留（PlaybackProtectionProvider）。

## D-017 正式域名 duanju.example.com
staging Worker 绑定自定义域 `duanju.example.com`（example.com 在同一 Cloudflare 账户，DNS 由 Cloudflare 自动创建），`PUBLIC_SITE_ORIGIN` 改为该域名；旧 workers.dev 地址 301 跳转（`run_worker_first: true` 以便页面也跳转），媒体处理工具的内部接口不跳转。
中国内地访问：Cloudflare 免费/付费计划在内地没有节点，访问会走境外节点，速度与稳定性无法保证；`workers.dev` 在内地常被拦截，换用自有域名可改善但不保证。若要稳定的内地访问，需要 ICP 备案 + Cloudflare China Network（企业版）或内地 CDN，须另行决定。

## D-018 邮箱验证注册（Cloudflare Email Service）
已实现：发送 6 位验证码（10 分钟、5 次尝试、每邮箱每分钟 1 封/每天 5 封、每 IP 每小时 10 封）、邮箱验证注册、邮箱登录、找回密码（不泄露邮箱是否注册）。Worker 已配置 `send_email` 绑定 `EMAIL`。
已上线（2026-11-19）：发信域名 example.com（DKIM/SPF 已生效），`EMAIL_FROM = noreply@example.com`；站点注册方式已切为“邮箱验证注册”。
补充：已登录账号可在「账号设置」绑定 / 更换邮箱（先验证当前密码，再向新邮箱发验证码；验证码绑定发起账号，`email_codes.purpose = 'bind'`，迁移 0005）；更换时向旧邮箱发提醒；审计 `user.email_bound` / `user.email_changed`（邮箱脱敏）。开放注册模式下邮箱选填，填写则必须验证。演示账号不能绑定邮箱。
注意：接入时 Cloudflare 会在 `_dmarc.example.com` 添加 `p=reject` 的 DMARC 记录（仅在原本没有时），如 example.com 本身另有发信服务，需先确认其 SPF/DKIM 对齐，否则可能被拒收。

## D-019 内地播放加速（不改变网络架构的部分）
背景：内地观众反映载入卡。实测每个媒体请求都要经 Worker 查 D1（HKG）再读 R2（APAC），节点在境外时单个分片 0.9–1.6 秒。
已做（2026-11-19）：
- 边缘缓存：清单、分片、密钥（≤20MB）整个写入所在 Cloudflare 节点的 Cache API（30 天，键 `/__edge/media/{媒体版本}/{相对路径}`，仅 Worker 内部可读）；每次请求仍校验播放 Cookie，命中时不访问 D1/R2。浏览器缓存策略不变（清单/密钥 no-store，分片 private 1 小时）。响应头 `X-Edge-Cache: HIT|MISS|BYPASS`。同节点实测：分片 0.65s→0.24s，主清单 0.35s→0.21s。
- 起播档位：Worker 输出主清单时把带宽 ≤1.6Mbps 的最高档排第一（原生 HLS 如 iPhone、微信从第一个变体起播），旧视频同样生效。
- 转码阶梯新增 360p（0.6Mbps，main@3.0），仅对新上传/重新处理的视频生效。
- 播放器：hls.js 精简版（含 AES-128，体积 578KB→362KB），与建立会话并行下载；最低档起播、缓冲 45–90 秒、超时与重试放宽，致命网络/解码错误先自动恢复。
- 建立播放会话：限流与内容查询并行，少一次数据库往返。
- 带哈希的静态资源 `/assets/*` 改为 `max-age=31536000, immutable`。
未解决：Cloudflare（非企业版）在内地没有节点，内地用户仍走境外节点，跨境线路高峰丢包无法靠代码消除。根本方案仍是 D-017 所列（ICP 备案 + 内地 CDN，或 Cloudflare China Network），须站主决定。

## D-020 刷剧流包含官方幕后/预告/花絮
问题：后台以“幕后 / 预告 / 花絮”（`official_extra`）建立并发布的影片没有集数，原 `/feed` 只查正片，前台任何页面都看不到。
处理（2026-11-19）：`/feed` 同时返回已发布、影片就绪、所属作品可见的 `official_extra`（`kind: "extra"`，`episode_id: null`），排在该作品正片之后、按发布时间新的在前；前台显示“花絮”而非“第 N 集”，选集面板只列正片，分享链接指向作品页。

## D-021 存储接入状态按真实绑定判断
后台“私有对象存储”原先以 R2 S3 访问密钥（`R2_ACCOUNT_ID` 等，仅为将来浏览器直传预留，代码未使用）判断，导致一直显示“未接入”。实际上传与播放一直经 Worker 绑定读写 R2（`wkkw-staging-uploads` 源文件、`wkkw-staging-media` 转码结果）。现改为按 `UPLOAD_BUCKET` / `MEDIA_BUCKET` 绑定判断，并在总览打开时各列 1 个对象实测连通（可用 / 连接失败）。

## D-022 面向 500+ 同时在线的调整、单支分享、默认有声、追剧封面
流量（2026-11-19）：
- 静态资源 `/assets/*` 不经 Worker（`run_worker_first: ["/*", "!/assets/*"]`），由 `public/_headers` 设长期缓存；不计 Worker 请求。
- 公开观看开关每实例缓存 10 秒（本实例改设置即失效）；未登录访客的 `/feed` 边缘缓存 15 秒（发布后最多 15 秒出现）。
- 播放授权续签 20→30 秒（令牌仍 60 秒）；观看进度 15→30 秒提交一次（观看时长单次上限 40 秒）。
- 内地运营商级 NAT 下多人共用出口 IP：按 /24 的上限放宽（注册 40/时、登录 150/15 分、邮件验证码 60/时、找回 40/时）；匿名播放改按访客 Cookie 200/10 分，同网段总上限 3000/10 分。单账号/单邮箱限制不变。
- 前提：500 人同时观看约每秒 150–200 次 Worker 请求、每天数百万次，必须是 Workers 付费方案（免费方案每天 10 万次、全账户共用）。方案状态需站主在 Cloudflare 后台确认。
分享：`/watch/ct_…` 支持没有集数的官方影片（`/feed?content_id=`），分享与地址栏都指向该支影片；作品页列出“幕后花絮”。
默认有声：刷剧不再默认静音；浏览器禁止有声自动播放时停在首帧显示“点击播放”，点过页面后后续影片直接有声。
追剧：3 列竖版封面宫格；新增 `GET /api/v1/contents/{id}/poster`（已发布内容的 poster.jpg，边缘缓存）。

## D-023 自动播放、防下载、分享连续刷、计数、投稿无门槛、会员管理（2026-11-19）
- 自动播放：先尝试有声；浏览器不允许时静音自动播放（不停在暂停），用户第一次点击页面任意处即自动开声音。浏览器规定无法在用户互动前有声播放。
- 防下载：只有 iOS 用系统原生 HLS；安卓等其他环境一律 hls.js（MSE，视频地址为 blob:），避免小米/UC/QQ 浏览器拿到清单地址提供“下载视频”。媒体接口拒绝直接打开（Sec-Fetch-Mode=navigate / Dest=document）和常见下载器 UA。不要求必带 Fetch Metadata（旧版微信安卓内核不发送）。无法阻止录屏。
- 分享落地页 `/watch/{ep_|ct_}` 载入完整推荐流并定位到该支，上下滑连贯；第一支顶部下拉刷新（重新载入列表）。
- 推荐流返回 `views` / `shares`（content_stats，每人每天每内容计一次），刷剧页显示“N 次播放 · N 次分享”；分享接口返回 `counted`。
- 投稿门槛三项设为 0（直接改库并写入 site_settings_history，原因“站主要求”）；发现页、投稿页、“我的”显示门槛说明文案；投稿仍需审核。
- 会员管理：`/admin/members`；接口 `GET /admin/users`（搜索/状态/排序/分页）、`GET /admin/users/{id}`（积分明细、签到、评论、二创、追剧等）、`POST …/status`（停用即撤销登录）、`POST …/points`（人工调整，需重新验证，写只追加流水）、`POST …/deletion`（需重新验证+输入登录名；匿名化并清除登录名、邮箱、密码、追剧与进度，积分流水与审计保留）。新权限 `user.read`、`user.delete`。工作人员账号不在此处理。

## D-024 注册“操作太频繁”排查：邮件发送额度用完（2026-11-19 23:15）
现象：会员发送注册验证码一直提示“操作太频繁”。
原因：Cloudflare Email Service 当日发送额度用完（过去 24 小时成功发出约 150 封），22:57 起每封都被拒（`E_*_LIMIT_EXCEEDED`），旧代码把它映射成 RATE_LIMITED；会员收不到信反复点击，又叠加触发每邮箱每分钟 1 封、以及按 IPv6 /48 统计的 IP 上限（联通移动网络一个 /48 一小时 106 次）。22:58 后无人注册成功。
处理：
- 站主决定：注册方式暂改为“开放注册”（直接改库 + site_settings_history，version 4）；开放注册页不再显示邮箱，提示注册后到账号设置绑定。额度恢复或改用其他发信服务后可在后台 › 设置 › 注册方式改回“邮箱验证注册”。
- 额度用完改返回 `EMAIL_QUOTA_EXCEEDED`（503，“验证邮件今日发送量已达上限…”），不再显示“操作太频繁”。
- 限流 IP 前缀：IPv6 由 /48 改为 /64（一台设备/一个家庭）。
待办：发信额度上限与恢复时间未能从 API 查到；长期需更大额度的发信服务（如 Resend、阿里云邮件推送）或向 Cloudflare 申请提高额度。

## D-025 安全加固（2026-11-20，结合第三方安全评估报告）
- 明文 HTTP 由 Worker 308 跳转到 HTTPS；Worker 响应与静态 `_headers` 下发 `Strict-Transport-Security: max-age=31536000; includeSubDomains` 与 `Cross-Origin-Opener-Policy: same-origin`（评估 F-01）。
- `/site/bootstrap` 对访客只回传 `environment: "preview" | "production"`、`membership: "unavailable"`；真实环境名与会员测试状态只给工作人员（F-02）。
- `/.env`、`/.git/*`、`*.map`、备份/脚本扩展名、`/wp-*` 等探测路径返回真实 404（F-03）；production 的 `run_worker_first` 与 staging 一致（`/*`、`!/assets/*`），上述跳转与响应头才能覆盖页面请求。
- 落实 D-004 中写明但此前未执行的后台会话限制：在职工作人员的会话 12 小时绝对上限、空闲 30 分钟自动退出（撤销原因 `staff_session_max` / `staff_idle`）。
- 邀请任何工作人员（不只是站主/超管）都需 5 分钟内重新验证密码。
- 二次验证：站主决定对站主 / 超管重新启用，见 D-026。
详见 docs/SECURITY_HARDENING_REPORT.md。

## D-026 站主 / 超管强制二次验证（站主决定，2026-11-20）
取代 D-012 中对站主 / 超管的部分；其他后台角色仍只用密码。
- 拥有 `owner` 或 `superadmin` 角色的账号：未绑定验证器时，后台一律返回 `MFA_REQUIRED`（`reason: enrollment_required`），前端引导到 `/mfa` 绑定；已绑定但本次登录未输入验证码时返回 `MFA_REQUIRED`（`reason: verify_required`）。
- 限制同时加在 `requireStaff` 和权限判断 `decide()` 中，不经过 `requireStaff` 的接口（如官方上传）同样受限。
- 已绑定验证器的工作人员登录返回 `next_step: "mfa_verify"`；验证通过后轮换会话令牌（防会话固定）。
- 已绑定验证器的账号，敏感操作的重新验证需要密码 + 验证码。
- 验证器丢失且恢复码也用完时的应急处理（需 Cloudflare 账号权限）：
  `wrangler d1 execute DB --remote --env staging --command "UPDATE mfa_credentials SET status='revoked', revoked_at=strftime('%s','now')*1000 WHERE user_id=(SELECT id FROM users WHERE login_name='<登录名>') AND status='confirmed'"`
  之后该账号登录会被要求重新绑定。

## D-027 二创上传一直“操作太频繁”排查：失败的上传任务占满名额（2026-11-20 16:45）
现象：会员为二创投稿上传影片，提示“操作太频繁，请稍后再试”，重试一直失败。
原因：该会员前两次上传（23.5 MB .mov，手机端）分片没有传成功，任务停在 `created`；每人同时最多 2 个上传任务、任务有效期 24 小时，之后每次上传都被 `too_many_active_uploads` 拒绝，这个错误没有专用文案，显示成通用的“操作太频繁”。分片失败的具体原因无法确认（没有 Worker 日志权限），推测是手机网络中断或 QQ 内置浏览器丢失请求内容。
处理：
- 新建上传前自动取消本人的旧任务：同一作品的未完成任务（新上传取代它），以及 15 分钟没有进展的任务（同时中止 R2 multipart）。
- 先检查同时上传名额，再计入每小时/每日上传次数，被拒绝的请求不再消耗额度；名额已满时提示“同时最多 2 个影片在上传…”。
- 投稿页分片失败时立即取消该任务，并显示服务端的具体错误；网络中断时提示改用稳定网络或系统浏览器。

## D-028 上传名额后台可调、草稿自动保存、提示就近显示（站主要求，2026-11-20 17:30）
- 新设置 `limits.max_active_uploads`（后台“站点设置 → 频率限制”，默认 2，范围 1–20）：每人同时进行中的上传数。工作人员不受限，与其他频率限制一致。迁移 0012 重建 site_settings 键白名单（套用前备份：`backups/site_settings-before-0012.json`）。
- 投稿编辑页与后台“编辑草稿”改为自动保存：停止输入约 1.2 秒后保存，切到后台、离开页面前也会保存；按“提交审核 / 送审”会先保存未保存的改动再直接送审，不再需要先按“保存”。投稿页影片处理完成后自动挂到草稿。轮询或重新载入时，本地有未保存改动不会被覆盖。
- 提示讯息就近显示（组件 `src/client/components/Autosave.tsx` 的 `Note` / `AutosaveNote`）：上传结果在上传按钮旁、送审结果在送审按钮旁、每项站点设置的保存结果在该项旁边；页面顶部只保留载入失败。已改：投稿新建页、投稿编辑页、后台内容详情页、站点设置页。其他后台页面仍用顶部提示，之后按同样方式改。

## D-029 作品与集数：批量改集数、改类型、彻底删除（站主要求，2026-11-20 17:45）
- 批量改集数 / 调整顺序：`PUT /admin/series/:id/episodes`，先把要改的集挪到临时区间（+1,000,000）再写最终集数，避免唯一约束撞号；与未提交的集撞号直接拒绝。播放链接（episode_id）不变。
- 改类型：`PATCH /admin/contents/:id/type`，官方内容可在正片与花絮（bloopers）/ 预告（trailer）/ 幕后（behind）之间切换（新列 `contents.extra_type`，原有花絮默认 bloopers）。正片改花絮类默认后面集数往前补位；花絮类改正片时集数被占用可选“顺延”。已上线内容改类型需发布权限；已上线花絮改正片须有就绪影片。来源（官方/粉丝）与二创、帖子类型仍不可改。
- 彻底删除：新权限 `content.delete`（仅站主、超管），需重新验证；删集要确认数量并输入“删除”，删作品要输入作品名。一个 D1 批次内删除内容、版本、审核记录、评论、点赞、举报、播放与统计、影片记录；作品连带删除追剧、范围授权，引用的二创保留但解除关联。随后删除 R2 源文件与 HLS 文件。审核记录、处置记录的只追加触发器改为仅在同批次写入 `purge_guard` 时放行；操作写入 audit_events（仍不可删）。迁移 0013；套用前整库备份 `backups/d1-full-before-0012-0013.sql`。
