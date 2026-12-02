import { Hono } from "hono";
import type { AppBindings } from "../env";
import { ok } from "../lib/http";
import { loadSettings } from "../services/settings";
import { emailConfigured } from "../providers/email";
import { turnstilePublicSiteKey } from "../lib/turnstile";
import { PROVIDERS, enabledProviders, oauthSignupAllowed } from "../providers/oauth";
import { tipBootstrap } from "./tip";
import { latestWeekly } from "./weekly";
import { latestPoll } from "./polls";

export const siteRoutes = new Hono<AppBindings>();

/** 访客可读：品牌、语言、访问模式、功能状态。不返回任何秘密或绑定细节。 */
siteRoutes.get("/bootstrap", async (c) => {
  const owner = await c.env.DB.prepare(`SELECT 1 FROM role_assignments WHERE role_key = 'owner' AND revoked_at IS NULL LIMIT 1`).first();
  const env = c.env.APP_ENV;
  // 安全评估 F-02：部署阶段、会员测试状态等内部信息只给工作人员看；访客只拿到界面必需的字段
  const isStaff = !!c.get("actor")?.staff;
  const { values: s } = await loadSettings(c.env.DB);
  return ok(c, {
    site_name: "武凯凯武主群",
    main_work_title: "武凯凯武",
    description: "围绕武凯凯武的短剧与粉丝创作",
    locale: "zh-CN",
    theme_default: "dark",
    environment: isStaff ? env : env === "production" ? "production" : "preview",
    is_preview: env !== "production",
    registration_mode: s["site.registration_mode"],
    public_access: s["site.public_access"],
    announcement: s["site.announcement"],
    search_indexing: false,
    owner_initialized: !!owner,
    turnstile_site_key: turnstilePublicSiteKey(c.env),
    // 第三方登录：后台开关打开且已配置密钥的平台
    login_providers: enabledProviders(c.env, s).map((p) => ({ provider: p, label: PROVIDERS[p].label })),
    oauth_signup: oauthSignupAllowed(s),
    tip: tipBootstrap(s),
    weekly: await latestWeekly(c.env.DB, s),
    polls: await latestPoll(c.env.DB, s["polls.enabled"]),
    features: {
      support: s["support.enabled"] ? "available" : "disabled",
      post_polls: s["polls.enabled"] && s["polls.member_post_polls"] ? "available" : "disabled",
      watch: "available",
      comments: s["community.comments_enabled"] ? "available" : "disabled",
      comment_review_mode: s["community.comment_review_mode"],
      comment_email_required: s["community.comment_require_email"] ? "on" : "off",
      submission_email_required: s["submissions.require_email"] ? "on" : "off",
      posts: s["community.posts_enabled"] ? "available" : "disabled",
      post_review_mode: s["community.post_review_mode"],
      post_email_required: s["community.post_require_email"] ? "on" : "off",
      check_in: s["points.checkin_enabled"] ? "available" : "disabled",
      submissions: s["submissions.enabled"] ? "available" : "disabled",
      shortcut_guard: s["playback.shortcut_guard"] ? "on" : "off",
      douyin_binding: s["profile.douyin_enabled"] ? "available" : "disabled",
      avatar_upload: s["profile.avatar_upload_enabled"] ? "available" : "disabled",
      novels: s["novels.enabled"] ? "available" : "disabled",
      novel_fan_publish: s["novels.fan_publish_enabled"] ? "available" : "disabled",
      ai_continue: s["novels.enabled"] && s["ai.continue_enabled"] && !!c.env.DEEPSEEK_API_KEY ? "available" : "disabled",
      member_invites: s["invite.member_codes_enabled"] ? "available" : "disabled",
      novel_review_mode: s["novels.review_mode"],
      novel_email_required: s["novels.require_email"] ? "on" : "off",
      email_registration: emailConfigured(c.env) ? "available" : "not_configured",
      membership: env !== "production" && isStaff ? "test_only" : "unavailable",
    },
  });
});

/**
 * 前端启动失败 / 渲染崩溃回报（public/boot.js、ErrorBoundary）。只写 Worker 日志，不入库；
 * 只记录错误类型、简短信息、页面路径与浏览器 UA，用于排查个别机型白屏/黑屏。
 */
siteRoutes.post("/client-errors", async (c) => {
  const raw = await c.req.text().catch(() => "");
  if (raw.length > 4000) return c.body(null, 204);
  let b: Record<string, unknown> = {};
  try {
    b = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return c.body(null, 204);
  }
  const s = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : null);
  console.warn(
    "client_error",
    JSON.stringify({
      kind: s(b.kind, 40),
      message: s(b.message, 300),
      source: s(b.source, 200),
      page: s(b.page, 200),
      ua: c.req.header("User-Agent")?.slice(0, 300) ?? null,
      country: c.req.header("CF-IPCountry") ?? null,
    }),
  );
  return c.body(null, 204);
});
