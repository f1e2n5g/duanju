import { sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/http";

export interface ContentRow {
  id: string;
  kind: "official_episode" | "official_extra" | "fan_work" | "post";
  origin: "official" | "fan";
  primary_series_id: string | null;
  publication_status: "unpublished" | "scheduled" | "published" | "suspended" | "archived";
  published_revision_id: string | null;
  published_at: number | null;
  version: number;
  created_by: string;
  created_at: number;
}

export interface RevisionRow {
  pending_asset_id?: string | null;
  processing_error?: string | null;
  id: string;
  content_id: string;
  revision_no: number;
  title: string;
  synopsis: string;
  body_text: string;
  media_version_id: string | null;
  /** 二创附带的抖音影片链接（0019） */
  external_url?: string | null;
  /** 二创资料（0058）：素材出处集数（JSON 数组）、剧透到第几集、警告标签（JSON 数组；NULL = 未填） */
  source_episodes?: string | null;
  spoiler_upto?: number | null;
  warning_tags?: string | null;
  access_mode: "public" | "login" | "member";
  rights_source: string;
  ai_declaration: string;
  review_status: "draft" | "submitted" | "in_review" | "changes_requested" | "approved" | "rejected";
  content_hash: string | null;
  created_by: string;
  submitted_by: string | null;
  submitted_at: number | null;
  edit_version: number;
  created_at: number;
  updated_at: number;
}

export async function loadContent(db: D1Database, id: string): Promise<ContentRow> {
  const c = await db.prepare(`SELECT * FROM contents WHERE id = ?1`).bind(id).first<ContentRow>();
  if (!c) throw new AppError("RESOURCE_NOT_FOUND");
  return c;
}

export async function loadRevision(db: D1Database, contentId: string, revisionId: string): Promise<RevisionRow> {
  const r = await db.prepare(`SELECT * FROM content_revisions WHERE id = ?1 AND content_id = ?2`).bind(revisionId, contentId).first<RevisionRow>();
  if (!r) throw new AppError("RESOURCE_NOT_FOUND");
  return r;
}

/** 绑定审核的版本摘要：任何影响正片、权利或访问范围的字段变化都会改变摘要 */
export async function revisionHash(
  r: Pick<RevisionRow, "title" | "synopsis" | "body_text" | "media_version_id" | "access_mode" | "rights_source" | "ai_declaration" | "external_url" | "source_episodes" | "spoiler_upto" | "warning_tags">,
): Promise<string> {
  const base: unknown[] = [r.title, r.synopsis, r.body_text, r.media_version_id, r.access_mode, r.rights_source, r.ai_declaration];
  // 外部链接只在有值时加入摘要：0019 之前送审的版本摘要保持不变
  if (r.external_url) base.push(r.external_url);
  // 二创资料（0058）同理：都未填写时摘要不变，已在审核中的旧投稿不受影响
  if (r.source_episodes != null || r.spoiler_upto != null || r.warning_tags != null) base.push({ fan: [r.source_episodes ?? null, r.spoiler_upto ?? null, r.warning_tags ?? null] });
  return sha256Hex(JSON.stringify(base));
}

function jsonList<T>(s: string | null | undefined): T[] | null {
  if (s == null) return null;
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? (v as T[]) : null;
  } catch {
    return null;
  }
}

/** 二创资料的对外形态 */
export function fanMetaView(r: Pick<RevisionRow, "source_episodes" | "spoiler_upto" | "warning_tags">) {
  // source_episodes：null = 尚未填写；[] = 作者确认没有使用正片画面（只用花絮或原创内容）
  return { source_episodes: jsonList<number>(r.source_episodes), spoiler_upto: r.spoiler_upto ?? null, warning_tags: jsonList<string>(r.warning_tags) };
}

export async function singleOperatorMode(db: D1Database): Promise<{ enabled: boolean; version: number }> {
  const r = await db.prepare(`SELECT enabled, version FROM operation_modes WHERE key = 'staff.single_operator_mode'`).first<{ enabled: number; version: number }>();
  return { enabled: r?.enabled === 1, version: r?.version ?? 1 };
}

export function revisionView(r: RevisionRow) {
  return {
    id: r.id,
    revision_no: r.revision_no,
    title: r.title,
    synopsis: r.synopsis,
    body_text: r.body_text,
    media_version_id: r.media_version_id,
    external_url: r.external_url ?? null,
    ...fanMetaView(r),
    access_mode: r.access_mode,
    rights_source: r.rights_source,
    ai_declaration: r.ai_declaration,
    review_status: r.review_status,
    pending_asset_id:r.pending_asset_id, processing_error:r.processing_error,
    content_hash: r.content_hash,
    submitted_at: r.submitted_at ? new Date(r.submitted_at).toISOString() : null,
    edit_version: r.edit_version,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
  };
}
