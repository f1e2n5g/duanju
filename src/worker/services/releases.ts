import type { Env } from "../env";
import { AppError } from "../lib/http";
import { newId } from "../lib/ids";
import { nowMs } from "../lib/time";
import { resolveShare } from "../routes/chat";
import { feedGroups, insertMsgStmts, topicOfShare } from "../routes/chat-social";

/**
 * 后台代发与排程发布：贴图包（积分商城商品）、播客、小说。
 *   排程期间作品保持不公开（小说 draft、播客 hidden、商品 draft），到点由 cron 上架，
 *   并按设定发分享卡片到官方群、给全体会员发站内通知（浏览器推送由既有的通知推送任务送出）。
 */
export type ReleaseType = "novel" | "podcast" | "reward";

export interface ReleaseRow {
  id: string; target_type: ReleaseType; target_id: string; title: string; publish_at: number;
  push_group: number; notify_all: number; notify_title: string; notify_body: string;
  status: string; result_json: string | null; error: string | null; created_by: string | null;
  created_at: number; updated_at: number; done_at: number | null;
}

/** 按 登录名 / 昵称 / 主页 ID 找会员（昵称重名时要求改用登录名） */
export async function resolveMember(db: D1Database, q: string) {
  const s = q.trim();
  if (!s) throw new AppError("VALIDATION_FAILED", [{ path: "member", message: "请填写会员", code: "required" }]);
  const sel = `SELECT u.id AS user_id, pi.id AS identity_id, pi.display_name AS name, u.login_name
    FROM users u JOIN public_identities pi ON pi.id = u.default_identity_id WHERE u.status = 'active'`;
  type M = { user_id: string; identity_id: string; name: string; login_name: string };
  const exact = await db.prepare(`${sel} AND (u.login_name_normalized = lower(?1) OR pi.id = ?1 OR u.id = ?1) LIMIT 1`).bind(s).first<M>();
  if (exact) return exact;
  const byName = (await db.prepare(`${sel} AND pi.display_name = ?1 LIMIT 3`).bind(s).all<M>()).results;
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new AppError("VALIDATION_FAILED", [{ path: "member", message: `有 ${byName.length} 位会员叫「${s}」，请改填登录名`, code: "ambiguous" }]);
  throw new AppError("VALIDATION_FAILED", [{ path: "member", message: `找不到会员「${s}」`, code: "not_found" }]);
}

/** 目标当前状态与标题（排程前检查用） */
export async function loadTarget(db: D1Database, type: ReleaseType, id: string) {
  if (type === "novel") {
    const r = await db.prepare(`SELECT id, title, publication_status AS status, visibility FROM novels WHERE id = ?1`).bind(id).first<{ id: string; title: string; status: string; visibility: string }>();
    if (!r || r.status === "archived") throw new AppError("RESOURCE_NOT_FOUND");
    return { title: r.title, live: r.status === "published" && r.visibility === "public", status: r.status };
  }
  if (type === "podcast") {
    const r = await db.prepare(`SELECT id, title, status FROM podcasts WHERE id = ?1`).bind(id).first<{ id: string; title: string; status: string }>();
    if (!r || r.status === "deleted") throw new AppError("RESOURCE_NOT_FOUND");
    return { title: r.title, live: r.status === "published", status: r.status };
  }
  const r = await db.prepare(`SELECT id, title, status, pack_key FROM rewards WHERE id = ?1`).bind(id).first<{ id: string; title: string; status: string; pack_key: string | null }>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  if (!r.pack_key) throw new AppError("INVALID_STATE_TRANSITION", { reason: "pack_required", user_message: "请先上传压缩包再排程上架" });
  return { title: r.title, live: r.status === "on_sale", status: r.status };
}

/** 排程期间先下架，避免提前曝光 */
export function holdStmt(db: D1Database, type: ReleaseType, id: string, now: number) {
  if (type === "novel") return db.prepare(`UPDATE novels SET publication_status = 'draft', updated_at = ?2 WHERE id = ?1 AND publication_status != 'published'`).bind(id, now);
  if (type === "podcast") return db.prepare(`UPDATE podcasts SET status = 'hidden', hidden_reason = '排程发布中', updated_at = ?2 WHERE id = ?1 AND status != 'published'`).bind(id, now);
  return db.prepare(`UPDATE rewards SET status = 'draft', updated_at = ?2 WHERE id = ?1 AND status != 'on_sale'`).bind(id, now);
}

const LINK: Record<ReleaseType, (id: string) => string> = {
  novel: (id) => `/novels/${id}`,
  podcast: (id) => `/podcasts/${id}`,
  reward: (id) => `/rewards?item=${id}`,
};
const LABEL: Record<ReleaseType, string> = { novel: "新小说上架", podcast: "新播客上线", reward: "新贴图上架" };

