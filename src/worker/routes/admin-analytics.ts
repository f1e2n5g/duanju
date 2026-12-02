import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, ok } from "../lib/http";
import { requirePermission } from "../auth/authz";
import { requireStaff } from "../auth/session";
import { DAY, businessDate, iso, nowMs } from "../lib/time";

/**
 * 官方作品数据（正片与花絮，不含二创）：
 * - 观看：每位观众每天每集计一次（与二创 KPI 同一口径，含未登录访客）
 * - 观看时长、看完：仅登录观众（进度由登录账号上报）
 * - 开始观看人数：有观看进度的登录观众数；完播率 = 看完 / 开始观看
 */
export const adminAnalyticsRoutes = new Hono<AppBindings>();

const RANGES = [7, 30, 90] as const;

interface ContentRow {
  content_id: string;
  kind: "official_episode" | "official_extra";
  series_id: string | null;
  series_title: string | null;
  episode_no: number | null;
  title: string | null;
  publication_status: string;
  published_at: number | null;
  duration_ms: number | null;
  views: number;
  views_range: number;
  shares: number;
  likes: number;
  comments: number;
  starters: number;
  completions: number;
  completions_range: number;
  watch_seconds: number;
  watch_seconds_range: number;
}

adminAnalyticsRoutes.get("/analytics/official", async (c) => {
  const actor = requireStaff(c);
  const d = requirePermission(actor, "content.read_admin", { modes: ["all", "scope", "readonly"] });
  const days = Number(c.req.query("days") ?? "30");
  if (!RANGES.includes(days as (typeof RANGES)[number])) throw new AppError("VALIDATION_FAILED", { reason: "days_must_be_7_30_90" });
  const db = c.env.DB;
  const now = nowMs();
  const since = businessDate(now - (days - 1) * DAY);
  const sinceMs = Date.parse(`${since}T00:00:00+08:00`);

  const [contents, daily, follows] = await db.batch([
    db
      .prepare(
        `SELECT c.id AS content_id, c.kind, c.primary_series_id AS series_id, s.title AS series_title, e.episode_no,
                COALESCE(pr.title, (SELECT r.title FROM content_revisions r WHERE r.content_id = c.id ORDER BY r.revision_no DESC LIMIT 1)) AS title,
                c.publication_status, c.published_at, v.duration_ms,
                COALESCE(st.views, 0) AS views, COALESCE(st.shares, 0) AS shares,
                (SELECT COUNT(*) FROM content_event_marks m WHERE m.content_id = c.id AND m.event = 'view' AND m.business_date >= ?1) AS views_range,
                COALESCE((SELECT t.like_count FROM interaction_targets t WHERE t.content_id = c.id), 0) AS likes,
                (SELECT COUNT(*) FROM comments cm WHERE cm.content_id = c.id AND cm.status = 'published') AS comments,
                (SELECT COUNT(*) FROM watch_progress wp WHERE wp.content_id = c.id) AS starters,
                (SELECT COUNT(*) FROM watch_completions wc WHERE wc.content_id = c.id) AS completions,
                (SELECT COUNT(*) FROM watch_completions wc WHERE wc.content_id = c.id AND wc.completed_at >= ?2) AS completions_range,
                COALESCE((SELECT SUM(w.watch_seconds) FROM content_watch_daily w WHERE w.content_id = c.id), 0) AS watch_seconds,
                COALESCE((SELECT SUM(w.watch_seconds) FROM content_watch_daily w WHERE w.content_id = c.id AND w.business_date >= ?1), 0) AS watch_seconds_range
         FROM contents c
         LEFT JOIN series s ON s.id = c.primary_series_id
         LEFT JOIN episodes e ON e.content_id = c.id
         LEFT JOIN content_revisions pr ON pr.id = c.published_revision_id
         LEFT JOIN media_versions v ON v.id = pr.media_version_id
         LEFT JOIN content_stats st ON st.content_id = c.id
         WHERE c.origin = 'official' AND c.kind IN ('official_episode','official_extra') AND c.is_demo = 0
           AND (c.publication_status IN ('published','suspended','archived') OR st.views > 0)
         ORDER BY s.title, e.episode_no, c.created_at
         LIMIT 1000`,
      )
      .bind(since, sinceMs),
    // 每日趋势：观看（去重）、观看时长、看完
    db
      .prepare(
        `SELECT day, SUM(views) AS views, SUM(watch_seconds) AS watch_seconds, SUM(completions) AS completions FROM (
           SELECT m.business_date AS day, m.content_id, COUNT(*) AS views, 0 AS watch_seconds, 0 AS completions
             FROM content_event_marks m WHERE m.event = 'view' AND m.business_date >= ?1 GROUP BY m.business_date, m.content_id
           UNION ALL
           SELECT w.business_date, w.content_id, 0, w.watch_seconds, 0 FROM content_watch_daily w WHERE w.business_date >= ?1
           UNION ALL
           SELECT date(wc.completed_at / 1000 + 8 * 3600, 'unixepoch'), wc.content_id, 0, 0, COUNT(*)
             FROM watch_completions wc WHERE wc.completed_at >= ?2 GROUP BY 1, 2
         ) x JOIN contents c ON c.id = x.content_id AND c.origin = 'official' AND c.kind IN ('official_episode','official_extra') AND c.is_demo = 0
         GROUP BY day ORDER BY day`,
      )
      .bind(since, sinceMs),
    db
      .prepare(`SELECT series_id, COUNT(*) AS total, SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END) AS in_range FROM series_follows GROUP BY series_id`)
      .bind(sinceMs),
  ]);

  const scope = d.seriesIds; // null = 全站
  const inScope = (sid: string | null) => scope === null || (sid !== null && scope.includes(sid));
  const items = (contents!.results as unknown as ContentRow[]).filter((r) => inScope(r.series_id));
  const followMap = new Map((follows!.results as Array<{ series_id: string; total: number; in_range: number }>).map((f) => [f.series_id, f]));

  const seriesMap = new Map<string, { series_id: string; series_title: string; episodes: number; extras: number; views: number; views_range: number; watch_seconds: number; watch_seconds_range: number; completions: number; starters: number; likes: number; comments: number; shares: number; follows: number; follows_range: number }>();
  for (const r of items) {
    const key = r.series_id ?? "_none";
    let s = seriesMap.get(key);
    if (!s) {
      const f = r.series_id ? followMap.get(r.series_id) : undefined;
      s = { series_id: key, series_title: r.series_title ?? "（未关联作品）", episodes: 0, extras: 0, views: 0, views_range: 0, watch_seconds: 0, watch_seconds_range: 0, completions: 0, starters: 0, likes: 0, comments: 0, shares: 0, follows: f?.total ?? 0, follows_range: f?.in_range ?? 0 };
      seriesMap.set(key, s);
    }
    if (r.kind === "official_episode") s.episodes++;
    else s.extras++;
    s.views += r.views;
    s.views_range += r.views_range;
    s.watch_seconds += r.watch_seconds;
    s.watch_seconds_range += r.watch_seconds_range;
    s.completions += r.completions;
    s.starters += r.starters;
    s.likes += r.likes;
    s.comments += r.comments;
    s.shares += r.shares;
  }

  // 补齐没有数据的日期，图表连续
  const byDay = new Map((daily!.results as Array<{ day: string; views: number; watch_seconds: number; completions: number }>).map((x) => [x.day, x]));
  const trend: Array<{ day: string; views: number; watch_seconds: number; completions: number }> = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = businessDate(now - i * DAY);
    const x = byDay.get(day);
    trend.push({ day, views: x?.views ?? 0, watch_seconds: x?.watch_seconds ?? 0, completions: x?.completions ?? 0 });
  }
  // 趋势在有范围限制的账号下不按剧集拆分，只对全站账号显示
  const totals = items.reduce(
    (a, r) => ({ views: a.views + r.views, views_range: a.views_range + r.views_range, watch_seconds: a.watch_seconds + r.watch_seconds, watch_seconds_range: a.watch_seconds_range + r.watch_seconds_range, completions: a.completions + r.completions, completions_range: a.completions_range + r.completions_range, starters: a.starters + r.starters }),
    { views: 0, views_range: 0, watch_seconds: 0, watch_seconds_range: 0, completions: 0, completions_range: 0, starters: 0 },
  );

  return ok(c, {
    days,
    since,
    totals,
    trend: scope === null ? trend : null,
    series: [...seriesMap.values()].sort((a, b) => b.views - a.views),
    items: items.map((r) => ({ ...r, published_at: iso(r.published_at) })),
    notes: {
      views: "每位观众每天每集计一次，含未登录访客",
      watch_time: "观看时长与看完只统计登录观众；本功能上线前的观看时长没有记录",
    },
  });
});

