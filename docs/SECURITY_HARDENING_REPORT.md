# 武凯凯武主群 · 安全防护检查与优化实做报告

- 检查日期：2026-11-20
- 检查对象：wkkw-platform 源代码（Cloudflare Workers + D1 + R2 后端、React 前台/后台），以及第三方《duanju.example.com 安全评估报告》（2026-11-19）
- 检查方式：逐文件审阅认证、会话、权限、CSRF、SQL、上传、播放授权、内部接口、审计、响应头、依赖与部署配置；逐条复核第三方报告的发现；修复后跑完整自动化测试
- 结果：**未发现可直接被利用来植入代码或篡改后台的高危漏洞**。修复 5 项、补上 1 项“文档写了但代码没执行”的后台会话限制，并按站主决定对站主 / 超管启用强制二次验证；另有 4 项需要站主在 Cloudflare / 账号层面处理，代码改不了。

---

## 一、总体结论

这套系统的安全底子相当好，很多常见的坑已经避开了：

| 方面 | 现状 |
|---|---|
| 登录与密码 | PBKDF2-SHA256 加盐哈希；账号不存在时也做同等计算（防按响应时间猜账号）；失败统一返回“账号或密码不正确” |
| 会话 | 32 字节随机令牌，库内只存 SHA-256；Cookie `HttpOnly`、`Secure`、`SameSite=Lax`、`__Host-` 前缀；每个请求都从数据库重新读取账号状态与权限，撤权立即生效 |
| 防伪造请求（CSRF） | 所有写请求校验 `Origin` / `Sec-Fetch-Site`，且必须是 JSON |
| SQL 注入 | 全部用参数绑定；少数拼接处（排序字段、列名）均为代码内白名单常量，已逐一核对 |
| XSS（植入脚本） | 前端无 `dangerouslySetInnerHTML` / `innerHTML` / `eval`；CSP 为 `script-src 'self'`，外站脚本无法执行；Worker 自身响应带 `sandbox` 级 CSP |
| 后台权限 | 角色 + 剧集范围 + 附加授权，统一由服务端判断，不信任前端传来的角色 |
| 防篡改 | 审计日志、审核记录、设置历史在数据库层用触发器禁止修改与删除；“最后一位站主”不能被撤销；角色授予记录不可改写 |
| 上传 | 存储路径由服务端决定；文件类型白名单；大小上限；浏览器拿不到任何存储凭证 |
| 内部处理接口 | 独立的处理凭证（只存哈希、可过期、可撤销、只有 `media.process` 能力），任务绑定领取者与租约 |
| 依赖 | 版本全部锁定；`pnpm audit` 无已知漏洞；只允许 esbuild / workerd 执行安装脚本 |

真正的风险集中在 **传输层配置** 和 **“账号被盗用”这一类场景**——这正是“有心人士或网络公司篡改后台”最现实的路径：拿到某个管理员的密码或一台没退出的电脑。本次的修复也主要针对这些。

---

## 二、第三方报告逐条复核

| 编号 | 第三方结论 | 复核结果 | 处理 |
|---|---|---|---|
| F-01 | HTTP 明文可访问、无 HSTS（中危） | **属实** | ✅ 已修复（见 3.1） |
| F-02 | 预发布环境自曝环境与功能开关（低危） | 属实；但要注意 **正式域名 duanju.example.com 目前跑的就是 staging 配置**，它实际上就是线上站 | ✅ 已裁剪字段（见 3.2）；环境切换见第四节 |
| F-03 | 任意路径返回 200 首页（软 404） | 属实；真实文件并未泄露 | ✅ 已修复（见 3.3） |
| F-04 | `/contents/{id}` 与 `/episodes/{id}` 可见性口径不一致 | **误报**。公开接口里根本没有 `/api/v1/contents/{id}`（它只存在于后台 `/admin/contents/:id`，需要登录与权限），404 来自“接口不存在”的兜底，不是授权判断不同 | 无需修改 |
| F-05 | 播放授权接口为潜在攻击面 | 已按其核验点审阅代码：播放会话绑定用户或访客 Cookie，他人无法续签/释放；续签时重新校验发布状态、可见性与访问规则；`member` 内容一律拒绝；播放 Cookie 用 HMAC 绑定会话与媒体版本、60 秒有效；后台预览需要 `content.preview` 权限且按剧集范围判断。**未发现越权** | 无需修改；上线会员/付费功能时需补回归测试 |

---

## 三、已实施的修复（代码已改，测试已过）

### 3.1 强制 HTTPS + HSTS（对应 F-01）
- **问题**：用 `http://` 打开站点能直接用，不会跳转；也没有告诉浏览器“以后只走 HTTPS”。在公共 Wi-Fi 等环境下，登录密码和会话可能被中间人截获。
- **修改**：
  - [src/worker/index.ts](../src/worker/index.ts)：staging / production 下，所有 `http://` 请求一律 **308 跳转** 到 `https://`（308 会保留请求方法，登录 POST 不会以明文完成）。
  - Worker 响应与 [public/_headers](../public/_headers) 静态页面都加上 `Strict-Transport-Security: max-age=31536000; includeSubDomains`，以及 `Cross-Origin-Opener-Policy: same-origin`。
  - HSTS 只作用于 `duanju.example.com` 及其子域，**不会影响 example.com 主域上的其他站点**。故意没有加 `preload`（那需要主域整体配合，且很难撤回）。

