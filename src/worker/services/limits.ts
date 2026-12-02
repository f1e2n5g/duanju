import type { Actor } from "../env";
import { AppError } from "../lib/http";
import { dailyRateLimit, rateLimit } from "../lib/rate-limit";
import { nowMs } from "../lib/time";
import type { SiteSettings } from "./settings";

export type LimitedAction = "comment" | "submission" | "fan_upload" | "post" | "novel";

// Use immutable account IDs so a renamed account retains its upload policy.
const unlimitedUploadUsers = new Set(["usr_ae83c6pr5hxwjaupnnvz6vffvn"]);
export const hasUnlimitedUploads = (actor: Actor) => unlimitedUploadUsers.has(actor.userId);

const ACTION_LABEL: Record<LimitedAction, string> = { comment: "评论", submission: "投稿", fan_upload: "上传投稿影片", post: "发帖", novel: "发布小说" };

/** 账号是否已完成邮箱验证（绑定了邮箱且验证时间存在） */
export async function isEmailVerified(db: D1Database, userId: string): Promise<boolean> {
  const u = await db.prepare(`SELECT email, email_verified_at FROM users WHERE id = ?1`).bind(userId).first<{ email: string | null; email_verified_at: number | null }>();
  return !!(u?.email && u.email_verified_at);
}

/**
 * 后台开关“评论 / 投稿二创需先完成邮箱验证”。工作人员不受限。
 * 未验证时返回专用错误码，前端据此弹出“去验证”提示。
 */
export async function requireVerifiedEmail(db: D1Database, actor: Actor, action: "comment" | "submission" | "post" | "novel" | "card" | "ai", s?: SiteSettings): Promise<void> {
  if (actor.staff) return;
  // 转赠票根固定要求邮箱验证（防小号洗卡），不受后台开关影响
  const on = action === "card" || action === "ai" ? true : !s ? false : action === "comment" ? s["community.comment_require_email"] : action === "post" ? s["community.post_require_email"] : action === "novel" ? s["novels.require_email"] : s["submissions.require_email"];
  if (!on || (await isEmailVerified(db, actor.userId))) return;
  const label = action === "ai" ? "使用 AI 续写" : action === "card" ? "转赠票根" : action === "comment" ? "发表评论" : action === "post" ? "在贴吧发帖" : action === "novel" ? "投稿小说" : "投稿二创";
  throw new AppError("EMAIL_VERIFICATION_REQUIRED", { action, settings_path: "/settings/account#email", user_message: `${label}前需要先完成邮箱验证，请到「我的 › 账号设置」绑定并验证邮箱` });
}

/**
 * 会员发言 / 投稿 / 上传的频率限制（数值在后台“站点设置 → 频率限制”调整）。
 * 工作人员不受限。计数保存在 D1，跨实例有效；被拒绝的请求同样计数，持续刷请求不会提前解封。
 */
export async function enforceMemberLimits(db: D1Database, actor: Actor, action: LimitedAction, s: SiteSettings): Promise<void> {
  if (actor.staff) return;
  const label = ACTION_LABEL[action];
  const waitMin = s["limits.new_account_wait_minutes"];
  if (waitMin > 0) {
    const u = await db.prepare(`SELECT created_at FROM users WHERE id = ?1`).bind(actor.userId).first<{ created_at: number }>();
    const readyAt = (u?.created_at ?? 0) + waitMin * 60_000;
    if (readyAt > nowMs()) {
      const left = Math.ceil((readyAt - nowMs()) / 60_000);
      throw new AppError("RATE_LIMITED", { reason: "new_account_wait", retry_after_seconds: Math.ceil((readyAt - nowMs()) / 1000), user_message: `新注册账号需等待 ${waitMin} 分钟后才能${label}，还剩约 ${left} 分钟` }, { "Retry-After": String(Math.ceil((readyAt - nowMs()) / 1000)) });
    }
  }
  const msg = (what: string) => ({ reason: `${action}_${what}`, user_message: `${label}太频繁：${what === "gap" ? `两次之间请间隔 ${s["limits.comment_interval_seconds"]} 秒` : what === "hour" ? "已达到每小时上限，请稍后再试" : "已达到今日上限，明天再来吧"}` });
  if (action === "comment") {
    const gap = s["limits.comment_interval_seconds"];
    if (gap > 0) await rateLimit(db, `comment-gap:${actor.userId}`, 1, gap * 1000, msg("gap"));
    await rateLimit(db, `comment-hour:${actor.userId}`, s["limits.comment_per_hour"], 3600_000, msg("hour"));
    await dailyRateLimit(db, `comment:${actor.userId}`, s["limits.comment_per_day"], msg("day"));
  } else if (action === "fan_upload" && !hasUnlimitedUploads(actor)) {
    await rateLimit(db, `fan-upload-hour:${actor.userId}`, s["limits.fan_upload_per_hour"], 3600_000, msg("hour"));
    await dailyRateLimit(db, `fan-upload:${actor.userId}`, s["limits.fan_upload_per_day"], msg("day"));
  } else if (action === "post") {
    // 两篇帖子之间至少 60 秒；每日篇数按实际帖子数统计（见 posts 路由）
    await rateLimit(db, `post-gap:${actor.userId}`, 1, 60_000, { reason: "post_gap", user_message: "发帖太频繁：两篇之间请间隔 1 分钟" });
  } else if (action === "novel") {
    // 仅防高频连刷（15 秒内最多 5 次）；每日新建本书在小说路由按日统计
    await rateLimit(db, `novel-burst:${actor.userId}`, 5, 15_000, { reason: "novel_burst", user_message: "操作太频繁，请稍候几秒再试" });
  }
  // submission：每日新建数按实际作品数统计（见 submissions 路由），此处只做新账号等待
}
