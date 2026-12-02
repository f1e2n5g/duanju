// 固定请求 schema：一律 .strict()，拒绝多余字段（规格 05 §1.1、§14 第 7 项）。
import { z } from "zod";
import { GLOBAL_ONLY_ROLES, ROLE_KEYS } from "./permissions";

export const loginName = z
  .string()
  .trim()
  .min(3, "登录名至少 3 个字符")
  .max(32, "登录名最多 32 个字符")
  .regex(/^[A-Za-z0-9_.-]+$/, "登录名只能包含字母、数字、下划线、点和连字符");

export const password = z.string().min(8, "密码至少 8 位").max(128, "密码最多 128 位").regex(/[A-Za-z]/, "密码需包含英文字母").regex(/[0-9]/, "密码需包含数字");

export const displayName = z
  .string()
  .trim()
  .min(1, "请填写昵称")
  .max(30, "昵称最多 30 个字符");

const token = z.string().min(20).max(200);
const totpCode = z.string().regex(/^\d{6}$/, "请输入 6 位数字验证码");
const recoveryCode = z.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/, "恢复码格式不正确");
const reason = z.string().trim().min(2, "请填写原因").max(200, "原因最多 200 字");
const id = z.string().min(4).max(64);

export const OwnerBootstrapAccept = z
  .object({ token, login_name: loginName, password, display_name: displayName })
  .strict();

export const InvitationAccept = z
  .object({
    token,
    login_name: loginName.optional(),
    password: password.optional(),
    display_name: displayName.optional(),
  })
  .strict();

export const LoginRequest = z.object({ login_name: z.string().trim().min(3).max(254), password: z.string().min(1).max(128), remember: z.boolean().optional(), turnstile_token: z.string().max(2048).optional() }).strict();

export const MfaVerify = z
  .object({ challenge_id: id, code: z.union([totpCode, recoveryCode]) })
  .strict();

export const MfaEnrollment = z.object({ password: z.string().min(1).max(128) }).strict();
export const MfaConfirm = z.object({ enrollment_id: id, code: totpCode }).strict();
export const Reauth = z.object({ password: z.string().min(1).max(128), code: totpCode.optional() }).strict();

export const ProfilePatch = z
  .object({ display_name: displayName, expected_version: z.number().int().positive() })
  .strict();

const roleKey = z.enum(ROLE_KEYS);
const roleSpec = z
  .object({
    role_key: roleKey,
    scope_mode: z.enum(["all", "series"]),
    series_ids: z.array(id).max(50).default([]),
  })
  .strict()
  .refine((r) => (r.scope_mode === "series" ? r.series_ids.length > 0 : r.series_ids.length === 0), {
    message: "按剧集授权时必须指定剧集；全站授权不能附带剧集",
  })
  .refine((r) => !GLOBAL_ONLY_ROLES.includes(r.role_key) || r.scope_mode === "all", {
    message: "该角色只能是全站范围",
  });

export const StaffInvitationCreate = z
  .object({
    note: z.string().trim().max(100).default(""),
    role: roleSpec,
    expires_in_hours: z.number().int().min(1).max(72).default(24),
  })
  .strict();

export const StaffRolesPatch = z
  .object({
    roles: z.array(roleSpec).max(7),
    expected_version: z.number().int().positive(),
    reason,
  })
  .strict()
  .refine((b) => new Set(b.roles.map((r) => r.role_key)).size === b.roles.length, { message: "同一角色不能重复" });

export const StaffSuspension = z
  .object({ suspended: z.boolean(), expected_version: z.number().int().positive(), reason })
  .strict();

/** 把已注册的会员直接提升为工作人员（站主 2026-11-20 要求） */
export const StaffPromotion = z
  .object({ user_id: id, role: roleSpec, reason })
  .strict();

/** 移除工作人员身份（撤销全部角色与附加权限，账号保留为普通会员） */
export const StaffRemoval = z
  .object({ expected_version: z.number().int().positive(), reason })
  .strict();

/** 附加授权（矩阵中标为“附加”的权限） */
export const PermissionGrantCreate = z
  .object({ permission_key: z.string().min(3).max(64), reason, valid_days: z.number().int().min(1).max(365).nullable().default(null) })
  .strict();

