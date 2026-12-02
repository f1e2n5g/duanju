/** 全站预设表情：所有会员免费可用（图放在 R2 的 chat-stickers/default/ 下） */
export const DEFAULT_STICKER_PACKS: { pack: string; title: string; keys: string[] }[] = [
  { pack: "df_duo1", title: "篮球日常", keys: Array.from({ length: 12 }, (_, i) => `chat-stickers/default/duo1/${String(i + 1).padStart(2, "0")}.png`) },
  { pack: "df_duo2", title: "换装系列", keys: Array.from({ length: 10 }, (_, i) => `chat-stickers/default/duo2/${String(i + 1).padStart(2, "0")}.png`) },
];
