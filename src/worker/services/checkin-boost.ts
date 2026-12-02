/** 签到加倍活动：按北京时间业务日期（YYYY-MM-DD，起止都含）匹配；同一天多个活动取最高倍数 */
export interface CheckinBoost {
  id: string;
  title: string;
  start_date: string;
  end_date: string;
  multiplier: number;
  status: string;
  created_at: number;
}

export async function boostOn(db: D1Database, date: string): Promise<CheckinBoost | null> {
  return db
    .prepare(`SELECT * FROM checkin_boosts WHERE status = 'active' AND start_date <= ?1 AND end_date >= ?1 ORDER BY multiplier DESC, start_date LIMIT 1`)
    .bind(date)
    .first<CheckinBoost>();
}

/** 即将开始的活动（用于提前预告），只看 within 天内开始的 */
export async function upcomingBoost(db: D1Database, today: string, until: string): Promise<CheckinBoost | null> {
  return db
    .prepare(`SELECT * FROM checkin_boosts WHERE status = 'active' AND start_date > ?1 AND start_date <= ?2 ORDER BY start_date, multiplier DESC LIMIT 1`)
    .bind(today, until)
    .first<CheckinBoost>();
}

/** 11-22 → 11/22 */
export const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

export const boostView = (b: CheckinBoost | null) =>
  b ? { id: b.id, title: b.title, start_date: b.start_date, end_date: b.end_date, multiplier: b.multiplier, label: `${b.title}（${shortDate(b.start_date)}–${shortDate(b.end_date)} 签到积分 ×${b.multiplier}）` } : null;
