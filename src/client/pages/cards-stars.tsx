import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../api";
import { useSession } from "../session";
import { RARITY_LABEL, RARITY_RANK, type CardRarity } from "../../shared/cards";
import { CardsTabs, SeriesSwitch, Ticket, serialText, useCatalog, useSeriesParam, type CatalogCard, type TicketCopy } from "./cards";
import "../cards.css";

/**
 * 纸星星：分解票根得到。
 *   ① 合成：指定一款 N / R 票根，用同一弹、等级不高于它的重复票根 + 纸星星换一张新编号
 *   ② 星星商店：兑换官方上架的票根（只限 N / R）
 *   ③ 流水
 * SR 以上只能抽卡获得。
 */
interface Offer {
  id: string; price: number; version: number; per_user_limit: number | null; sold: number; bought: number; series: string; series_title: string; sold_out: boolean;
  card: CatalogCard;
}
interface Ledger { delta: number; kind: string; reason: string; created_at: string }

const fmt = (s: string) => new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** 自动挑材料：同一弹、等级不高于目标；先用重复的（每款保留编号最小的一张），低等级优先；不动挂在交换所的 */
function pickMaterials(copies: TicketCopy[], seriesCardIds: Set<string>, target: CatalogCard, need: number): TicketCopy[] | null {
  const pool = copies.filter((c) => seriesCardIds.has(c.card_id) && !c.listed_trade && RARITY_RANK[c.rarity] <= RARITY_RANK[target.rarity]);
  const byCard = new Map<string, TicketCopy[]>();
  for (const c of pool) byCard.set(c.card_id, [...(byCard.get(c.card_id) ?? []), c]);
  const dupes = [...byCard.values()].flatMap((l) => l.sort((a, b) => a.serial - b.serial).slice(1));
  dupes.sort((a, b) => RARITY_RANK[a.rarity] - RARITY_RANK[b.rarity] || b.serial - a.serial);
  return dupes.length >= need ? dupes.slice(0, need) : null;
}

