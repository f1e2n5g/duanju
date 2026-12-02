import { holdsStaffBadge, staffBadge } from "../services/staff-badge";
import { growthSql, overrideSql, memberGrowth, dailySubmissions } from "../services/member-growth";
import { Hono } from "hono";
import { avatarUrl } from "../../shared/avatars";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, ok, parseJson, runBatch, guardChanged } from "../lib/http";
import { requireStaff, requireUser } from "../auth/session";
import { requirePermission } from "../auth/authz";
import { newId } from "../lib/ids";
import { randomBytes } from "../lib/crypto";
import { MINUTE, iso, nowMs } from "../lib/time";
import { rateLimit } from "../lib/rate-limit";
import { auditStmt } from "../lib/audit";
import { loadSettings, viewerAccess } from "../services/settings";
import { cleanHandle, parseSocialProfileUrl, SOCIAL_LABEL, SOCIAL_PLATFORMS, type SocialPlatform } from "../../shared/douyin";

/**
 * 会员个人页与抖音 / 小红书主页绑定。
 * 认证流程：会员保存主页链接 → 系统给一组验证码 → 会员把验证码放进抖音签名或小红书简介 → 申请认证 → 工作人员打开链接核对后通过。
 * 两个平台都会拦截程序读取主页，所以不做自动抓取（服务端从不请求会员填写的网址）。
 */
export const profileRoutes = new Hono<AppBindings>();
export const adminProfileRoutes = new Hono<AppBindings>();

interface LinkRow {
  id: string;
  user_id: string;
  platform: SocialPlatform;
  url: string;
  handle: string;
  verify_code: string;
  status: "unverified" | "pending" | "verified" | "rejected";
  review_note: string | null;
  reviewed_at: number | null;
  requested_at: number | null;
  updated_at: number;
}

function verifyCode(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return `WKKW-${[...randomBytes(6)].map((b) => A[b & 31]).join("")}`;
}

const linkView = (r: LinkRow) => ({
  platform: r.platform,
  url: r.url,
  handle: r.handle,
  status: r.status,
  verify_code: r.verify_code,
  review_note: r.review_note,
  requested_at: r.requested_at ? iso(r.requested_at) : null,
  reviewed_at: r.reviewed_at ? iso(r.reviewed_at) : null,
});

async function douyinEnabled(db: D1Database) {
  return (await loadSettings(db)).values["profile.douyin_enabled"];
}

profileRoutes.get("/me/social-links", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const rows = (await db.prepare(`SELECT * FROM social_links WHERE user_id = ?1`).bind(actor.userId).all<LinkRow>()).results;
  const pick = (p: SocialPlatform) => { const r = rows.find((x) => x.platform === p); return r ? linkView(r) : null; };
  return ok(c, { enabled: await douyinEnabled(db), identity_id: actor.identityId, douyin: pick("douyin"), xiaohongshu: pick("xiaohongshu") });
});

function platformParam(raw: string): SocialPlatform {
  if (!(SOCIAL_PLATFORMS as string[]).includes(raw)) throw new AppError("RESOURCE_NOT_FOUND");
  return raw as SocialPlatform;
}
const badUrlMessage: Record<SocialPlatform, string> = {
  douyin: "请粘贴抖音主页的分享链接（v.douyin.com 或 douyin.com/user/…）",
  xiaohongshu: "请粘贴小红书主页的分享链接（xhslink.com 或 xiaohongshu.com/user/profile/…）",
};

