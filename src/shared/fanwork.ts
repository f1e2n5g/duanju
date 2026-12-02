/** 二创投稿规范共用常量：前台表单、后台审核与服务端校验共用同一份定义 */

/** 警告标签（规范第 14 条）。剧透另用「剧透到第几集」字段表示 */
export const FAN_WARNING_TAGS = [
  { key: "ooc", label: "OOC" },
  { key: "au", label: "AU / 平行宇宙" },
  { key: "intimate", label: "亲密情节" },
  { key: "angst", label: "虐心" },
  { key: "character_death", label: "角色死亡" },
] as const;
export type FanWarningTag = (typeof FAN_WARNING_TAGS)[number]["key"];
export const FAN_WARNING_KEYS = FAN_WARNING_TAGS.map((t) => t.key) as [FanWarningTag, ...FanWarningTag[]];
export const FAN_WARNING_LABEL: Record<string, string> = Object.fromEntries(FAN_WARNING_TAGS.map((t) => [t.key, t.label]));

/** 影片短边下限（规范第 20 条：720p 以上，横竖屏都按短边算） */
export const FAN_MIN_SHORT_SIDE = 720;

/** 违规类别（规范第 1–18 条）；redline = 直接永久禁止投稿（第 23 条） */
export const FAN_VIOLATION_CATEGORIES = [
  { key: "sexual", label: "露出生殖器 / 女性乳头（含遮挡不完整）", redline: true },
  { key: "minor", label: "未成年 / 幼化角色放进恋爱或亲密情节", redline: true },
  { key: "real_person", label: "真人：真人 CP、造谣、P 图、AI 换脸或仿声", redline: true },
  { key: "violence", label: "血腥虐杀特写 / 美化或教唆自残", redline: false },
  { key: "illegal", label: "政治、宗教、民族、毒品、赌博或站外引流", redline: false },
  { key: "footage", label: "正片素材超限、搬运整集或换配乐重上", redline: false },
  { key: "early_access", label: "使用抢先上架期内的正片", redline: false },
  { key: "leak", label: "泄露未公开内容（花絮、剧照、剧本）", redline: false },
  { key: "character_abuse", label: "恶意丑化角色或借角色攻击他人", redline: false },
  { key: "mislabel", label: "标签、集数出处或 AI 声明不实，封面标题剧透", redline: false },
  { key: "plagiarism", label: "抄袭、盗用或未授权转载", redline: false },
  { key: "commercial", label: "商用：卖周边、收费解锁、接商单", redline: false },
  { key: "other", label: "其他违反投稿规范", redline: false },
] as const;
export type FanViolationCategory = (typeof FAN_VIOLATION_CATEGORIES)[number]["key"];
export const FAN_VIOLATION_KEYS = FAN_VIOLATION_CATEGORIES.map((c) => c.key) as [FanViolationCategory, ...FanViolationCategory[]];
export const FAN_VIOLATION_LABEL: Record<string, string> = Object.fromEntries(FAN_VIOLATION_CATEGORIES.map((c) => [c.key, c.label]));
export const FAN_REDLINE = new Set<string>(FAN_VIOLATION_CATEGORIES.filter((c) => c.redline).map((c) => c.key));

/** 处罚（第 23 条）：第一次警告；第二次起每次禁止投稿 3 天；红线永久禁止投稿 */
export const FAN_SUSPEND_DAYS = 3;
/** 申诉回复期限（第 24 条） */
export const FAN_APPEAL_REPLY_DAYS = 7;
export const FAN_PENALTY_LABEL: Record<string, string> = { warning: "下架并警告", suspend: `禁止投稿 ${FAN_SUSPEND_DAYS} 天`, permanent: "永久禁止投稿" };

/** 「第 3、5–7 集」这类集数显示 */
export function episodeRangeText(nos: number[]): string {
  const s = [...new Set(nos)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j]! + 1) j++;
    parts.push(i === j ? `${s[i]}` : `${s[i]}–${s[j]}`);
    i = j + 1;
  }
  return parts.length ? `第 ${parts.join("、")} 集` : "";
}
