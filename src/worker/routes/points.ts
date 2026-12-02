import { Hono } from "hono";
import type { AppBindings } from "../env";
import { AppError, decodeCursor, encodeCursor, ok, pageLimit, runBatch } from "../lib/http";
import { requireUser } from "../auth/session";
import { DAY, businessDate, iso, nextBusinessDayStartUtc, nowMs } from "../lib/time";
import { newId } from "../lib/ids";
import { rateLimit } from "../lib/rate-limit";
import { loadSettings } from "../services/settings";
import { boostOn, boostView, upcomingBoost } from "../services/checkin-boost";

export const pointsRoutes = new Hono<AppBindings>();

interface Policy { version: number; base_points: number; streak_cycle_days: number; streak_bonus: number; daily_cap: number }
interface CheckInRow { id: string; business_date: string; streak_days: number; base_points: number; bonus_points: number; policy_version: number }

async function currentPolicy(db: D1Database, today: string): Promise<Policy> {
  const p = await db.prepare(`SELECT version, base_points, streak_cycle_days, streak_bonus, daily_cap FROM points_policies WHERE effective_date <= ?1 ORDER BY effective_date DESC, version DESC LIMIT 1`).bind(today).first<Policy>();
  if (!p) throw new AppError("DEPENDENCY_NOT_READY", { reason: "no_points_policy" });
  return p;
}

async function balance(db: D1Database, userId: string) {
  return (await db.prepare(`SELECT balance FROM points_accounts WHERE user_id = ?1`).bind(userId).first<{ balance: number }>())?.balance ?? 0;
}

/**
 * 签到（规格 02 §6）：业务日期由服务端按 Asia/Shanghai 计算；UNIQUE(user_id, business_date) 保证同日只领一次。
 * 签到记录、日计数（CHECK granted<=cap）、积分流水（唯一来源键）与余额（流水触发器 + CHECK>=0）在同一批次中原子提交。
 */
pointsRoutes.post("/check-ins", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const { values: s } = await loadSettings(db);
  if (!s["points.checkin_enabled"]) throw new AppError("FEATURE_NOT_IMPLEMENTED", { reason: "checkin_disabled" });
  await rateLimit(db, `checkin:${actor.userId}`, 30, 60_000);
  const now = nowMs();
  const today = businessDate(now);
  const yesterday = businessDate(now - DAY);
  const existing = await db.prepare(`SELECT * FROM check_ins WHERE user_id = ?1 AND business_date = ?2`).bind(actor.userId, today).first<CheckInRow>();
  const boost = await boostOn(db, today);
  const respond = async (ci: CheckInRow, awarded: boolean) =>
    ok(c, {
      check_in_id: ci.id,
      business_date: ci.business_date,
      timezone: "Asia/Shanghai",
      already_claimed: !awarded,
      awarded_now: awarded,
      credited_now: awarded ? ci.base_points + ci.bonus_points : 0,
      original_reward: { base_points: ci.base_points, streak_bonus_points: ci.bonus_points, total_points: ci.base_points + ci.bonus_points },
      streak_days: ci.streak_days,
      current_available_points: await balance(db, actor.userId),
      policy_version: ci.policy_version,
      next_check_in_at: iso(nextBusinessDayStartUtc(now)),
      boost: boostView(boost),
    }, awarded ? 201 : 200);
  if (existing) return respond(existing, false);

  const policy = await currentPolicy(db, today);
  const prev = await db.prepare(`SELECT streak_days FROM check_ins WHERE user_id = ?1 AND business_date = ?2`).bind(actor.userId, yesterday).first<{ streak_days: number }>();
  const streak = (prev?.streak_days ?? 0) + 1;
  // 签到加倍活动：每日积分与连续奖励都乘以倍数，当日上限同步放大
  const m = boost?.multiplier ?? 1;
  const tag = boost ? `（${boost.title} ×${m}）` : "";
  const bonus = (streak % policy.streak_cycle_days === 0 ? policy.streak_bonus : 0) * m;
  const base = policy.base_points * m;
  const id = newId("ci");
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(actor.userId, now),
    db.prepare(`INSERT INTO check_ins (id, user_id, business_date, accepted_at, policy_version, streak_days, base_points, bonus_points, boost_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`).bind(id, actor.userId, today, now, policy.version, streak, base, bonus, boost?.id ?? null),
    db.prepare(`INSERT INTO points_daily_counters (user_id, business_date, category, granted, cap) VALUES (?1, ?2, 'checkin', ?3, ?4)`).bind(actor.userId, today, base + bonus, policy.daily_cap * m),
  ];
  // delta=0 时保留签到事件，但不写零值流水
  if (base > 0) stmts.push(db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, policy_version, reason, created_at) VALUES (?1, ?2, ?3, 'checkin_base', ?4, ?5, ?6, ?7)`).bind(newId("pl"), actor.userId, base, `checkin:${id}:base`, policy.version, `每日签到${tag}`, now));
  if (bonus > 0) stmts.push(db.prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, policy_version, reason, created_at) VALUES (?1, ?2, ?3, 'checkin_streak_bonus', ?4, ?5, ?6, ?7)`).bind(newId("pl"), actor.userId, bonus, `checkin:${id}:streak_bonus`, policy.version, `连续签到 ${streak} 天奖励${tag}`, now));
  try {
    await runBatch(db, stmts);
  } catch (e) {
    // 并发重复：唯一约束拒绝后返回当日已成立的签到结果，不重复加分
    if (String((e as Error).message).includes("UNIQUE")) {
      const ci = await db.prepare(`SELECT * FROM check_ins WHERE user_id = ?1 AND business_date = ?2`).bind(actor.userId, today).first<CheckInRow>();
      if (ci) return respond(ci, false);
    }
    throw e;
  }
  return respond({ id, business_date: today, streak_days: streak, base_points: base, bonus_points: bonus, policy_version: policy.version }, true);
});