/** 上架一笔：改状态 → 官方群卡片 → 全体通知。各步骤可重复执行（幂等）。 */
export async function executeRelease(env: Env, rel: ReleaseRow, now = nowMs()) {
  const db = env.DB;
  const res: Record<string, number | string> = {};
  if (rel.target_type === "novel") {
    const r = await db.prepare(`UPDATE novels SET publication_status = 'published', published_at = ?2, updated_at = ?2, version = version + 1
        WHERE id = ?1 AND publication_status IN ('draft','pending','published')`).bind(rel.target_id, now).run();
    if (!r.meta.changes) throw new Error("novel_unavailable");
    await db.prepare(`UPDATE novel_chapters SET status = 'published', published_at = COALESCE(published_at, ?2), updated_at = ?2
        WHERE novel_id = ?1 AND status IN ('draft','pending')`).bind(rel.target_id, now).run().catch(() => undefined);
  } else if (rel.target_type === "podcast") {
    // created_at 改成发布时刻：列表按新排在前面
    const r = await db.prepare(`UPDATE podcasts SET status = 'published', hidden_reason = NULL, created_at = ?2, updated_at = ?2 WHERE id = ?1 AND status IN ('hidden','published')`).bind(rel.target_id, now).run();
    if (!r.meta.changes) throw new Error("podcast_unavailable");
  } else {
    const r = await db.prepare(`UPDATE rewards SET status = 'on_sale', updated_at = ?2 WHERE id = ?1 AND pack_key IS NOT NULL`).bind(rel.target_id, now).run();
    if (!r.meta.changes) throw new Error("reward_unavailable");
  }
  res.published = 1;

  if (rel.push_group) {
    const card = await resolveShare(db, rel.target_type, rel.target_id);
    // 按群分类推：播客→播客群、小说→小说群、贴图包→票卡群；「综合」群都推
    const groups = card ? await feedGroups(db, topicOfShare(card)) : [];
    let n = 0;
    if (card) {
      for (const g of groups) {
        await db.batch(insertMsgStmts(db, g.id, { id: newId("cm"), sender: null, kind: "share", body: `${LABEL[rel.target_type]}，快来看看吧`, meta: { share: card, feed: true, release: rel.id }, preview: `[${LABEL[rel.target_type]}] ${card.title}`, now: now + n }));
        n++;
      }
    }
    res.group_messages = n;
  }

  if (rel.notify_all) {
    const title = (rel.notify_title || `${LABEL[rel.target_type]}：${rel.title}`).slice(0, 60);
    const body = rel.notify_body || "点开就能看";
    const r = await db.prepare(`INSERT OR IGNORE INTO notifications (id, user_id, template, title, body, link_path, event_key, created_at)
        SELECT 'ntf_' || lower(hex(randomblob(12))), u.id, 'system', ?1, ?2, ?3, ?4, ?5 FROM users u WHERE u.status = 'active' AND u.is_demo = 0`)
      .bind(title, body, LINK[rel.target_type](rel.target_id), `release:${rel.id}`, now).run();
    res.notified = r.meta.changes;
  }
  return res;
}

/** cron：执行到期的排程（每次最多 10 笔；先抢占再执行，避免两次 cron 重复发） */
export async function runDueReleases(env: Env, now: number) {
  const db = env.DB;
  // 卡在 running 超过 10 分钟的视为中断，放回 pending 重试（各步骤幂等）
  await db.prepare(`UPDATE scheduled_releases SET status = 'pending', updated_at = ?1 WHERE status = 'running' AND updated_at < ?2`).bind(now, now - 10 * 60_000).run();
  const due = (await db.prepare(`SELECT * FROM scheduled_releases WHERE status = 'pending' AND publish_at <= ?1 ORDER BY publish_at LIMIT 10`).bind(now).all<ReleaseRow>()).results;
  let done = 0;
  for (const rel of due) {
    const claim = await db.prepare(`UPDATE scheduled_releases SET status = 'running', updated_at = ?2 WHERE id = ?1 AND status = 'pending'`).bind(rel.id, now).run();
    if (!claim.meta.changes) continue;
    await finishRelease(env, rel, now);
    done++;
  }
  return done;
}

export async function finishRelease(env: Env, rel: ReleaseRow, now = nowMs()) {
  const db = env.DB;
  try {
    const res = await executeRelease(env, rel, now);
    await db.prepare(`UPDATE scheduled_releases SET status = 'done', result_json = ?2, error = NULL, done_at = ?3, updated_at = ?3 WHERE id = ?1`).bind(rel.id, JSON.stringify(res), now).run();
    return res;
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).slice(0, 200);
    await db.prepare(`UPDATE scheduled_releases SET status = 'failed', error = ?2, updated_at = ?3 WHERE id = ?1`).bind(rel.id, msg, now).run();
    console.error(JSON.stringify({ level: "error", job: "release", id: rel.id, message: msg }));
    return null;
  }
}
