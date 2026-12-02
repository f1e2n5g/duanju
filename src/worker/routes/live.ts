import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../env";
import { AppError, ok, parseJson } from "../lib/http";
import { requirePermission } from "../auth/authz";
import { requireStaff } from "../auth/session";
import { DAY, businessDate, iso, nowMs } from "../lib/time";
import { anonKey } from "./playback";
import { PRESENCE_PING_MS, PRESENCE_WINDOW_MS, liveForSeries, liveOverview } from "../services/live";

/** 即时在线人数（站主 2026-11-21）：前台回报、作品正在观看人数（公开）、后台全站在线 */
export const liveRoutes = new Hono<AppBindings>();
export const adminLiveRoutes = new Hono<AppBindings>();

export const PRESENCE_PAGES = ["home", "watch", "series", "novels", "discover", "community", "following", "me", "rewards", "other"] as const;
const PresenceBody = z.object({ page: z.enum(PRESENCE_PAGES).catch("other") });

/**
 * 前台页面回报（页面可见时每 60 秒一次；正在播放时由播放会话代替，不回报）。
 * 游客第一次回报只发访客 Cookie，不记录：不保存 Cookie 的爬虫与脚本不会被算进在线人数。
 * 30 秒内的重复回报不写入（同一访客开多个分页也只写一次）。
 */
liveRoutes.post("/presence", async (c) => {
  const actor = c.get("actor");
  const body = await parseJson(c, PresenceBody);
  const now = nowMs();
  let key: string | null = null;
  if (actor) key = `u:${actor.userId}`;
  else {
    const existing = anonKey(c, false);
    if (existing) key = `a:${existing}`;
    else anonKey(c, true);
  }
  if (key) {
    await c.env.DB.prepare(
      `INSERT INTO presence (visitor_key, user_id, page, last_seen) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(visitor_key) DO UPDATE SET page = excluded.page, last_seen = excluded.last_seen, user_id = excluded.user_id
       WHERE presence.last_seen < excluded.last_seen - 30000 OR presence.page <> excluded.page`,
    )
      .bind(key, actor?.userId ?? null, body.page, now)
      .run();
  }
  c.header("Cache-Control", "no-store");
  return ok(c, { recorded: !!key, next_ping_ms: PRESENCE_PING_MS });
});

/** 一部作品此刻正在观看的人数（前台作品页显示） */
liveRoutes.get("/live/series/:id", async (c) => {
  const id = c.req.param("id");
  const s = await c.env.DB.prepare(`SELECT visibility FROM series WHERE id = ?1`).bind(id).first<{ visibility: string }>();
  if (!s || s.visibility === "hidden") throw new AppError("RESOURCE_NOT_FOUND");
  c.header("Cache-Control", "no-store");
  return ok(c, await liveForSeries(c.env.DB, id, nowMs()));
});

/** 后台：全站此刻在线、正在观看的影片、今日走势与峰值 */
adminLiveRoutes.get("/live", async (c) => {
  const actor = requireStaff(c);
  requirePermission(actor, "content.read_admin", { modes: ["all", "scope", "readonly"] });
  const db = c.env.DB;
  const now = nowMs();
  const today = businessDate(now);
  // 北京时间今天 00:00（UTC+8，无夏令时）
  const dayStart = Date.parse(`${today}T00:00:00+08:00`);
  const [o, samples, peak7] = await Promise.all([
    liveOverview(db, now),
    db.prepare(`SELECT sampled_at, online, members, watching FROM online_samples WHERE sampled_at >= ?1 ORDER BY sampled_at`).bind(dayStart).all<{ sampled_at: number; online: number; members: number; watching: number }>(),
    db.prepare(`SELECT MAX(online) AS online, MAX(watching) AS watching FROM online_samples WHERE sampled_at >= ?1`).bind(dayStart - 6 * DAY).first<{ online: number | null; watching: number | null }>(),
  ]);
  const rows = samples.results;
  let peak = rows[0] ?? null;
  for (const r of rows) if (!peak || r.online > peak.online) peak = r;
  // 当前人数可能比最近一次样本更高
  const peakNow = !peak || o.totals.online > peak.online;
  c.header("Cache-Control", "no-store");
  return ok(c, {
    generated_at: iso(now),
    window_seconds: PRESENCE_WINDOW_MS / 1000,
    ...o.totals,
    guests: o.totals.online - o.totals.members,
    pages: o.pages,
    watching_list: o.watching,
    today: {
      peak_online: peakNow ? o.totals.online : peak!.online,
      peak_at: peakNow ? iso(now) : iso(peak!.sampled_at),
      samples: rows.map((r) => ({ t: iso(r.sampled_at), online: r.online, members: r.members, watching: r.watching })),
    },
    peak_7d: { online: Math.max(peak7?.online ?? 0, o.totals.online), watching: Math.max(peak7?.watching ?? 0, o.totals.watching) },
  });
});
