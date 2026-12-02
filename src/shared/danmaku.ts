// 弹幕：前后端共用规则
export const DANMAKU_MAX_LEN = 40;
/** 每个视频返回的弹幕池大小（取最新的这些条） */
export const DANMAKU_POOL = 3000;
export const DANMAKU_WHITE = 0xffffff;
/** 预设颜色（与哔哩哔哩常用色接近）；第一个白色免费，其余要先解锁「纯色」 */
export const DANMAKU_COLORS = [0xffffff, 0xfe0302, 0xff7204, 0xffaa02, 0xffd302, 0x00cd00, 0x89d5ff, 0x4266be, 0xcc0273, 0x9b9b9b];
export const DANMAKU_MODE_LABEL = ["滚动", "顶部", "底部"] as const;
/** 紧凑格式：[id, 时间点毫秒, 位置, 颜色, 文字, 是否本人, 特效(0 无 / 1 七彩动态)] */
export type DanmakuItem = [string, number, 0 | 1 | 2, number, string, 0 | 1, (0 | 1)?];

/**
 * 颜色付费解锁（永久，扣积分）：
 *   第一阶段 纯色：10 种预设色 + 调色盘自选任意颜色
 *   第二阶段 七彩动态：文字彩虹流光，需先解锁纯色
 * 定价参考：活跃会员每天约赚 9 积分、一包卡 50 积分 → 纯色约 11 天、七彩约一个月
 */
export type DanmakuUnlock = "danmaku_color" | "danmaku_rainbow";
export const DANMAKU_UNLOCKS: Record<DanmakuUnlock, { cost: number; label: string; requires?: DanmakuUnlock }> = {
  danmaku_color: { cost: 100, label: "纯色弹幕" },
  danmaku_rainbow: { cost: 300, label: "七彩动态弹幕", requires: "danmaku_color" },
};