/**
 * 寄信统计（验证码邮件：注册 / 找回密码 / 绑定邮箱）
 * - 今天按北京时间计；Resend 每日额度按 UTC 日（北京 08:00 起）计，另给一项
 * - 通道由 provider_message_id 判断：带 "resend:" 前缀 = Resend 备援，其他非空 = Cloudflare，空 = 寄送失败
 * - 不含「绑定邮箱已更换」通知信（该信不入 email_codes）
 */
const CHANNEL_SQL = `CASE WHEN provider_message_id LIKE 'resend:%' THEN 'resend' WHEN provider_message_id IS NOT NULL THEN 'cloudflare' ELSE 'failed' END`;

adminAnalyticsRoutes.get("/email-stats", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "settings.integrations", { modes: ["all", "addon", "summary", "readonly"] });
  const db = c.env.DB;
  const now = nowMs();
  const today = businessDate(now);
  const todayMs = Date.parse(`${today}T00:00:00+08:00`);
  const weekMs = todayMs - 6 * DAY;
  const utcDayMs = Math.floor(now / DAY) * DAY;

  const [byHour, byDay, reasons, purposes, resendUtc, last] = await db.batch([
    db
      .prepare(`SELECT CAST((created_at - ?1) / 3600000 AS INTEGER) AS h, ${CHANNEL_SQL} AS ch, COUNT(*) AS n FROM email_codes WHERE created_at >= ?1 GROUP BY h, ch`)
      .bind(todayMs),
    db
      .prepare(`SELECT CAST((created_at - ?1) / 86400000 AS INTEGER) AS d, ${CHANNEL_SQL} AS ch, COUNT(*) AS n FROM email_codes WHERE created_at >= ?1 GROUP BY d, ch`)
      .bind(weekMs),
    db
      .prepare(`SELECT COALESCE(send_error, 'UNRECORDED') AS reason, COUNT(*) AS n FROM email_codes WHERE created_at >= ?1 AND provider_message_id IS NULL GROUP BY reason`)
      .bind(todayMs),
    db
      .prepare(`SELECT purpose, COUNT(*) AS attempts, SUM(provider_message_id IS NOT NULL) AS sent FROM email_codes WHERE created_at >= ?1 GROUP BY purpose`)
      .bind(todayMs),
    db.prepare(`SELECT COUNT(*) AS n FROM email_codes WHERE created_at >= ?1 AND provider_message_id LIKE 'resend:%'`).bind(utcDayMs),
    db.prepare(
      `SELECT MAX(CASE WHEN provider_message_id LIKE 'resend:%' THEN created_at END) AS resend,
              MAX(CASE WHEN provider_message_id IS NOT NULL AND provider_message_id NOT LIKE 'resend:%' THEN created_at END) AS cloudflare
       FROM email_codes`,
    ),
  ]);
  type Cell = { cloudflare: number; resend: number; failed: number };
  const blank = (): Cell => ({ cloudflare: 0, resend: 0, failed: 0 });
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, ...blank() }));
  for (const r of byHour!.results as Array<{ h: number; ch: keyof Cell; n: number }>) if (hourly[r.h]) hourly[r.h]![r.ch] += r.n;
  const daily = Array.from({ length: 7 }, (_, i) => ({ date: businessDate(weekMs + i * DAY + 12 * 3600000), ...blank() }));
  for (const r of byDay!.results as Array<{ d: number; ch: keyof Cell; n: number }>) if (daily[r.d]) daily[r.d]![r.ch] += r.n;
  const t = daily[6]!;
  const lastRow = last!.results[0] as { resend: number | null; cloudflare: number | null } | undefined;
  return ok(c, {
    generated_at: iso(now),
    date: today,
    channels: { cloudflare: !!c.env.EMAIL, resend: !!c.env.RESEND_API_KEY },
    today: { attempts: t.cloudflare + t.resend + t.failed, sent: t.cloudflare + t.resend, cloudflare: t.cloudflare, resend: t.resend, failed: t.failed },
    failed_reasons: Object.fromEntries((reasons!.results as Array<{ reason: string; n: number }>).map((r) => [r.reason, r.n])),
    purposes: (purposes!.results as Array<{ purpose: string; attempts: number; sent: number }>).map((r) => ({ purpose: r.purpose, attempts: r.attempts, sent: r.sent ?? 0 })),
    resend_utc_day: { since: iso(utcDayMs), sent: (resendUtc!.results[0] as { n: number }).n },
    last_sent: { cloudflare: lastRow?.cloudflare ? iso(lastRow.cloudflare) : null, resend: lastRow?.resend ? iso(lastRow.resend) : null },
    hourly,
    daily,
  });
});
