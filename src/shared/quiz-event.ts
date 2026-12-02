/** 答题一番赏活动设定（前后端共用；题库在 D1 quiz_questions） */
export interface QuizEventConfig {
  id: string;
  title: string;
  /** 页面上的小标题与规则用词 */
  heading: string;
  startsAt: string;
  endsAt: string;
  /** 活动结束后公开正确答案与解析 */
  revealAt: string;
  questionCount: number;
  /** 题库题数（规则说明用） */
  bankSize: number;
  attemptsPerDay: number;
  graceSec: number;
  passPoints: number;
  passTickets: number;
  ticketExpiresAt: string;
  box: { A: number; B: number; C: number; D?: number };
  /** 签箱抽完：true＝自动开下一箱；false＝之后过关一律发保底奖（fallbackTier） */
  refill?: boolean;
  fallbackTier?: IchibanTier;
  /** 各赏的奖品（不填则用第一届的 TIER_PRIZE / 发奖方式） */
  prizes?: Partial<Record<IchibanTier, PrizeDef>>;
  /** 答对几题就过关拿一番赏（不填＝全对） */
  passCorrect?: number;
  /** 满分彩票（不填＝没有彩票） */
  lottery?: LotteryConfig;
  /** 参加资格：活动开始前注册、且邮箱已验证 */
  requireVerifiedBefore?: boolean;
  packSeries: string;
  cPoints: number;
  edition: number;
  badgeId: string;
  badgeName: string;
  /** 看图题：选项是 4 张图 */
  picture: boolean;
  /** 站主预览：只有站主看得到、玩得到（不受开始时间限制）；其他人看到的仍是上一届 */
  ownerOnly: boolean;
  /** 预览期间除站主外也能玩的测试账号（user id）；开始时间一到，测试期间的统计与发奖纪录归零（已发的奖不回收） */
  previewUserIds?: string[];
}

/** 测试期间的纪录在正式开始时改挂到这个届次 id 下（不再计入正式统计） */
export const testEventId = (id: string) => `${id}~test`;

/** 第一届（已结束；站主预览新一届期间，其他人看到的是这一届，未撕的签纸与 A 赏券照常可用） */
export const QUIZ_EVENT_1: QuizEventConfig = {
  id: "quiz-ichiban-2611",
  title: "WKKW 正片知识大挑战 × 一番赏",
  heading: "正片知识大挑战",
  startsAt: "2026-11-27T12:00:00+08:00",
  endsAt: "2026-11-29T21:00:00+08:00",
  revealAt: "2026-11-29T21:00:00+08:00",
  questionCount: 20,
  bankSize: 60,
  attemptsPerDay: 3,
  graceSec: 2,
  passPoints: 50,
  passTickets: 5,
  ticketExpiresAt: "2026-12-06T21:00:00+08:00",
  box: { A: 6, B: 34, C: 160 },
  packSeries: "s2",
  cPoints: 10,
  edition: 1,
  badgeId: "bdg_quiz_perfect_1",
  badgeName: "答题赏·第一届全对",
  picture: false,
  ownerOnly: false,
};

/**
 * 第二届：看图选答案（站主 2026-11-30：12/4 中午 12 点开始；先上架，只开放给站长体验）。
 * 公开给所有人：把 ownerOnly 改成 false 再部署。
 */
