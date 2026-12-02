import type { Actor, Env } from "../env";
import { runBatch } from "../lib/http";
import { auditStmt } from "../lib/audit";
import { newId } from "../lib/ids";
import { nowMs } from "../lib/time";

/**
 * 彻底删除官方内容（可连同整部作品）。
 * 一个 D1 批次内完成（要么全删，要么全不删）；审核记录、社区处置记录的只追加触发器
 * 只在本批次写入 purge_guard 期间放行。数据库删除成功后再删 R2 源文件与 HLS 文件。
 * 操作本身写入 audit_events（不可删）。
 */
export interface PurgeResult {
  contents: number;
  r2_objects: number;
  r2_failed: number;
}

export async function purgeOfficial(
  env: Env,
  opts: { actor: Actor; requestId: string; contentIds: string[]; seriesId?: string; reason: string; snapshot: unknown; action?: string },
): Promise<PurgeResult> {
  const db = env.DB;
  const ids = JSON.stringify(opts.contentIds);
  const now = nowMs();

  // 先收集要删的存储对象（批次后数据库里就查不到了）
  const [resources, assets, uploads, postMedia] = await db.batch([
    db.prepare(
      `SELECT mr.storage_key FROM media_resources mr JOIN media_versions v ON v.id = mr.media_version_id
       JOIN media_assets a ON a.id = v.asset_id WHERE a.content_id IN (SELECT value FROM json_each(?1))`,
    ).bind(ids),
    db.prepare(`SELECT storage_key FROM media_assets WHERE content_id IN (SELECT value FROM json_each(?1))`).bind(ids),
    db.prepare(`SELECT object_key, multipart_upload_id, upload_status FROM upload_sessions WHERE content_id IN (SELECT value FROM json_each(?1))`).bind(ids),
    db.prepare(`SELECT storage_key FROM post_media WHERE content_id IN (SELECT value FROM json_each(?1))`).bind(ids),
  ]);
  const mediaKeys = [...new Set((resources!.results as Array<{ storage_key: string }>).map((r) => r.storage_key))];
  const postMediaKeys = (postMedia!.results as Array<{ storage_key: string }>).map((r) => r.storage_key);
  const uploadRows = uploads!.results as Array<{ object_key: string; multipart_upload_id: string | null; upload_status: string }>;
  const uploadKeys = [...new Set([...(assets!.results as Array<{ storage_key: string }>).map((r) => r.storage_key), ...uploadRows.map((u) => u.object_key)])];

  const IDS = `(SELECT value FROM json_each(?1))`;
  const COMMENTS = `(SELECT id FROM comments WHERE content_id IN ${IDS})`;
  const TARGETS = `(SELECT id FROM interaction_targets WHERE content_id IN ${IDS} OR comment_id IN ${COMMENTS})`;
  const REVS = `(SELECT id FROM content_revisions WHERE content_id IN ${IDS})`;
  const ASSETS = `(SELECT id FROM media_assets WHERE content_id IN ${IDS})`;
  const VERSIONS = `(SELECT id FROM media_versions WHERE asset_id IN ${ASSETS})`;
  const UPLOADS = `(SELECT id FROM upload_sessions WHERE content_id IN ${IDS})`;
  const guardId = newId("pg");
  const q = (sql: string) => db.prepare(sql).bind(ids);

  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO purge_guard (id, target_id, created_at) VALUES (?1, ?2, ?3)`).bind(guardId, opts.seriesId ?? opts.contentIds[0] ?? "", now),
    // 解开 contents ↔ content_revisions 的循环外键
    q(`UPDATE contents SET published_revision_id = NULL, publication_status = 'archived', updated_at = ${now} WHERE id IN ${IDS}`),
    // 互动与社区
    q(`DELETE FROM likes WHERE target_id IN ${TARGETS}`),
    q(`DELETE FROM moderation_actions WHERE comment_id IN ${COMMENTS} OR report_id IN (SELECT id FROM reports WHERE target_id IN ${TARGETS})`),
    q(`DELETE FROM reports WHERE target_id IN ${TARGETS}`),
    q(`DELETE FROM interaction_targets WHERE content_id IN ${IDS} OR comment_id IN ${COMMENTS}`),
    q(`DELETE FROM mentions WHERE (source_type = 'comment' AND source_id IN ${COMMENTS}) OR (source_type = 'post' AND source_id IN ${IDS})`),
    q(`DELETE FROM comment_revisions WHERE comment_id IN ${COMMENTS}`),
    q(`DELETE FROM comments WHERE content_id IN ${IDS}`),
    // 播放与统计
    q(`DELETE FROM watch_progress WHERE content_id IN ${IDS}`),
    q(`DELETE FROM playback_sessions WHERE content_id IN ${IDS}`),
    q(`DELETE FROM watch_completions WHERE content_id IN ${IDS}`),
    q(`DELETE FROM content_stats WHERE content_id IN ${IDS}`),
    q(`DELETE FROM content_event_marks WHERE content_id IN ${IDS}`),
    q(`DELETE FROM content_watch_daily WHERE content_id IN ${IDS}`),
    q(`DELETE FROM kpi_awards WHERE content_id IN ${IDS}`),
    q(`DELETE FROM fan_collaborators WHERE content_id IN ${IDS}`),
    q(`UPDATE series_follows SET source_content_id = NULL WHERE source_content_id IN ${IDS}`),
    // 版本、审核、发布
    q(`DELETE FROM publication_jobs WHERE content_id IN ${IDS}`),
    q(`DELETE FROM review_records WHERE revision_id IN ${REVS}`),
    q(`DELETE FROM revision_participants WHERE revision_id IN ${REVS}`),
    q(`DELETE FROM content_revisions WHERE content_id IN ${IDS}`),
    q(`DELETE FROM episodes WHERE content_id IN ${IDS}`),
    // 影片
    q(`DELETE FROM media_resources WHERE media_version_id IN ${VERSIONS}`),
    q(`DELETE FROM media_versions WHERE asset_id IN ${ASSETS}`),
    q(`DELETE FROM media_jobs WHERE asset_id IN ${ASSETS}`),
    q(`DELETE FROM media_assets WHERE content_id IN ${IDS}`),
    q(`DELETE FROM upload_parts WHERE upload_id IN ${UPLOADS}`),
    q(`DELETE FROM upload_sessions WHERE content_id IN ${IDS}`),
    q(`DELETE FROM post_media WHERE content_id IN ${IDS}`),
    q(`DELETE FROM contents WHERE id IN ${IDS}`),
  ];

  if (opts.seriesId) {
    const sid = opts.seriesId;
    stmts.push(
      // 引用这部作品的粉丝二创、帖子、小说保留，只解除关联
      db.prepare(`UPDATE contents SET primary_series_id = NULL WHERE primary_series_id = ?1`).bind(sid),
      db.prepare(`UPDATE novels SET series_id = NULL WHERE series_id = ?1`).bind(sid),
      db.prepare(`UPDATE media_assets SET series_id = NULL WHERE series_id = ?1`).bind(sid),
      db.prepare(`UPDATE upload_sessions SET series_id = NULL WHERE series_id = ?1`).bind(sid),
      db.prepare(`DELETE FROM series_follows WHERE series_id = ?1`).bind(sid),
      db.prepare(`DELETE FROM role_scopes WHERE series_id = ?1`).bind(sid),
      db.prepare(`DELETE FROM permission_grants WHERE series_id = ?1`).bind(sid),
      db.prepare(`DELETE FROM staff_invitation_scopes WHERE series_id = ?1`).bind(sid),
      db.prepare(`DELETE FROM series WHERE id = ?1`).bind(sid),
    );
  }

  stmts.push(
    db.prepare(`DELETE FROM purge_guard WHERE id = ?1`).bind(guardId),
    auditStmt(db, {
      actor: opts.actor,
      action: opts.action ?? (opts.seriesId ? "series.purge" : "content.purge"),
      targetType: opts.seriesId ? "series" : "content",
      targetId: opts.seriesId ?? opts.contentIds.join(","),
      before: opts.snapshot,
      after: { media_objects: mediaKeys.length, source_objects: uploadKeys.length },
      reason: opts.reason,
      requestId: opts.requestId,
      at: now,
    }),
  );
  await runBatch(db, stmts);

  // 存储清理：失败不回滚数据库（文件已无引用，不会再被播放），只计数
  let failed = 0;
  for (const u of uploadRows) {
    if (u.multipart_upload_id && ["created", "uploading"].includes(u.upload_status)) {
      await env.UPLOAD_BUCKET.resumeMultipartUpload(u.object_key, u.multipart_upload_id).abort().catch(() => undefined);
    }
  }
  const del = async (bucket: R2Bucket, keys: string[]) => {
    for (let i = 0; i < keys.length; i += 1000) {
      const chunk = keys.slice(i, i + 1000);
      try {
        await bucket.delete(chunk);
      } catch {
        failed += chunk.length;
      }
    }
  };
  await del(env.MEDIA_BUCKET, [...mediaKeys, ...postMediaKeys]);
  await del(env.UPLOAD_BUCKET, uploadKeys);
  return { contents: opts.contentIds.length, r2_objects: mediaKeys.length + uploadKeys.length, r2_failed: failed };
}