pointsRoutes.get("/me/check-ins", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const now = nowMs();
  const today = businessDate(now);
  const month = c.req.query("month") ?? today.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError("VALIDATION_FAILED", { reason: "invalid_month" });
  const rows = await db.prepare(`SELECT business_date, streak_days, base_points, bonus_points FROM check_ins WHERE user_id = ?1 AND business_date LIKE ?2 ORDER BY business_date`).bind(actor.userId, `${month}-%`).all<{ business_date: string; streak_days: number; base_points: number; bonus_points: number }>();
  const last = await db.prepare(`SELECT business_date, streak_days FROM check_ins WHERE user_id = ?1 ORDER BY business_date DESC LIMIT 1`).bind(actor.userId).first<{ business_date: string; streak_days: number }>();
  const policy = await currentPolicy(db, today);
  const alive = last && (last.business_date === today || last.business_date === businessDate(now - DAY));
  const streak = alive ? last!.streak_days : 0;
  const claimedToday = last?.business_date === today;
  const nextMilestone = Math.ceil((streak + (claimedToday ? 1 : 1)) / policy.streak_cycle_days) * policy.streak_cycle_days;
  return ok(c, {
    month,
    today,
    timezone: "Asia/Shanghai",
    claimed_today: claimedToday,
    streak_days: streak,
    next_milestone_day: nextMilestone,
    days_to_milestone: nextMilestone - streak,
    policy: { base_points: policy.base_points, streak_cycle_days: policy.streak_cycle_days, streak_bonus: policy.streak_bonus, daily_cap: policy.daily_cap, version: policy.version },
    days: rows.results,
    next_check_in_at: iso(nextBusinessDayStartUtc(now)),
    // 今天适用的加倍活动；没有时预告 7 天内开始的活动
    boost: boostView(await boostOn(db, today)),
    upcoming_boost: boostView(await upcomingBoost(db, today, businessDate(now + 7 * DAY))),
  });
});

pointsRoutes.get("/me/points", async (c) => {
  const actor = requireUser(c);
  const db = c.env.DB;
  const policy = await currentPolicy(db, businessDate(nowMs()));
  const b = boostView(await boostOn(db, businessDate(nowMs())));
  return ok(c, {
    available_points: await balance(db, actor.userId),
    policy_version: policy.version,
    rules: `${b ? `【进行中】${b.label}。` : ""}每日签到 ${policy.base_points} 积分；连续签到每满 ${policy.streak_cycle_days} 天额外 ${policy.streak_bonus} 积分；发布二创、参与官方活动也能获得积分。积分可在积分商城兑换官方表情包，不可充值、转让或提现，目前不过期。`,
  });
});

pointsRoutes.get("/me/points/ledger", async (c) => {
  const actor = requireUser(c);
  const limit = pageLimit(c.req.query("limit"));
  const cursor = decodeCursor(c.req.query("cursor"));
  const params: unknown[] = [actor.userId];
  let cur = "";
  if (cursor) {
    params.push(cursor[0], cursor[1]);
    cur = `AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))`;
  }
  params.push(limit + 1);
  const rows = await c.env.DB.prepare(`SELECT id, delta, event_type, reason, policy_version, created_at FROM points_ledger WHERE user_id = ?1 ${cur} ORDER BY created_at DESC, id DESC LIMIT ?${params.length}`)
    .bind(...params)
    .all<{ id: string; created_at: number } & Record<string, unknown>>();
  const items = rows.results.slice(0, limit);
  const last = items[items.length - 1];
  return ok(c, items.map((r) => ({ ...r, created_at: iso(r.created_at) })), 200, { next_cursor: rows.results.length > limit && last ? encodeCursor(last.created_at, last.id) : null });
});
