import { AppError } from "../lib/http";
import { revisionHash, type RevisionRow } from "./content";
import { FAN_MIN_SHORT_SIDE } from "../../shared/fanwork";

export async function submissionAsset(db: D1Database, contentId: string, assetId: string) {
  const row = await db.prepare(`SELECT j.status, v.id AS version_id FROM media_assets a
    JOIN media_jobs j ON j.asset_id=a.id LEFT JOIN media_versions v ON v.id=j.output_version_id
    WHERE a.id=? AND a.content_id=? ORDER BY j.created_at DESC LIMIT 1`).bind(assetId, contentId).first<{status:string;version_id:string|null}>();
  if (!row || ["failed","cancelled"].includes(row.status)) throw new AppError("MEDIA_NOT_READY");
  return row.status === "succeeded" ? row.version_id : null;
}

export async function finishSubmissions(db: D1Database) {
  const rows = await db.prepare(`SELECT r.*, c.origin, j.status, v.id AS output, v.duration_ms, v.width, v.height,
      EXISTS (SELECT 1 FROM staff_memberships sm WHERE sm.user_id=r.submitted_by AND sm.status='active') AS staff_submitter
    FROM content_revisions r
    JOIN contents c ON c.id=r.content_id JOIN media_jobs j ON j.asset_id=r.pending_asset_id
    LEFT JOIN media_versions v ON v.id=j.output_version_id
    WHERE r.review_status='submitted' AND j.status IN ('succeeded','failed','cancelled')
    AND j.id=(SELECT id FROM media_jobs WHERE asset_id=r.pending_asset_id ORDER BY created_at DESC LIMIT 1)
    LIMIT 50`).all<RevisionRow & {pending_asset_id:string; origin:string; status:string; output:string|null; duration_ms:number; width:number|null; height:number|null; staff_submitter:number}>();
  for (const row of rows.results) {
    const short = Math.min(row.width ?? 0, row.height ?? 0);
    const error = row.status !== "succeeded" || !row.output ? "影片处理失败，请重新上传。" :
      row.origin === "fan" && row.duration_ms > 600000 ? "影片超过10分钟，请重新上传。" :
      row.origin === "fan" && row.staff_submitter !== 1 && short < FAN_MIN_SHORT_SIDE ? `影片清晰度不足：需要 720p 以上（短边至少 ${FAN_MIN_SHORT_SIDE} 像素），这支是 ${row.width ?? "?"}×${row.height ?? "?"}，请重新导出后上传。` : null;
    const version = error ? null : row.output;
    const hash = error ? null : await revisionHash({...row, media_version_id:version});
    await db.prepare(`UPDATE content_revisions SET pending_asset_id=NULL, media_version_id=?, content_hash=?, processing_error=?,
      review_status=?, edit_version=edit_version+1, updated_at=? WHERE id=? AND pending_asset_id=? AND review_status='submitted'`)
      .bind(version,hash,error,error ? "draft" : "submitted",Date.now(),row.id,row.pending_asset_id).run();
  }
}
