/**
 * 会员头像（前后端共用）。
 * public_identities.avatar_asset_id：
 *   NULL          → 昵称首字（默认）
 *   'tpl:<key>'   → 官方表情模板，图在 /art/avatars/<key>.webp（随站点发布，256×256 透明背景）
 *   'av_…'        → 会员上传，由 /api/v1/avatars/<id> 提供
 */
export interface AvatarTemplate {
  key: string;
  /** 简体中文名，如「开心」 */
  name: string;
  /** 角色，用于分组 */
  character: string;
  mood: string;
}

/** 模板清单：新增模板时把图放进 public/art/avatars/ 并在这里登记
 *  首批 16 张取自积分商城表情包（zp01–zp16）的 main-640 贴图，裁成大头、去掉文字，
 *  切图脚本与原图对照在 art-work/avatars/（tools/cfg.json） */
const MOODS: Array<[mood: string, name: string]> = [
  ["happy", "开心"],
  ["laugh", "大笑"],
  ["angry", "生气"],
  ["sad", "难过"],
  ["surprised", "惊讶"],
  ["shy", "害羞"],
  ["confused", "疑惑"],
  ["smug", "得意"],
];
const CHARACTERS: Array<[prefix: string, character: string]> = [
  ["wu", "王武"],
  ["kai", "赵凯"],
];
export const AVATAR_TEMPLATES: AvatarTemplate[] = CHARACTERS.flatMap(([prefix, character]) =>
  MOODS.map(([mood, name]) => ({ key: `${prefix}-${mood}`, name, character, mood })),
);

/** 模板图版本号：替换同名图片时 +1，避免浏览器缓存旧图 */
export const AVATAR_TEMPLATE_VERSION = 1;

const TEMPLATE_KEYS = new Set(AVATAR_TEMPLATES.map((t) => t.key));
export const UPLOAD_AVATAR_ID = /^av_[a-z0-9]{10,60}$/;

export const isTemplateKey = (key: string) => TEMPLATE_KEYS.has(key);
export const templateUrl = (key: string) => `/art/avatars/${key}.webp?v=${AVATAR_TEMPLATE_VERSION}`;

export function avatarUrl(assetId: string | null | undefined): string | null {
  if (!assetId) return null;
  if (assetId.startsWith("tpl:")) {
    const key = assetId.slice(4);
    return TEMPLATE_KEYS.has(key) ? templateUrl(key) : null;
  }
  return UPLOAD_AVATAR_ID.test(assetId) ? `/api/v1/avatars/${assetId}` : null;
}

/** 上传规格（前端裁剪输出 256×256；服务端接受 64–512 的正方形） */
export const AVATAR_OUTPUT_EDGE = 256;
export const AVATAR_MIN_EDGE = 64;
export const AVATAR_MAX_EDGE = 512;
export const AVATAR_MAX_BYTES = 300 * 1024;
/** 选原图时的限制（裁剪前） */
export const AVATAR_SOURCE_MAX_BYTES = 15 * 1024 * 1024;
export const AVATAR_SOURCE_MIN_EDGE = 96;
export const AVATAR_DAILY_UPLOADS = 10;