const PutLink = z.object({ url: z.string().min(1).max(2000), handle: z.string().max(80).optional() }).strict();
profileRoutes.put("/me/social-links/:platform", async (c) => {
  const actor = requireUser(c);
  const platform = platformParam(c.req.param("platform"));
  const db = c.env.DB;
  if (!(await douyinEnabled(db))) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "social_links_disabled" });
  if (actor.isDemo) throw new AppError("PERMISSION_DENIED", { reason: "demo_account" });
  const body = await parseJson(c, PutLink);
  await rateLimit(db, `douyin-put:${actor.userId}`, 20, 60 * MINUTE);
  const url = parseSocialProfileUrl(platform, body.url);
  if (!url) throw new AppError("VALIDATION_FAILED", [{ path: "url", message: badUrlMessage[platform], code: `bad_${platform}_url` }]);
  const handle = cleanHandle(body.handle ?? "");
  const now = nowMs();
  const cur = await db.prepare(`SELECT * FROM social_links WHERE user_id = ?1 AND platform = ?2`).bind(actor.userId, platform).first<LinkRow>();
  if (cur && cur.url === url) {
    // 只改账号名：认证状态不变
    await db.prepare(`UPDATE social_links SET handle = ?2, updated_at = ?3 WHERE id = ?1`).bind(cur.id, handle, now).run();
  } else if (cur) {
    // 换了链接：重新认证、换新验证码
    await db
      .prepare(`UPDATE social_links SET url = ?2, handle = ?3, verify_code = ?4, status = 'unverified', review_note = NULL, reviewed_by = NULL, reviewed_at = NULL, requested_at = NULL, updated_at = ?5 WHERE id = ?1`)
      .bind(cur.id, url, handle, verifyCode(), now)
      .run();
  } else {
    await db
      .prepare(`INSERT INTO social_links (id, user_id, platform, url, handle, verify_code, status, created_at, updated_at) VALUES (?1, ?2, ?7, ?3, ?4, ?5, 'unverified', ?6, ?6)`)
      .bind(newId("sl"), actor.userId, url, handle, verifyCode(), now, platform)
      .run();
  }
  const r = await db.prepare(`SELECT * FROM social_links WHERE user_id = ?1 AND platform = ?2`).bind(actor.userId, platform).first<LinkRow>();
  return ok(c, { [platform]: linkView(r!) });
});

profileRoutes.post("/me/social-links/:platform/verification-requests", async (c) => {
  const actor = requireUser(c);
  const platform = platformParam(c.req.param("platform"));
  const db = c.env.DB;
  if (!(await douyinEnabled(db))) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "social_links_disabled" });
  await rateLimit(db, `douyin-verify:${actor.userId}`, 5, 24 * 60 * MINUTE, { reason: "too_many_requests", user_message: "今天申请认证的次数太多了，请明天再试" });
  const now = nowMs();
  await runBatch(db, [
    db
      .prepare(`UPDATE social_links SET status = 'pending', requested_at = ?2, review_note = NULL, updated_at = ?2 WHERE user_id = ?1 AND platform = ?3 AND status IN ('unverified','rejected')`)
      .bind(actor.userId, now, platform),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
  ]);
  return ok(c, { status: "pending" });
});

profileRoutes.delete("/me/social-links/:platform", async (c) => {
  const actor = requireUser(c);
  const platform = platformParam(c.req.param("platform"));
  const r = await c.env.DB.prepare(`DELETE FROM social_links WHERE user_id = ?1 AND platform = ?2`).bind(actor.userId, platform).run();
  return ok(c, { removed: r.meta.changes === 1 });
});