export const AccountInvitationCreate = z
  .object({
    note: z.string().trim().max(100).default(""),
    expires_in_hours: z.number().int().min(1).max(168).default(72),
    is_demo: z.boolean().default(false),
  })
  .strict();

export const SeriesCreate = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "只能使用小写字母、数字和连字符"),
    title: z.string().trim().min(1).max(60),
    synopsis: z.string().max(2000).default(""),
    planned_episode_count: z.number().int().positive().nullable().default(null),
  })
  .strict();

export type RoleSpec = z.infer<typeof roleSpec>;

// ── 阶段 B：内容、上传、媒体、播放 ─────────────────────────────
const title60 = z.string().trim().min(1, "请填写标题").max(60, "标题最多 60 字");
const expectedVersion = z.number().int().positive();

export const SeriesPatch = z
  .object({
    title: z.string().trim().min(1).max(60).optional(),
    synopsis: z.string().max(2000).optional(),
    update_status: z.enum(["upcoming", "ongoing", "completed", "paused"]).optional(),
    planned_episode_count: z.number().int().positive().nullable().optional(),
    visibility: z.enum(["hidden", "visible"]).optional(),
    expected_version: expectedVersion,
  })
  .strict();

export const ContentCreate = z
  .object({
    kind: z.enum(["official_episode", "official_extra"]),
    series_id: id,
    season_no: z.number().int().positive().default(1),
    episode_no: z.number().int().positive().optional(),
    title: title60,
    synopsis: z.string().max(500).default(""),
    extra_type: z.enum(["bloopers", "trailer", "behind"]).optional(),
  })
  .strict()
  .refine((b) => b.kind !== "official_episode" || b.episode_no !== undefined, { message: "正片必须填写集数", path: ["episode_no"] });

export const ExtraType = z.enum(["bloopers", "trailer", "behind"]);

/** 批量修改集数 / 调整顺序：给出要改的正片及其新集数（同季内不得重复） */
export const EpisodeBatch = z
  .object({
    items: z
      .array(z.object({ content_id: id, episode_no: z.number().int().positive().max(9999) }).strict())
      .min(1)
      .max(500),
  })
  .strict();

/** 修改内容类型：正片 ↔ 花絮 / 预告 / 幕后 */
export const ContentTypePatch = z
  .object({
    kind: z.enum(["official_episode", "official_extra"]),
    extra_type: ExtraType.optional(),
    episode_no: z.number().int().positive().max(9999).optional(),
    /** 正片改为花絮类后，后面的集数自动往前补位 */
    close_gap: z.boolean().default(true),
    /** 花絮类改为正片且集数已被占用时，原集数及之后的正片往后顺延 */
    shift_following: z.boolean().default(false),
  })
  .strict()
  .refine((b) => b.kind !== "official_episode" || b.episode_no !== undefined, { message: "改为正片必须填写集数", path: ["episode_no"] })
  .refine((b) => b.kind !== "official_extra" || b.extra_type !== undefined, { message: "请选择花絮、预告或幕后", path: ["extra_type"] });

/** 彻底删除：需输入名称确认 */
export const PurgeRequest = z
  .object({
    confirm_title: z.string().trim().min(1).max(60),
    reason: z.string().trim().max(200).default(""),
  })
  .strict();

export const ContentsPurge = z
  .object({
    content_ids: z.array(id).min(1).max(200),
    confirm_count: z.number().int().positive(),
    reason: z.string().trim().max(200).default(""),
  })
  .strict();

export const RevisionPatch = z
  .object({
    title: title60.optional(),
    synopsis: z.string().max(500).optional(),
    body_text: z.string().max(5000).optional(),
    media_version_id: id.nullable().optional(),
    access_mode: z.enum(["public", "login", "member"]).optional(),
    rights_source: z.enum(["own_work", "licensed"]).optional(),
    ai_declaration: z.enum(["none", "ai_assisted", "ai_generated"]).optional(),
    expected_version: expectedVersion,
  })
  .strict();

export const RevisionCreate = z.object({ from_revision_id: id }).strict();
export const ContentSubmit = z.object({ revision_id: id, asset_id: id.optional() }).strict();
export const ReviewCreate = z
  .object({
    decision: z.enum(["approved", "changes_requested", "rejected"]),
    reason: z.string().trim().min(1, "请填写审核意见").max(500),
    expected_version: expectedVersion,
  })
  .strict();