### 3.2 访客看不到内部环境信息（对应 F-02）
- **修改**：[src/worker/routes/site.ts](../src/worker/routes/site.ts) 的 `/api/v1/site/bootstrap`：
  - 访客：`environment` 只返回 `preview` 或 `production`，`membership` 返回 `unavailable`；
  - 工作人员登录后才看得到真实环境名与会员测试状态。
  - 后台顶部“预览环境/本地环境”标签同步调整（[AdminLayout.tsx](../src/client/layout/AdminLayout.tsx)），显示不受影响。

### 3.3 敏感路径返回真实 404（对应 F-03）
- **修改**：[src/worker/index.ts](../src/worker/index.ts) 对扫描器常探测的路径直接返回 404：`/.env`、`/.git/*` 等以点开头的路径（`/.well-known/` 除外）、`*.map`、`*.sql`、`*.bak`、`*.zip`、`*.yaml`、`*.php`、`/wp-*`、`/phpmyadmin` 等。正常页面路由（`/watch/...`、`/admin/...`）不受影响。
- [wrangler.jsonc](../wrangler.jsonc)：production 的 `run_worker_first` 改为与 staging 一致（`/*`、`!/assets/*`）。否则将来切到 production 后，页面请求会绕过 Worker，上面的 HTTPS 跳转、HSTS、404 都不会生效。带哈希的静态文件仍直接由资源层返回，不增加 Worker 用量。

### 3.4 后台会话：12 小时上限、空闲 30 分钟自动退出（新增，防“没退出的电脑 / 被盗的 Cookie”）
- **问题**：项目文档 D-004 写明“后台 12 小时上限、空闲 30 分钟需重新验证”，但代码里这个常量定义了却 **从未执行**。另外，已登录的观众账号被邀请成工作人员后，会继续沿用 7 天的观众会话。
- **修改**：[src/worker/auth/session.ts](../src/worker/auth/session.ts)：只要账号是在职工作人员，其会话：
  - 从登录起超过 **12 小时** → 自动失效（记录原因 `staff_session_max`）；
  - 超过 **30 分钟** 没有任何操作 → 自动失效（记录原因 `staff_idle`）。
  - 播放器会定时续签，看片时不会被踢出；普通观众不受影响（仍是 7 天）。
- **影响**：管理员离开电脑 30 分钟后回来需要重新登录。这是有意为之。

### 3.5 邀请任何工作人员都要重新输入密码
- **问题**：以前只有邀请“站主/超管”才需要 5 分钟内重新验证；邀请编辑、审核员等角色不需要。邀请链接本身就是一张后台通行证，如果有人趁管理员离开时操作，可以悄悄给自己开一个后台账号。
- **修改**：[src/worker/routes/admin-staff.ts](../src/worker/routes/admin-staff.ts)：任何工作人员邀请都要求 5 分钟内重新验证密码。前端已有的重新验证弹窗会自动弹出并在验证后重试，操作流程不变。

### 3.6 站主 / 超管强制二次验证（站主决定，D-026）
- **问题**：后台只靠密码。密码一旦泄露（撞库、钓鱼、被人看到），对方就能直接以站主身份进后台、改权限、给自己开账号。
- **修改**：
  - 后端 [src/worker/auth/authz.ts](../src/worker/auth/authz.ts)、[src/worker/auth/session.ts](../src/worker/auth/session.ts)、[src/worker/routes/auth.ts](../src/worker/routes/auth.ts)：拥有站主或超管角色的账号，必须绑定验证器，且每次登录都要输入验证码，否则 **所有后台权限都不生效**（不只是页面，所有接口都一样）。敏感操作的重新验证也改为“密码 + 验证码”。
  - 前端：登录页增加验证码步骤；新的 `/mfa` 页面完成绑定（显示设置密钥 → 输入验证码确认 → 显示 10 组恢复码）；后台入口在未完成时提示“去绑定 / 去验证”；重新验证弹窗增加验证码输入框。
  - 编辑、审核员等其他角色 **不受影响**，仍只用密码。普通会员完全不受影响。
- **上线后第一次登录**：站主用密码登录后会看到“必须先绑定二次验证”，按页面提示用手机验证器 App（Google Authenticator、Microsoft Authenticator、腾讯身份验证器均可）添加密钥，输入 6 位数字，然后 **务必抄下 10 组恢复码**。
- **手机丢了怎么办**：用任意一组恢复码登录（每组只能用一次）。恢复码也没有时，需要能登录 Cloudflare 的人执行 [DECISIONS.md D-026](DECISIONS.md) 里的应急命令重置，然后重新绑定。