// ── 公开个人页 ────────────────────────────────────────────────
profileRoutes.get("/people/:id", async (c) => {
  await viewerAccess(c);
  const id = c.req.param("id");
  if (!/^pid_[a-z0-9]{10,40}$/.test(id)) throw new AppError("RESOURCE_NOT_FOUND");
  const db = c.env.DB;
  const p = await db
    .prepare(
      `SELECT ${growthSql} AS growth_points, ${overrideSql} AS manual_level, pi.id, pi.display_name, pi.owner_user_id, pi.created_at, pi.avatar_asset_id,
              EXISTS (SELECT 1 FROM official_badges b WHERE b.public_identity_id = pi.id AND b.revoked_at IS NULL) AS is_official
       FROM public_identities pi JOIN users u ON u.id = pi.owner_user_id
       WHERE pi.id = ?1 AND pi.status = 'active' AND u.status = 'active'`,
    )
    .bind(id)
    .first<{ growth_points: number; manual_level: number | null; id: string; display_name: string; owner_user_id: string; created_at: number; is_official: number; avatar_asset_id: string | null }>();
  if (!p) throw new AppError("RESOURCE_NOT_FOUND");
  const [link, works, posts, novels, podcasts] = await db.batch([
    db.prepare(`SELECT platform, url, handle, status FROM social_links WHERE user_id = ?1`).bind(p.owner_user_id),
    db
      .prepare(
        `SELECT c.id AS content_id, r.title, r.external_url, COALESCE(st.views, 0) AS views, COALESCE(t.like_count, 0) AS like_count, c.published_at
         FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
         JOIN media_versions v ON v.id = r.media_version_id AND v.processing_status = 'ready'
         LEFT JOIN series s ON s.id = c.primary_series_id
         LEFT JOIN interaction_targets t ON t.content_id = c.id
         LEFT JOIN content_stats st ON st.content_id = c.id
         WHERE c.author_identity_id = ?1 AND c.kind = 'fan_work' AND c.publication_status = 'published' AND (s.id IS NULL OR s.visibility = 'visible')
         ORDER BY c.published_at DESC LIMIT 60`,
      )
      .bind(p.id),
    db.prepare(
      `SELECT c.id, r.title, c.published_at, COUNT(*) OVER () AS total
       FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
       LEFT JOIN series s ON s.id = c.primary_series_id
       WHERE c.author_identity_id = ?1 AND c.kind = 'post' AND c.origin = 'fan'
         AND c.publication_status = 'published' AND (s.id IS NULL OR s.visibility = 'visible')
       ORDER BY c.published_at DESC, c.id DESC LIMIT 60`,
    ).bind(p.id),
    db.prepare(
      `SELECT id, title, chapter_count FROM novels
       WHERE author_identity_id = ?1 AND publication_status = 'published' AND visibility = 'public'
       ORDER BY published_at DESC, id DESC LIMIT 60`,
    ).bind(p.id),
    db.prepare(
      `SELECT id, title, duration_ms, play_count, cover_key IS NOT NULL AS has_cover, created_at FROM podcasts
       WHERE author_identity_id = ?1 AND status = 'published' ORDER BY created_at DESC LIMIT 60`,
    ).bind(p.id),
  ]);
  const links = link!.results as Array<{ platform: SocialPlatform; url: string; handle: string; status: string }>;
  const showLinks = links.length > 0 && (await douyinEnabled(db));
  const pub = (pf: SocialPlatform) => { const l = showLinks ? links.find((x) => x.platform === pf) : undefined; return l ? { url: l.url, handle: l.handle, verified: l.status === "verified" } : null; };
  const growth = memberGrowth(p.growth_points, p.manual_level);
  const badges = await db.prepare("SELECT b.id,b.name,b.image FROM achievement_badges b JOIN achievement_grants g ON g.badge_id=b.id WHERE g.user_id=? AND b.name!=? ORDER BY g.rowid DESC").bind(p.owner_user_id,staffBadge.name).all();
  const publicPosts = posts!.results as Array<{ id: string; title: string; published_at: number; total: number }>;
  return ok(c, {
    id: p.id,
    display_name: p.display_name,
    avatar_url: avatarUrl(p.avatar_asset_id),
    is_official: p.is_official === 1,
    growth: {...growth, daily_submissions:dailySubmissions((await loadSettings(db)).values,growth.level)},
    badges: await holdsStaffBadge(db, p.owner_user_id)
      ? [staffBadge, ...badges.results]
      : badges.results,
    joined_at: iso(p.created_at),
    douyin: pub("douyin"),
    xiaohongshu: pub("xiaohongshu"),
    fan_works: (works!.results as Array<Record<string, unknown> & { published_at: number }>).map((w) => ({ ...w, published_at: iso(w.published_at) })),
    novels: novels!.results,
    podcasts: (podcasts!.results as Array<{ id: string; title: string; duration_ms: number | null; play_count: number; has_cover: number; created_at: number }>).map((x) => ({ id: x.id, title: x.title, duration_ms: x.duration_ms, play_count: x.play_count, cover_url: x.has_cover ? `/api/v1/podcasts/${x.id}/cover` : null, created_at: iso(x.created_at) })),
    post_count: publicPosts[0]?.total ?? 0,
    posts: publicPosts.map(({ id, title, published_at }) => ({ id, title, published_at: iso(published_at) })),
  });
});