export const QUIZ_EVENT: QuizEventConfig = {
  id: "quiz-pic-2612",
  title: "WKKW 看图选答案 × 一番赏",
  heading: "看图选答案",
  startsAt: "2026-12-04T12:00:00+08:00",
  // 站主 2026-11-30：25 题，答对 20 题得一番赏、25 题全对得彩票（各限一次）；周日 20:30 截止、21:00 公开开奖
  endsAt: "2026-12-06T20:30:00+08:00",
  revealAt: "2026-12-06T21:00:00+08:00",
  questionCount: 25,
  bankSize: 100,
  attemptsPerDay: 3,
  graceSec: 2,
  passPoints: 0,
  passTickets: 1,
  passCorrect: 20,
  ticketExpiresAt: "2026-12-13T21:00:00+08:00",
  box: { A: 6, B: 24, C: 60, D: 110 },
  refill: false,
  fallbackTier: "D",
  prizes: {
    A: { kind: "pack", name: "第三弹票根卡包", desc: "第三弹票根卡包 1 包", series: "s3" },
    B: { kind: "pack_choice", name: "票根卡包任选券", desc: "第一弹或第二弹票根卡包任选 1 包", series: ["s1", "s2"] },
    C: { kind: "sticker_voucher", name: "表情包任选券", desc: "积分商城任选一组表情包，免积分兑换" },
    D: { kind: "points", name: "25 积分", desc: "直接加到积分余额", points: 25 },
  },
  lottery: { drawAt: "2026-12-06T21:00:00+08:00", base: 300, perTicket: 5, cap: 2000, top: [0.3, 0.15, 0.1], restShare: 0.45, topRatio: 0.25 },
  requireVerifiedBefore: true,
  packSeries: "s3",
  cPoints: 10,
  edition: 2,
  badgeId: "bdg_quiz_perfect_2",
  badgeName: "答题赏·第二届全对",
  picture: true,
  ownerOnly: true,
  // 站主 2026-12-01：开放测试给 u3468、jigeng（季更）、1617221656（白天睡不醒晚上睡不着）
  previewUserIds: ["usr_ftd8hxhf9xhb94pcnu6mecsi5k", "usr_h8jauxe4waizp5k7wzfaugiv4n", "usr_hmgip3wqgvjnqm4jsb6tpdgj28"],
};

export type IchibanTier = "A" | "B" | "C" | "D";
/** 发奖方式：points＝直接加积分；pack＝指定一弹卡包；pack_choice＝从几弹里任选一包；sticker_voucher＝积分商城任选一套贴图 */
export type PrizeDef =
  | { kind: "points"; name: string; desc: string; points: number }
  | { kind: "pack"; name: string; desc: string; series: string }
  | { kind: "pack_choice"; name: string; desc: string; series: string[] }
  | { kind: "sticker_voucher"; name: string; desc: string };
export interface LotteryConfig {
  /** 开奖时间（答题截止＝endsAt） */
  drawAt: string;
  /** 奖池 = min(cap, base + perTicket × 彩票张数) */
  base: number;
  perTicket: number;
  cap: number;
  /** 第 1、2、3 名各占奖池比例；其余比例由第 4 名起到前 topRatio 的人平分 */
  top: [number, number, number];
  restShare: number;
  topRatio: number;
}
/** 奖池与每个名次的积分（前后端共用，公告与开奖用同一套算法） */
export function lotteryPayouts(cfg: LotteryConfig, tickets: number) {
  const pot = Math.min(cfg.cap, cfg.base + cfg.perTicket * tickets);
  const winners = Math.min(tickets, Math.max(3, Math.ceil(tickets * cfg.topRatio)));
  const rest = Math.max(0, winners - 3);
  const restEach = rest > 0 ? Math.floor((pot * cfg.restShare) / rest) : 0;
  const ranks = Array.from({ length: winners }, (_, i) => (i < 3 ? Math.round(pot * cfg.top[i]!) : restEach));
  return { pot, winners, restEach, ranks };
}
export const TIER_PRIZE: Record<IchibanTier, { name: string; desc: string }> = {
  A: { name: "贴图兑换券", desc: "积分商城任选一套贴图，免积分兑换" },
  B: { name: "票根卡包", desc: "票根卡包 1 包（开出 5 张）" },
  C: { name: "10 积分", desc: "直接加到积分余额" },
  D: { name: "积分", desc: "直接加到积分余额" },
};
/** 某一届各赏的奖品（第一届沿用旧设定：A 贴图券、B 指定卡包、C 积分） */
export function prizeDefs(ev: QuizEventConfig): Partial<Record<IchibanTier, PrizeDef>> {
  if (ev.prizes) return ev.prizes;
  return {
    A: { kind: "sticker_voucher", ...TIER_PRIZE.A },
    B: { kind: "pack", ...TIER_PRIZE.B, series: ev.packSeries },
    C: { kind: "points", ...TIER_PRIZE.C, points: ev.cPoints },
  };
}
export const tiersOf = (ev: QuizEventConfig): IchibanTier[] => (["A", "B", "C", "D"] as IchibanTier[]).filter((t) => (ev.box[t] ?? 0) > 0);
