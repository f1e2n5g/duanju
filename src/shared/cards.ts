// 票根盲盒：前后端共用的稀有度规则
export type CardRarity = "N" | "R" | "SR" | "SSR" | "UR";
export const RARITIES: CardRarity[] = ["N", "R", "SR", "SSR", "UR"];
export const RARITY_RANK: Record<CardRarity, number> = { N: 0, R: 1, SR: 2, SSR: 3, UR: 4 };

/** 每张卡位的基础概率（总和 1）。售罄的等级按比例让给其他仍有库存的等级 */
export const RARITY_ODDS: Record<CardRarity, number> = { N: 0.7, R: 0.22, SR: 0.065, SSR: 0.013, UR: 0.002 };

/** 分解得到的纸星星（0079 起不再返还积分；后台每弹可改） */
export const DISMANTLE_POINTS: Record<CardRarity, number> = { N: 1, R: 3, SR: 10, SSR: 30, UR: 100 };

/** 纸星星：分解票根得到，可在星星商店换票根、合成票根 */
export const STAR_NAME = "纸星星";
/** 合成与星星商店只出这两级；SR 以上只能抽卡 */
export const CRAFTABLE: CardRarity[] = ["N", "R"];
/** 合成配方：用同一弹、不高于目标等级的票根若干张 + 纸星星，指定合成一款 */
export type CraftRecipe = { cards: number; stars: number };
export const CRAFT_DEFAULT: Record<"N" | "R", CraftRecipe> = { N: { cards: 3, stars: 5 }, R: { cards: 5, stars: 15 } };

export const RARITY_LABEL: Record<CardRarity, string> = { N: "普通", R: "稀有", SR: "珍藏", SSR: "典藏", UR: "传说" };

/** 转卡次数：每人每天送出上限、收到上限（各自计算） */
export const TRANSFER_DAILY_MAX = 3;
/** 只能送重复卡：同款至少持有几张（挂在交换所的不算） */
export const TRANSFER_MIN_COPIES = 2;

/** 交换所：每人同时挂出几张、每天成交几次（挂单方与换卡方都算一次）、一张挂单最多指定几款想要的卡 */
export const TRADE_MAX_OPEN = 5;
export const TRADE_DAILY_MAX = 3;
export const TRADE_MAX_WANTED = 5;
/** 交换不要求重复卡：只有一张也能挂单或拿来换（转赠仍须重复卡，防小号洗卡） */
export const TRADE_MIN_COPIES = 1;
