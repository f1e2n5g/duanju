# 参与贡献

谢谢你愿意帮忙！下面是让 PR 顺利合并的几条约定。

## 开发环境

```sh
pnpm install
cp .dev.vars.example .dev.vars
pnpm db:migrate:local
pnpm dev
```

详细步骤见 [README · 快速开始](README.md#-快速开始)。

## 提交前

```sh
pnpm typecheck
pnpm test
```

两项都要通过（`.github/workflows/ci.yml` 会跑同样的检查）。

## 约定

- **迁移只新增**：不要修改已有的 `migrations/*.sql`，新建下一个编号的文件。
- **接口**：新接口挂在 `/api/v1` 下，请求体用 `src/shared/schemas.ts` 里的 Zod schema 校验，错误码放在 `src/shared/errors.ts`。
- **权限**：后台接口先 `requireStaff`，再用 `requirePermission` 检查权限注册表里的权限；会改数据的操作写审计日志。
- **测试**：修 bug 或加功能请在 `tests/integration/` 补一个测试。
- **素材**：只提交你有权以 MIT 授权发布的图片和音视频。
- **不要提交密钥**：`.dev.vars`、处理机凭证、Cloudflare 账户 ID 等都不能进仓库。

## Issue 与 PR

- Bug：附上重现步骤、预期结果、实际结果和截图。
- 新功能：先开 Issue 讨论，避免白做。
- PR 保持聚焦，一个 PR 解决一件事，描述里写清楚改了什么、怎么验证。