export const PublicationCreate = z
  .object({ revision_id: id, publish_at: z.string().datetime().nullable().default(null), reason: z.string().trim().max(200).default("") })
  .strict();
export const SuspensionCreate = z.object({ reason: reason, expected_version: expectedVersion }).strict();
export const OperationModePatch = z.object({ enabled: z.boolean(), expected_version: expectedVersion, reason }).strict();

export const UploadCreate = z
  .object({
    purpose: z.literal("official_video"),
    content_id: id,
    revision_id: id.optional(),
    file_name: z.string().trim().min(1).max(200),
    // 只作参考：手机常给出不准确或空的类型，真实容器在上传完成后按文件头判断
    declared_mime: z
      .string()
      .trim()
      .max(100)
      .transform((v) => v.toLowerCase())
      .refine((v) => v === "" || v === "application/octet-stream" || /^video\/[a-z0-9.+-]+$/.test(v), "请选择视频文件")
      .transform((v) => v || "application/octet-stream"),
    size_bytes: z.number().int().positive(),
    checksum: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();
export const UploadComplete = z
  .object({ parts: z.array(z.object({ part_number: z.number().int().min(1).max(10000), etag: z.string().min(1).max(200) }).strict()).min(1).max(10000) })
  .strict();

export const MediaJobCreate = z.object({ recipe_key: z.literal("hls_h264_v1") }).strict();
export const ProcessingCredentialCreate = z
  .object({ name: z.string().trim().min(1).max(60), expires_in_days: z.number().int().min(1).max(30).default(7) })
  .strict();

const relPath = z.string().min(1).max(200).regex(/^[a-z0-9_][a-z0-9_\-./]*$/, "非法相对路径").refine((p) => !p.includes("..") && !p.includes("//"), "非法相对路径");
export const JobClaim = z.object({ recipes: z.array(z.literal("hls_h264_v1")).min(1).max(5) }).strict();
export const JobHeartbeat = z.object({ stage: z.enum(["downloading", "probing", "transcoding", "uploading"]), percent: z.number().int().min(0).max(100) }).strict();
export const JobFail = z
  .object({ error_code: z.enum(["SOURCE_UNREADABLE", "PROBE_FAILED", "UNSUPPORTED_SOURCE", "TRANSCODE_FAILED", "UPLOAD_FAILED", "INTERNAL"]), message: z.string().max(500).default(""), retryable: z.boolean() })
  .strict();
export const JobOutputs = z
  .object({
    recipe_version: z.literal(1),
    media: z
      .object({
        duration_ms: z.number().int().positive(),
        width: z.number().int().positive().max(8192),
        height: z.number().int().positive().max(8192),
        has_audio: z.boolean(),
        qualities: z.array(z.object({ label: z.string().max(20), width: z.number().int().positive(), height: z.number().int().positive(), bandwidth: z.number().int().positive() }).strict()).min(1).max(8),
      })
      .strict(),
    master_path: relPath,
    files: z
      .array(
        z
          .object({
            relative_path: relPath,
            resource_type: z.enum(["master_playlist", "variant_playlist", "segment", "init_segment", "subtitle", "poster", "thumbnail", "key"]),
            mime: z.enum(["application/vnd.apple.mpegurl", "video/mp2t", "video/mp4", "text/vtt", "image/jpeg", "application/octet-stream"]),
            size_bytes: z.number().int().positive().max(32 * 1024 * 1024),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(2)
      .max(5000),
  })
  .strict();
export const JobComplete = z.object({ master_path: relPath }).strict();

export const PlaybackCreate = z
  .object({
    content_id: id,
    requested_quality: z.string().max(10).default("auto"),
    client_capabilities: z
      .object({ native_hls: z.boolean(), supported_key_systems: z.array(z.string().max(60)).max(5).default([]), device_class: z.enum(["mobile_web", "desktop_web", "tablet_web", "other"]) })
      .strict(),
  })
  .strict();
export const ProgressPut = z
  .object({ playback_session_id: id, sequence: z.number().int().min(0).max(10_000_000), position_ms: z.number().int().min(0).max(24 * 3600_000) })
  .strict();