### 3.7 新增回归测试
[tests/integration/security-hardening.test.ts](../tests/integration/security-hardening.test.ts) 覆盖：敏感路径 404、访客/工作人员看到的 bootstrap 字段、邀请需重新验证、空闲 30 分钟退出、12 小时上限、普通观众不受影响。
[tests/integration/phase-a.test.ts](../tests/integration/phase-a.test.ts) 新增：站主只输密码进不了后台、输错验证码被拒、输对后可进入；未绑定的超管被要求先绑定、重新验证需要验证码；审核员仍只用密码。

### 验证结果
| 项目 | 结果 |
|---|---|
| 自动化测试 | **101 / 101 通过**（原 93 项 + 新增 8 项；1 项“二次验证已停用”的旧测试按新规则改写） |
| TypeScript 类型检查 | 通过 |
| 生产构建 `pnpm build` | 通过 |
| `pnpm audit` | 无已知漏洞 |

> 注：本机 `node_modules` 的依赖链接已损坏导致测试无法运行，已把旧目录改名为 `node_modules.broken-20261120` 并按锁文件重新安装（版本完全不变）。确认无误后可删除该旧目录。

**尚未部署**：以上修改只在代码里，需要执行部署后线上才生效（见第五节）。前端新页面已通过类型检查与构建，但尚未在浏览器里实际走过一遍绑定流程，建议部署后由站主亲自绑定一次确认。

---

## 四、需要站主处理的事项（代码改不了，但最关键）

想防止“有心人士或网络公司篡改后台”，最大的风险其实不在代码，而在 **谁能登录 Cloudflare、谁能登录后台**。按重要性排序：

### P0 · Cloudflare 账号是整个系统的“总钥匙”
能登录 Cloudflare 账号（或持有部署用 API Token）的人，可以直接部署任意代码、读写数据库、替换视频——代码里的任何防护都拦不住。
1. Cloudflare 账号开启 **两步验证**（硬件密钥或验证器 App），并检查 **Members** 里有没有不认识的成员，外包/网络公司的账号用完即删。
2. **My Profile → API Tokens**：删除不再使用的 Token；保留的 Token 只给需要的权限与账号，设置过期时间。
3. 定期看 **Audit Log**（账户审计日志），留意不是你本人操作的部署、DNS、Worker 变更。
4. 开启 **SSL/TLS → Edge Certificates → Always Use HTTPS**（与本次代码修复双保险）。

### P1 · 保管好二次验证的手机与恢复码
站主 / 超管的二次验证已在代码中启用（见 3.6）。部署后请尽快登录绑定，并把恢复码抄写保存在离线的地方。

### P2 · 正式站目前跑的是 staging 配置
`duanju.example.com` 绑定在 `wkkw-web-staging` 这个 Worker 上，也就是第三方说的“预发布环境”。建议在正式上线前切换到 production 配置（独立数据库、独立存储、独立密钥）；production 段的占位符（正式域名、数据库 ID 等）需要先创建资源后填写。

### P3 · 源代码没有版本记录
这个项目目前 **一次提交都没有**（`git log` 为空）。没有版本记录，就无法发现“谁在什么时候改了哪一行”——如果有人在你的电脑或外包环境里偷偷改了代码，你很难察觉。建议：
1. 立即做一次初始提交，作为“已检查过的干净基线”；
2. 推送到私有 GitHub 仓库，开启分支保护；
3. 以后所有部署都从仓库里的版本出发，部署前看一眼改动。

---

## 五、部署步骤

```bash
pnpm test
pnpm build:staging
npx wrangler deploy --env staging
```

部署后可复核：

```bash
curl -sI http://duanju.example.com/ | grep -i -E "^HTTP|^location"
curl -sI https://duanju.example.com/ | grep -i strict-transport
curl -s -o /dev/null -w "%{http_code}\n" https://duanju.example.com/.env
```

预期：第一条为 `308` 且跳转到 `https://`；第二条能看到 `strict-transport-security`；第三条为 `404`。

---

## 六、其他观察（低风险，暂不修改）

| 项目 | 说明 |
|---|---|
| 登录限流 | 每账号 15 分钟 10 次、每 IP 网段 15 分钟 150 次，存于数据库，跨实例有效。足够防暴力破解 |
| 邮件验证码 | 6 位数字、每码最多试 5 次、每邮箱每天 5 封，猜中概率可忽略 |
| 登录中修改密码 | 目前会员只能通过邮箱“忘记密码”重设（重设后撤销全部登录）。后续可在“我的 › 账号”加“修改密码 + 退出其他设备” |
| `dist/` 内的 `.dev.vars` | 本机构建会把本地开发用的 `.dev.vars` 复制到 `dist/`（已在 `.gitignore` 中，部署时不会作为密钥上传）。不要把 `dist/` 打包发给他人 |
| 依赖供应链 | 版本已锁定；以后升级依赖时建议先 `pnpm audit`，不要安装来路不明的包 |