export function CardsStarsPage() {
  const { me } = useSession();
  const [sid, setSid] = useSeriesParam();
  const { cat, err, load } = useCatalog(sid);
  const [copies, setCopies] = useState<TicketCopy[] | null>(null);
  const [shop, setShop] = useState<{ stars: number | null; offers: Offer[] } | null>(null);
  const [ledger, setLedger] = useState<Ledger[] | null>(null);
  const [target, setTarget] = useState<CatalogCard | null>(null);
  const [buying, setBuying] = useState<Offer | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [fail, setFail] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [sh, mine, lg] = await Promise.all([
        api<{ stars: number | null; offers: Offer[] }>("GET", "/cards/star-shop"),
        me ? api<TicketCopy[]>("GET", "/me/cards") : Promise.resolve({ data: [] as TicketCopy[] }),
        me ? api<{ balance: number; ledger: Ledger[] }>("GET", "/me/stars") : Promise.resolve({ data: { balance: 0, ledger: [] as Ledger[] } }),
      ]);
      setShop(sh.data); setCopies(mine.data); setLedger(lg.data.ledger);
    } catch (e) { setFail(errorText(e)); }
  }, [me]);
  useEffect(() => { void loadAll(); }, [loadAll]);

  const ids = useMemo(() => new Set((cat?.cards ?? []).map((c) => c.id)), [cat]);
  if (err) return <div className="empty"><h2>{err}</h2></div>;
  if (!cat || !shop || !copies) return <p className="muted">正在加载…</p>;
  const stars = shop.stars ?? cat.stars ?? 0;
  const recipe = cat.craft ?? { N: { cards: 3, stars: 5 }, R: { cards: 5, stars: 15 } };
  const craftable = cat.cards.filter((c) => (c.rarity === "N" || c.rarity === "R") && c.active !== false && c.remaining > 0);
  const missing = craftable.filter((c) => !c.owned_count);
  const sorted = [...missing, ...craftable.filter((c) => c.owned_count)];
  const tRecipe = target ? recipe[target.rarity as "N" | "R"] : null;
  const mats = target && tRecipe ? pickMaterials(copies, ids, target, tRecipe.cards) : null;

  const doCraft = async () => {
    if (!target || !mats) return;
    setBusy(true); setFail(null);
    try {
      const r = await api<{ card: TicketCopy; stars: number }>("POST", "/me/cards/craft", { card_id: target.id, material_ids: mats.map((m) => m.id) });
      setMsg(`合成成功！获得「${r.data.card.title}」${serialText(r.data.card)}，剩余 ${r.data.stars} 颗纸星星`);
      setTarget(null);
      await Promise.all([load(), loadAll()]);
    } catch (e) { setFail(errorText(e)); } finally { setBusy(false); }
  };
  const doBuy = async () => {
    if (!buying) return;
    setBusy(true); setFail(null);
    try {
      const r = await api<{ card: TicketCopy; stars: number }>("POST", `/cards/star-shop/${buying.id}/buy`, { version: buying.version, price: buying.price });
      setMsg(`兑换成功！获得「${r.data.card.title}」${serialText(r.data.card)}，剩余 ${r.data.stars} 颗纸星星`);
      setBuying(null);
      await Promise.all([load(), loadAll()]);
    } catch (e) { setFail(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <div className="stack cards-page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>纸星星</h1>
        <CardsTabs />
      </div>
      {msg && <div className="alert ok" role="status" onClick={() => setMsg(null)}>{msg}</div>}
      {fail && <div className="alert error" role="alert" onClick={() => setFail(null)}>{fail}</div>}
      {!me && <div className="alert warn"><Link to="/login" state={{ from: "/cards/stars" }}>登录</Link>后查看你的纸星星。</div>}

      <section className="card stars-head">
        <div className="stars-balance"><span aria-hidden>⭐</span><b>{me ? stars : "—"}</b><small>颗纸星星</small></div>
        <p className="muted" style={{ margin: 0 }}>
          王武蹲在落叶里，一颗一颗捡回的纸星星。在集卡册分解重复票根就能得到：N {cat.dismantle_points.N} · R {cat.dismantle_points.R} · SR {cat.dismantle_points.SR} · SSR {cat.dismantle_points.SSR} · UR {cat.dismantle_points.UR} 颗。
        </p>
        <Link className="btn small" to={`/cards/album?s=${cat.series.id}`}>去集卡册分解</Link>
      </section>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>合成票根</h2>
        <p className="muted" style={{ margin: 0 }}>
          指定想要的一款，用同一弹的重复票根 + 纸星星合成一张新编号。N：{recipe.N.cards} 张 N + {recipe.N.stars} ⭐；R：{recipe.R.cards} 张 N 或 R + {recipe.R.stars} ⭐。材料自动挑重复的（每款留编号最小的一张），编号作废。<b>SR 以上只能抽卡获得。</b>
        </p>
        <SeriesSwitch list={cat.series_list} current={cat.series.id} onPick={(id) => { setTarget(null); setSid(id); }} />
        {sorted.length === 0 ? <p className="muted">这一弹的 N、R 票根都已发完，暂时不能合成。</p> : (
          <div className="album-grid compact">
            {sorted.map((c) => (
              <button key={c.id} className={`album-slot album-btn${target?.id === c.id ? " picked" : ""}${c.owned_count ? " has" : ""}`} onClick={() => setTarget(c)} aria-pressed={target?.id === c.id}>
                <Ticket t={{ ...c, art_url: c.owned_count ? c.art_url : null }} locked={!c.owned_count} size="sm" />
                <div className="album-cap">
                  <span className={`rarity-pill r-${c.rarity.toLowerCase()}`}>{c.rarity}</span>
                  <span className="ellipsis">{c.title}</span>
                  <small className="muted">{c.owned_count ? `已有 ×${c.owned_count}` : "未拥有"}</small>
                </div>
              </button>
            ))}
          </div>
        )}
        {target && tRecipe && (
          <div className="inspector-confirm">
            <p>合成 <span className={`rarity-pill r-${target.rarity.toLowerCase()}`}>{target.rarity}</span> 「{target.title}」：消耗 {tRecipe.cards} 张票根 + {tRecipe.stars} 颗纸星星。</p>
            {!me ? <p className="muted">登录后才能合成。</p>
              : !mats ? <p className="muted">重复票根不够：需要 {tRecipe.cards} 张同一弹、等级不高于 {target.rarity} 的重复票根。</p>
              : <p className="muted">材料：{mats.map((m) => `${m.rarity}「${m.title}」${serialText(m)}`).join("、")}</p>}
            {me && stars < tRecipe.stars && <p className="muted">纸星星不够（还差 {tRecipe.stars - stars} 颗）。</p>}
            <div className="row" style={{ justifyContent: "center" }}>
              <button className="btn small" onClick={() => setTarget(null)} disabled={busy}>取消</button>
              <button className="btn small primary" onClick={() => void doCraft()} disabled={busy || !me || !mats || stars < tRecipe.stars}>{busy ? "处理中…" : "确认合成"}</button>
            </div>
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>星星商店</h2>
        <p className="muted" style={{ margin: 0 }}>官方上架的票根，用纸星星兑换一张新编号。</p>
        {shop.offers.length === 0 ? <p className="muted">商店暂时没有上架的票根，敬请期待。</p> : (
          <div className="album-grid compact">
            {shop.offers.map((o) => {
              const limitHit = o.per_user_limit != null && o.bought >= o.per_user_limit;
              return (
                <div key={o.id} className={`album-slot${o.card.owned_count ? " has" : ""}`}>
                  <Ticket t={{ ...o.card, art_url: o.card.art_url }} locked={!o.card.art_url} size="sm" />
                  <div className="album-cap">
                    <span className={`rarity-pill r-${o.card.rarity.toLowerCase()}`}>{o.card.rarity}</span>
                    <span className="ellipsis">{o.card.title}</span>
                    <small className="muted">{o.series_title}{o.per_user_limit != null ? ` · 限换 ${o.per_user_limit}` : ""}</small>
                  </div>
                  <button className="btn small primary" disabled={!me || o.sold_out || limitHit || stars < o.price} onClick={() => setBuying(o)}>
                    {o.sold_out ? "已发完" : limitHit ? "已换满" : `⭐ ${o.price} 兑换`}
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {buying && (
          <div className="inspector-confirm">
            <p>用 <b>{buying.price} 颗纸星星</b> 兑换 {buying.card.rarity}「{buying.card.title}」一张？兑换后不能退回。</p>
            <div className="row" style={{ justifyContent: "center" }}>
              <button className="btn small" onClick={() => setBuying(null)} disabled={busy}>取消</button>
              <button className="btn small primary" onClick={() => void doBuy()} disabled={busy}>{busy ? "处理中…" : "确认兑换"}</button>
            </div>
          </div>
        )}
      </section>

      {me && (
        <details className="card">
          <summary><b>纸星星记录</b> <small className="muted">最近 50 笔</small></summary>
          {!ledger?.length ? <p className="muted">还没有记录。分解重复票根就能得到纸星星。</p> : (
            <ul className="transfer-list">
              {ledger.map((l, i) => (
                <li key={i}><span>{l.reason}</span><b style={{ color: l.delta > 0 ? "var(--ok, #2a7)" : undefined }}>{l.delta > 0 ? "+" : ""}{l.delta} ⭐</b><small className="muted">{fmt(l.created_at)}</small></li>
              ))}
            </ul>
          )}
        </details>
      )}
      <p className="muted" style={{ fontSize: 12 }}>等级说明：{(["N", "R"] as CardRarity[]).map((r) => `${r} ${RARITY_LABEL[r]}`).join("、")} 可合成或兑换；SR 珍藏、SSR 典藏、UR 传说只能抽卡获得。</p>
    </div>
  );
}
