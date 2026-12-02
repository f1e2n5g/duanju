#!/usr/bin/env node
// 一次性站主初始化：仅在尚无站主时生成 15 分钟有效、只能使用一次的初始化链接。
// 用法：
//   pnpm bootstrap-owner                      # 本机（miniflare 本地 D1）
//   pnpm bootstrap-owner -- --env staging --origin https://wkkw-web-staging.<子域>.workers.dev
//   production 需额外加 --confirm-production
// 令牌只打印在终端一次；数据库只保存 SHA-256 哈希。不会生成任何固定密码。
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const env = opt("env", "local");
if (!["local", "staging", "production"].includes(env)) fail(`未知环境：${env}`);
if (env === "production" && !args.includes("--confirm-production")) fail("初始化生产环境需要加 --confirm-production");
const origin = opt("origin", env === "local" ? "http://localhost:5173" : null);
if (!origin || !/^https?:\/\/[^\s/]+$/.test(origin)) fail("请用 --origin 指定站点地址（不含路径），例如 https://wkkw-web-staging.<子域>.workers.dev");
if (env !== "local" && !origin.startsWith("https://")) fail("staging / production 必须使用 https 地址");

const TTL_MS = 15 * 60_000;
const wrangler = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const target = env === "local" ? ["--local"] : ["--remote", "--env", env];

function fail(msg) {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

function d1(sql) {
  const out = execFileSync(process.execPath, [wrangler, "d1", "execute", "DB", ...target, "--command", sql, "--json"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed[0]?.results ?? [];
}

const [{ n }] = d1("SELECT COUNT(*) AS n FROM role_assignments WHERE role_key = 'owner' AND revoked_at IS NULL");
if (n > 0) fail("已存在站主，拒绝重复初始化。新增站主请由现任站主在后台邀请。");

const token = crypto.randomBytes(32).toString("base64url");
const hash = crypto.createHash("sha256").update(token).digest("hex");
const id = `inv_${crypto.randomBytes(12).toString("hex")}`;
const now = Date.now();
const expires = now + TTL_MS;

// 作废尚未使用的旧初始化链接，再写入新的（ID 与哈希均为本地生成的十六进制，无外部输入）
d1(
  `UPDATE staff_invitations SET revoked_at = ${now} WHERE kind = 'owner_bootstrap' AND used_at IS NULL AND revoked_at IS NULL;` +
    ` INSERT INTO staff_invitations (id, token_hash, kind, note, role_key, scope_mode, invited_by, expires_at, created_at)` +
    ` VALUES ('${id}', '${hash}', 'owner_bootstrap', '一次性站主初始化', 'owner', 'all', NULL, ${expires}, ${now});`,
);

const bj = new Date(expires).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
console.log(`\n✔ 已生成站主初始化链接（环境：${env}）`);
console.log(`  有效期至：${bj}（北京时间），只能使用一次`);
console.log(`\n  ${origin}/setup/owner#token=${token}\n`);
console.log("  请勿把此链接贴到聊天群或工单里；打开后创建账号并立即绑定二次验证。");
