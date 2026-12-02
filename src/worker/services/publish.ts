import type { Env } from "../env";
import { auditStmt } from "../lib/audit";
import { guardChanged, runBatch } from "../lib/http";
import { MINUTE, nowMs } from "../lib/time";
import { revisionHash, type RevisionRow } from "./content";
import { awardFanworkPublish } from "../routes/rewards";

export type PublishResult = { ok: true } | { ok: false; code: string };

/**
 * 执行发布任务（立即发布与 Cron 排程共用）。执行时重新核验：
 * 版本仍为 approved、最后一次审核结论为 approved 且摘要与当前版本一致、影片就绪、内容未归档。
 * 租约保证并发/重试只执行一次。
 */
export async function executePublication(env: Env, jobId: string, actorUserId: string | null, requestId: string): Promise<PublishResult> {
  const db = env.DB;
  const now = nowMs();
  const job = await db
    .prepare(
      `UPDATE publication_jobs SET status = 'running', attempts = attempts + 1, lease_until = ?2, updated_at = ?3
       WHERE id = ?1 AND publish_at <= ?3 AND (status = 'pending' OR (status = 'running' AND lease_until < ?3))
       RETURNING id, content_id, revision_id, requested_by`,
    )
    .bind(jobId, now + MINUTE, now)
    .first<{ id: string; content_id: string; revision_id: string; requested_by: string }>();
  if (!job) return { ok: false, code: "NOT_DUE_OR_TAKEN" };

  const fail = async (code: string): Promise<PublishResult> => {
    await runBatch(db, [
      db.prepare(`UPDATE publication_jobs SET status = 'failed', failure_code = ?2, lease_until = NULL, updated_at = ?3 WHERE id = ?1`).bind(job.id, code, now),
      db.prepare(`UPDATE contents SET publication_status = 'unpublished', version = version + 1, updated_at = ?2 WHERE id = ?1 AND publication_status = 'scheduled'`).bind(job.content_id, now),
      auditStmt(db, { actor: null, action: "content.publication_failed", targetType: "publication_job", targetId: job.id, after: { code, executed_by: actorUserId ?? "scheduler" }, result: "failed", requestId, at: now }),
    ]);
    return { ok: false, code };
  };

  const [revR, reviewR, contentR] = await db.batch([
    db.prepare(`SELECT * FROM content_revisions WHERE id = ?1 AND content_id = ?2`).bind(job.revision_id, job.content_id),
    db.prepare(`SELECT decision, content_hash FROM review_records WHERE revision_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1`).bind(job.revision_id),
    db.prepare(
      `SELECT c.kind, c.publication_status, pr.revision_no AS online_revision_no
       FROM contents c LEFT JOIN content_revisions pr ON pr.id = c.published_revision_id WHERE c.id = ?1`,
    ).bind(job.content_id),
  ]);
  const rev = revR!.results[0] as RevisionRow | undefined;
  const review = reviewR!.results[0] as { decision: string; content_hash: string } | undefined;
  const content = contentR!.results[0] as { kind: string; publication_status: string; online_revision_no: number | null } | undefined;
  if (!rev || !content) return fail("NOT_FOUND");
  if (content.publication_status === "archived") return fail("CONTENT_ARCHIVED");
  // 排程执行时也再检查一次：线上已有更新的版本，就不再用旧版本覆盖
  if (content.online_revision_no != null && rev.revision_no < content.online_revision_no) return fail("REVISION_OLDER_THAN_PUBLISHED");
  if (rev.review_status !== "approved" || review?.decision !== "approved") return fail("REVISION_NOT_APPROVED");
  const hash = await revisionHash(rev);
  if (hash !== rev.content_hash || hash !== review.content_hash) return fail("REVIEW_HASH_MISMATCH");
  if (content.kind === "official_episode" || content.kind === "fan_work") {
    if (!rev.media_version_id) return fail("MEDIA_NOT_READY");
    const mv = await db.prepare(`SELECT processing_status FROM media_versions WHERE id = ?1`).bind(rev.media_version_id).first<{ processing_status: string }>();
    if (mv?.processing_status !== "ready") return fail("MEDIA_NOT_READY");
  }

  await runBatch(db, [
    db
      .prepare(
        `UPDATE contents SET publication_status = 'published', published_revision_id = ?2, published_at = ?3, version = version + 1, updated_at = ?3
         WHERE id = ?1 AND publication_status != 'archived'`,
      )
      .bind(job.content_id, job.revision_id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    db.prepare(`UPDATE publication_jobs SET status = 'succeeded', executed_at = ?2, lease_until = NULL, updated_at = ?2 WHERE id = ?1 AND status = 'running'`).bind(job.id, now),
    guardChanged(db, "INVALID_STATE_TRANSITION"),
    auditStmt(db, {
      actor: null,
      action: "content.published",
      targetType: "content",
      targetId: job.content_id,
      after: { revision_id: job.revision_id, publication_job_id: job.id, executed_by: actorUserId ?? "scheduler", requested_by: job.requested_by },
      requestId,
      at: now,
    }),
  ]);
  // 二创第一次上架：发放“发布二创”积分（每件一次、每日有上限；失败不影响上架）
  if (content.kind === "fan_work") await awardFanworkPublish(env, job.content_id).catch(() => false);
  return { ok: true };
}

/** Cron：执行到期的排程发布（以 publish_at 判断，不假定 Cron 准时） */
export async function runDuePublications(env: Env): Promise<number> {
  const now = nowMs();
  const due = await env.DB.prepare(
    `SELECT id FROM publication_jobs WHERE publish_at <= ?1 AND (status = 'pending' OR (status = 'running' AND lease_until < ?1)) ORDER BY publish_at LIMIT 20`,
  )
    .bind(now)
    .all<{ id: string }>();
  let done = 0;
  for (const j of due.results) {
    const r = await executePublication(env, j.id, null, `cron_${now}`);
    if (r.ok) done++;
  }
  return done;
}
