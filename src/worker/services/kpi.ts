import type { Actor, Env } from "../env";
import { newId } from "../lib/ids";
import { nowMs } from "../lib/time";
import { loadSettings, type KpiTier, type KpiWeights } from "./settings";
import { isEmailVerified } from "./limits";
import { acceptedCollaborator, coCreditStmts, splitPoints } from "./collab";

export interface FanMetrics {
  content_id: string;
  user_id: string;
  title: string;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  follows: number;
  featured_at: number | null;
  published_at: number | null;
}

/** 已发布二创作品的真实互动数据（观看/分享按观众每日去重；追剧为从该作品发起的追剧数） */
export async function fanMetrics(db: D1Database, contentId?: string): Promise<FanMetrics[]> {
  const rows = await db
    .prepare(
      `SELECT c.id AS content_id, c.created_by AS user_id, r.title, c.featured_at, c.published_at,
              COALESCE(s.views, 0) AS views, COALESCE(s.shares, 0) AS shares,
              COALESCE((SELECT like_count FROM interaction_targets t WHERE t.content_id = c.id), 0) AS likes,
              (SELECT COUNT(*) FROM comments cm WHERE cm.content_id = c.id AND cm.status = 'published') AS comments,
              (SELECT COUNT(*) FROM series_follows f WHERE f.source_content_id = c.id) AS follows
       FROM contents c JOIN content_revisions r ON r.id = c.published_revision_id
       LEFT JOIN content_stats s ON s.content_id = c.id
       WHERE c.kind = 'fan_work' AND c.publication_status = 'published' AND (?1 = '' OR c.id = ?1)
       ORDER BY c.published_at DESC LIMIT 500`,
    )
    .bind(contentId ?? "")
    .all<FanMetrics>();
  return rows.results;
}

export function kpiScore(m: Pick<FanMetrics, "views" | "likes" | "comments" | "shares" | "follows">, w: KpiWeights): number {
  return Math.round(m.views * w.views + m.likes * w.likes + m.comments * w.comments + m.shares * w.shares + m.follows * w.follows);
}

/**
 * 按档位发放 KPI 积分（定时任务调用，可重复执行）：
 * kpi_awards 主键 (作品, 档位) 与积分流水唯一来源键双重保证每档只奖励一次。
 */
export async function awardKpi(env: Env): Promise<number> {
  const db = env.DB;
  const { values } = await loadSettings(db);
  const tiers: KpiTier[] = values["kpi.tiers"];
  if (!tiers.length) return 0;
  const awarded = await db.prepare(`SELECT content_id, tier_index FROM kpi_awards`).all<{ content_id: string; tier_index: number }>();
  const done = new Set(awarded.results.map((a) => `${a.content_id}:${a.tier_index}`));
  let count = 0;
  for (const m of await fanMetrics(db)) {
    const score = kpiScore(m, values["kpi.weights"]);
    for (let i = 0; i < tiers.length; i++) {
      const t = tiers[i]!;
      if (score < t.score || done.has(`${m.content_id}:${i}`)) continue;
      const now = nowMs();
      // 联合投稿：两人平分
      const co = await acceptedCollaborator(db, m.content_id);
      const share = splitPoints(t.points, !!co);
      try {
        await db.batch([
          db.prepare(`INSERT INTO kpi_awards (content_id, tier_index, tier_score, score_at_award, points, user_id, awarded_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`).bind(m.content_id, i, t.score, score, t.points, m.user_id, now),
          db.prepare(`INSERT OR IGNORE INTO points_accounts (user_id, balance, updated_at) VALUES (?1, 0, ?2)`).bind(m.user_id, now),
          db
            .prepare(`INSERT INTO points_ledger (id, user_id, delta, event_type, source_key, reason, created_at) VALUES (?1, ?2, ?3, 'kpi_reward', ?4, ?5, ?6)`)
            .bind(newId("pl"), m.user_id, share.main, `kpi:${m.content_id}:${i}`, `二创《${m.title}》达到 ${t.score} 分档${co ? "（联合投稿平分）" : ""}`, now),
          db
            .prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at) VALUES (?1, ?2, 'points', ?3, ?4, ?5, ?6, ?7)`)
            .bind(newId("ntf"), m.user_id, `作品达标奖励 +${share.main} 积分`, `你的二创《${m.title}》热度达到 ${t.score} 分${co ? "（联合投稿，奖励两人平分）" : ""}`, `/posts/${m.content_id}`, `kpi:${m.content_id}:${i}`, now),
          ...(co
            ? coCreditStmts(db, { userId: co, points: share.co, eventType: "kpi_reward", sourceKey: `kpi:${m.content_id}:${i}:co`, reason: `联合投稿二创《${m.title}》达到 ${t.score} 分档（平分）`, title: `作品达标奖励 +${share.co} 积分`, body: `你参与的二创《${m.title}》热度达到 ${t.score} 分，奖励两人平分`, link: `/posts/${m.content_id}`, now })
            : []),
        ]);
        count++;
      } catch {
        /* 已奖励（主键冲突）则跳过 */
      }
    }
  }
  return count;
}

/** 投稿门槛（工作人员不受限） */
export async function submissionEligibility(db: D1Database, actor: Actor) {
  const { values: s } = await loadSettings(db);
  const [streak, stats] = await db.batch([
    db.prepare(`SELECT COALESCE(MAX(streak_days), 0) AS n FROM check_ins WHERE user_id = ?1`).bind(actor.userId),
    db.prepare(`SELECT watch_seconds, completed_count FROM watch_stats WHERE user_id = ?1`).bind(actor.userId),
  ]);
  const best = (streak!.results[0] as { n: number }).n;
  const st = (stats!.results[0] as { watch_seconds: number; completed_count: number } | undefined) ?? { watch_seconds: 0, completed_count: 0 };
  const reqs = [
    { key: "checkin_streak", label: "最长连续签到", unit: "天", required: s["submissions.min_checkin_streak"], current: best },
    { key: "completed_episodes", label: "看完正片", unit: "集", required: s["submissions.min_completed_episodes"], current: st.completed_count },
    { key: "watch_minutes", label: "累计观看", unit: "分钟", required: s["submissions.min_watch_minutes"], current: Math.floor(st.watch_seconds / 60) },
  ]
    .filter((r) => r.required > 0)
    .map((r) => ({ ...r, met: r.current >= r.required }));
  const staff = !!actor.staff;
  // 邮箱验证门槛（后台开关）：单独返回，前端据此提示去“账号设置”验证
  const emailRequired = s["submissions.require_email"] && !staff;
  const emailVerified = emailRequired ? await isEmailVerified(db, actor.userId) : true;
  return {
    enabled: s["submissions.enabled"],
    staff_exempt: staff,
    requirements: reqs,
    email_required: emailRequired,
    email_verified: emailVerified,
    eligible: s["submissions.enabled"] && (staff || (reqs.every((r) => r.met) && emailVerified)),
  };
}
