import { RARITIES, RARITY_ODDS, RARITY_RANK, type CardRarity } from "../../shared/cards";

export interface DrawPoolCard {
  id: string;
  rarity: CardRarity;
  remaining: number;
}

/** 0 ≤ x < 1 的随机数（密码学随机源） */
export function secureRandom(): number {
  const b = new Uint32Array(2);
  crypto.getRandomValues(b);
  return ((b[0] ?? 0) * 2 ** 21 + ((b[1] ?? 0) >>> 11)) / 2 ** 53;
}

/**
 * 抽一包：
 *   - 每张卡位先按稀有度概率抽等级，再在该等级内按剩余发行量加权选款（剩得多的款更容易出）
 *   - 最后一张至少 minLastRank（默认 R）；保底包最后一张至少 SSR
 *   - 某等级已售罄：概率按比例让给仍有库存、且满足最低等级的等级；都没有时降级到任意有库存的等级
 *   - 同一包内按剩余量递减，不会超发
 * 返回卡 id 列表；卡池不足一包时返回 null
 */
export function drawPack(pool: DrawPoolCard[], size: number, opts: { pity: boolean; rand?: () => number; odds?: Record<CardRarity, number> }): string[] | null {
  const rand = opts.rand ?? secureRandom;
  const ODDS = opts.odds ?? RARITY_ODDS;
  const left = new Map(pool.map((c) => [c.id, Math.max(0, c.remaining)]));
  const total = [...left.values()].reduce((a, b) => a + b, 0);
  if (total < size) return null;
  const out: string[] = [];
  for (let slot = 0; slot < size; slot++) {
    const last = slot === size - 1;
    const minRank = last ? (opts.pity ? RARITY_RANK.SSR : RARITY_RANK.R) : 0;
    const avail = (r: CardRarity) => pool.some((c) => c.rarity === r && (left.get(c.id) ?? 0) > 0);
    let tiers = RARITIES.filter((r) => RARITY_RANK[r] >= minRank && avail(r));
    if (!tiers.length) tiers = RARITIES.filter(avail);
    const weightSum = tiers.reduce((a, r) => a + ODDS[r], 0);
    let x = rand() * weightSum;
    let tier = tiers[tiers.length - 1]!;
    for (const r of tiers) {
      x -= ODDS[r];
      if (x < 0) { tier = r; break; }
    }
    const cands = pool.filter((c) => c.rarity === tier && (left.get(c.id) ?? 0) > 0);
    const sum = cands.reduce((a, c) => a + left.get(c.id)!, 0);
    let y = rand() * sum;
    let pick = cands[cands.length - 1]!;
    for (const c of cands) {
      y -= left.get(c.id)!;
      if (y < 0) { pick = c; break; }
    }
    left.set(pick.id, left.get(pick.id)! - 1);
    out.push(pick.id);
  }
  // 好卡放后面，开包时越翻越亮
  const rank = new Map(pool.map((c) => [c.id, RARITY_RANK[c.rarity]]));
  return out.sort((a, b) => rank.get(a)! - rank.get(b)!);
}
