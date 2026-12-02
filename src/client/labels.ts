/** 官方花絮类内容的细分类型 */
export const EXTRA_LABEL: Record<string, string> = { bloopers: "花絮", trailer: "预告", behind: "幕后" };
export const EXTRA_TYPES = ["trailer", "bloopers", "behind"] as const;
export const extraLabel = (t: string | null | undefined) => EXTRA_LABEL[t ?? ""] ?? "花絮";