// ── 后台：抖音 / 小红书主页认证审核（审核人 reviewed_by 与审计日志可追溯） ──────────
adminProfileRoutes.get("/social-links", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon", "readonly"] });
  const status = c.req.query("status") ?? "pending";
  if (!["pending", "verified", "rejected", "unverified", "all"].includes(status)) throw new AppError("VALIDATION_FAILED");
  const rows = await c.env.DB.prepare(
    `SELECT sl.*, u.login_name, pi.display_name, pi.id AS identity_id, rv.login_name AS reviewer_name FROM social_links sl
     JOIN users u ON u.id = sl.user_id JOIN public_identities pi ON pi.id = u.default_identity_id
     LEFT JOIN users rv ON rv.id = sl.reviewed_by
     WHERE (?1 = 'all' OR sl.status = ?1) ORDER BY COALESCE(sl.requested_at, sl.updated_at) DESC LIMIT 200`,
  )
    .bind(status)
    .all<LinkRow & { login_name: string; display_name: string; identity_id: string; reviewer_name: string | null }>();
  return ok(c, rows.results.map((r) => ({ id: r.id, login_name: r.login_name, display_name: r.display_name, identity_id: r.identity_id, reviewer: r.reviewer_name, ...linkView(r) })));
});

const Review = z.object({ decision: z.enum(["verified", "rejected"]), note: z.string().trim().max(200).optional() }).strict();
adminProfileRoutes.post("/social-links/:id/review", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "community.moderate", { modes: ["all", "addon"] });
  const body = await parseJson(c, Review);
  const db = c.env.DB;
  const now = nowMs();
  const id = c.req.param("id");
  const cur = await db.prepare(`SELECT * FROM social_links WHERE id = ?1`).bind(id).first<LinkRow>();
  if (!cur) throw new AppError("RESOURCE_NOT_FOUND");
  await runBatch(db, [
    db
      .prepare(`UPDATE social_links SET status = ?2, review_note = ?3, reviewed_by = ?4, reviewed_at = ?5, updated_at = ?5 WHERE id = ?1 AND url = ?6`)
      .bind(id, body.decision, body.note || null, actor.userId, now, cur.url),
    guardChanged(db, "VERSION_CONFLICT"),
    db
      .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'system', ?3, ?4, ?7, ?5, ?6)`)
      .bind(
        newId("ntf"),
        cur.user_id,
        `${SOCIAL_LABEL[cur.platform]}主页认证${body.decision === "verified" ? "已通过" : "未通过"}`,
        body.decision === "verified"
          ? `个人页会显示认证标记。验证码可以从${cur.platform === "douyin" ? "抖音签名" : "小红书简介"}里删掉了。`
          : `原因：${body.note || `没有在${cur.platform === "douyin" ? "抖音签名" : "小红书简介"}里找到验证码`}。改好后可以再次申请。`,
        `${cur.platform}:${id}:${now}`,
        now,
        `/settings/account#${cur.platform}`,
      ),
    auditStmt(db, { actor, action: `social_link.${body.decision}`, targetType: "user", targetId: cur.user_id, before: { status: cur.status }, after: { status: body.decision, url: cur.url }, reason: body.note, requestId: c.get("requestId"), at: now }),
  ]);
  return ok(c, { id, status: body.decision });
});
