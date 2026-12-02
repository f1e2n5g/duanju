import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate } from "react-router";
import { api, errorText } from "../api";
import { useSession } from "../session";
import { EmailVerifyDialog, isEmailVerificationError, needsEmailVerification, type GatedAction } from "../components/EmailVerifyDialog";
import { RARITIES, RARITY_LABEL, RARITY_RANK, type CardRarity } from "../../shared/cards";
import { CardsTabs, SeriesSwitch, Ticket, fmtDate, reducedMotion, serialText, useBurst, useSeriesParam, vibrate, type TicketCopy } from "./cards";
import "../cards.css";

// ── 类型 ───────────────────────────────────────────────────────
interface TCard {
  id: string; code: string; rarity: CardRarity; title: string; episode: string; supply: number; remaining: number;
  teaser_url: string; art_url: string | null; quote: string | null; story: string | null; owned_count: number; free_count: number;
  series?: string; series_title?: string;
}
interface Person { login_name: string; name: string; profile_id: string | null; mine?: boolean }
interface Trade {
  id: string; status: "open" | "completed" | "cancelled"; rarity: CardRarity; note: string; created_at: string; closed_at: string | null; serial: number;
  offer: TCard; wanted_any: boolean; wanted: TCard[]; owner: Person; mine: boolean; taker: Person | null; taker_card: TCard | null; taker_serial: number | null; can_give: string[];
}
interface Market { logged_in: boolean; series?: { id: string; title: string; status: string }; series_list?: { id: string; title: string; subtitle: string; status: string }[]; rules: { daily_max: number; max_open: number; max_wanted: number; min_copies: number }; today: number; cards: TCard[]; trades: Trade[]; mine: Trade[] }

const r = (x: CardRarity) => x.toLowerCase();
/** 跨弹交换：不是当前这一弹的卡款，名字前面标上第几弹 */
const nameOf = (c: TCard, cur?: string) => (c.series && cur && c.series !== cur && c.series_title ? `${c.series_title}·${c.title}` : c.title);

/** 交换所里的小卡面：拥有过的显示原图，没拥有的只给模糊剪影 */
function Thumb({ card, size = "md", badge }: { card: TCard; size?: "sm" | "md"; badge?: string }) {
  const owned = card.owned_count > 0 && !!card.art_url;
  return (
    <span className={`tt tt-${size} tt-x${r(card.rarity)}${owned ? "" : " tt-unknown"}`}>
      <img src={owned ? card.art_url! : card.teaser_url} alt="" draggable={false} loading="lazy" />
      {!owned && <i className="tt-q">?</i>}
      <i className="tt-shine" />
      <span className="tt-tag">{card.rarity}</span>
      {badge && <span className="tt-badge">{badge}</span>}
    </span>
  );
}

export function CardsTradePage() {
  const { me, site } = useSession();
  const loc = useLocation();
  const nav = useNavigate();
  const q = new URLSearchParams(loc.search);
  const [sid, setSid] = useSeriesParam();
  const [m, setM] = useState<Market | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [tab, setTab] = useState<"hall" | "mine">(q.get("tab") === "mine" ? "mine" : "hall");
  const [getF, setGetF] = useState("");
  const [giveF, setGiveF] = useState("");
  const [rare, setRare] = useState<CardRarity | "all">("all");
  const [focus, setFocus] = useState<string | null>(null); // 展开的卡款
  const [pick, setPick] = useState<Trade | null>(null);
  const [give, setGive] = useState<string | null>(null);
  const [listing, setListing] = useState<string | null | false>(q.get("list") ?? false);
  const [help, setHelp] = useState(false);
  const [kw, setKw] = useState("");
  const [gate, setGate] = useState<GatedAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [swap, setSwap] = useState<{ gave: TCard; got: TicketCopy } | null>(null);
  const needVerify = needsEmailVerification(site, me, "card");

  const load = useCallback(async () => {
    try { setM((await api<Market>("GET", sid ? `/cards/trades?series=${sid}` : "/cards/trades")).data); setErr(null); } catch (e) { setErr(errorText(e)); }
  }, [sid]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (q.get("list") || q.get("tab")) nav(sid ? `/cards/trade?s=${sid}` : "/cards/trade", { replace: true }); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const kwN = kw.trim().toLowerCase();
  const byId = useMemo(() => new Map((m?.cards ?? []).map((c) => [c.id, c])), [m]);
  const groups = useMemo(() => {
    if (!m) return [];
    const list = m.trades.filter((t) => !t.mine
      && (rare === "all" || t.rarity === rare)
      && (!getF || t.offer.id === getF)
      && (!kwN || [t.offer.title, t.owner.name, t.owner.login_name, t.note, ...t.wanted.map((w) => w.title)].some((x) => (x ?? "").toLowerCase().includes(kwN)))
      && (!giveF || (t.wanted_any ? giveF !== t.offer.id && byId.get(giveF)?.rarity === t.rarity : t.wanted.some((w) => w.id === giveF))));
    const g = new Map<string, Trade[]>();
    for (const t of list) g.set(t.offer.id, [...(g.get(t.offer.id) ?? []), t]);
    // 我没有的、能换的排前面；再按稀有度高到低、挂单数多到少
    return [...g.entries()].map(([id, ts]) => ({ card: byId.get(id) ?? ts[0]!.offer, trades: ts, canAny: ts.some((t) => t.can_give.length > 0) }))
      .sort((a, b) => Number(b.canAny) - Number(a.canAny) || Number(a.card.owned_count > 0) - Number(b.card.owned_count > 0)
        || RARITY_RANK[b.card.rarity] - RARITY_RANK[a.card.rarity] || b.trades.length - a.trades.length);
  }, [m, rare, getF, giveF, byId, kwN]);

  if (err) return <div className="empty"><h2>{err}</h2><Link className="btn" to="/cards">回卡包</Link></div>;
  if (!m) return <p className="muted">正在加载…</p>;
  const myOpen = m.mine.filter((t) => t.status === "open");
  const dupCards = m.cards.filter((c) => c.free_count >= m.rules.min_copies);
  const focusGroup = groups.find((g) => g.card.id === focus);
  const giveCard = give ? byId.get(give) ?? null : null;

  const choose = (t: Trade) => {
    if (!me) return nav("/login", { state: { from: "/cards/trade" } });
    setPick(t);
    setGive(t.can_give.length === 1 ? t.can_give[0]! : (giveF && t.can_give.includes(giveF) ? giveF : null));
    setFocus(null);
    window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" });
  };
  const confirm = async () => {
    if (!pick || !give) return;
    if (needVerify) return setGate("card");
    setBusy(true); setMsg(null);
    try {
      // 拿一张这款的“可动用”副本来换（挂单中的不行）
      const mine = (await api<TicketCopy[]>("GET", "/me/cards")).data.filter((c) => c.card_id === give && !c.listed_trade).sort((a, b) => b.serial - a.serial);
      if (mine.length < m.rules.min_copies) { setMsg({ kind: "error", text: "这一款你已经没有可动用的票根了（挂单中的不算）" }); void load(); return; }
      const res = await api<{ got: TicketCopy }>("POST", `/cards/trades/${pick.id}/accept`, { copy_id: mine[0]!.id });
      setSwap({ gave: byId.get(give)!, got: res.data.got });
      setPick(null); setGive(null);
      void load();
    } catch (e) {
      if (isEmailVerificationError(e)) setGate("card");
      else { setMsg({ kind: "error", text: errorText(e) }); void load(); }
    } finally { setBusy(false); }
  };
  const cancel = async (t: Trade) => {
    try { await api("DELETE", `/me/cards/trades/${t.id}`); setMsg({ kind: "ok", text: `已撤下「${t.offer.title}」，票根回到你的集卡册` }); void load(); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const openList = () => {
    if (!me) return nav("/login", { state: { from: "/cards/trade" } });
    if (needVerify) return setGate("card");
    setListing(null);
  };

  return (
    <div className="stack cards-page trade-page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>交换所</h1>
        <CardsTabs />
      </div>
      {m.series && <SeriesSwitch list={m.series_list} current={m.series.id} onPick={(id) => { setFocus(null); setPick(null); setGetF(""); setGiveF(""); setSid(id); }} />}

      <header className="trade-banner">
        <span className="trade-banner-icon" aria-hidden="true"><i /><i /></span>
        <b>交换</b>
        <button className="trade-help" onClick={() => setHelp((h) => !h)} aria-expanded={help} aria-label="交换规则">?</button>
        {me && <small className="trade-today">今天已交换 {m.today}/{m.rules.daily_max}</small>}
      </header>
      {help && (
        <ul className="card muted cards-rules trade-rules">
          <li>把一张票根挂出来（<b>不必是重复的</b>，只有一张也可以），写明想换哪几款（最多 {m.rules.max_wanted} 款）或「同等级任意」。别人拿其中一款来换，当场两张对调。</li>
          <li>只能<b>同等级</b>交换（N 换 N、SSR 换 SSR），<b>不同弹之间也能换</b>（例如第一弹 SR 换第二弹 SR）。如果交出的是你唯一的一张，这一款会从集卡册移除，请确认后再换。</li>
          <li>挂单中的票根不能转赠或分解，随时可以撤下。每人同时最多挂 {m.rules.max_open} 张。</li>
          <li>需先完成邮箱验证。每人每天最多成交 {m.rules.daily_max} 次（挂单被换走、换别人的都算），和转赠次数分开计算。成交后不能撤回。</li>
        </ul>
      )}
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      {!me && <div className="alert warn"><Link to="/login" state={{ from: "/cards/trade" }}>登录</Link>后才能挂单或交换。</div>}

      <div className="trade-seg" role="tablist">
        <button role="tab" aria-selected={tab === "hall"} className={tab === "hall" ? "on" : ""} onClick={() => setTab("hall")}>交换大厅 <small>{m.trades.filter((t) => !t.mine).length}</small></button>
        <button role="tab" aria-selected={tab === "mine"} className={tab === "mine" ? "on" : ""} onClick={() => setTab("mine")}>我的交换 <small>{myOpen.length}/{m.rules.max_open}</small></button>
      </div>

      {tab === "hall" ? (
        <>
          {/* 交换台：左边你得到，右边你交出 */}
          <section className={`trade-desk${pick ? " armed" : ""}${pick && give ? " ready" : ""}`}>
            <button className="trade-slot get" onClick={() => !pick && document.getElementById("trade-grid")?.scrollIntoView({ behavior: "smooth" })} aria-label="你得到">
              {pick ? <><Thumb card={byId.get(pick.offer.id) ?? pick.offer} /><span className="trade-slot-cap">{pick.offer.title}<small>No.{String(pick.serial).padStart(3, "0")} · 来自 {pick.owner.name}</small></span></>
                : <><i className="trade-plus" /><span className="trade-slot-cap muted">从下面选一张想要的</span></>}
            </button>
            <span className="trade-link" aria-hidden="true"><i /><b /><i /></span>
            <div className="trade-slot give" aria-label="你交出">
              {giveCard ? <><Thumb card={giveCard} badge={`×${giveCard.free_count}`} /><span className="trade-slot-cap">{giveCard.title}<small>你有 {giveCard.free_count} 张</small></span></>
                : <><i className="trade-plus" /><span className="trade-slot-cap muted">{pick ? (pick.can_give.length ? "选一张你要交出的" : "你没有对方想要的卡") : "你交出"}</span></>}
            </div>
          </section>
          {pick && (
            <div className="trade-desk-actions">
              {pick.can_give.length > 1 && (
                <div className="trade-give-pick" role="radiogroup" aria-label="选一张交出">
                  {pick.can_give.map((id) => { const c = byId.get(id)!; return (
                    <button key={id} role="radio" aria-checked={give === id} className={`trade-give-opt${give === id ? " on" : ""}`} onClick={() => setGive(id)}>
                      <Thumb card={c} size="sm" badge={`×${c.free_count}`} /><span className="ellipsis">{nameOf(c, pick.offer.series)}</span>
                    </button>); })}
                </div>
              )}
              {pick.can_give.length === 0 && <p className="muted" style={{ margin: 0 }}>对方想要：{pick.wanted_any ? `任意一款 ${pick.rarity}（哪一弹都行）` : pick.wanted.map((w) => nameOf(w, pick.offer.series)).join("、")}。你需要持有其中一款（挂单中的不算）。</p>}
              <div className="row" style={{ justifyContent: "center" }}>
                <button className="btn small" onClick={() => { setPick(null); setGive(null); }} disabled={busy}>取消</button>
                <button className="btn primary trade-go" onClick={() => void confirm()} disabled={!give || busy || m.today >= m.rules.daily_max}>
                  {busy ? "交换中…" : m.today >= m.rules.daily_max ? "今天的交换次数用完了" : "确认交换"}
                </button>
              </div>
              <small className="muted">成交后两张票根立即对调，不能撤回。</small>
            </div>
          )}

          <section className="trade-board" id="trade-grid">
            <div className="trade-filter">
              <label className="trade-pick get"><i />
                <select value={getF} onChange={(e) => setGetF(e.target.value)} aria-label="你得到">
                  <option value="">你得到…</option>
                  {RARITIES.map((x) => <optgroup key={x} label={`${x} ${RARITY_LABEL[x]}`}>{m.cards.filter((c) => c.rarity === x).map((c) => <option key={c.id} value={c.id}>{nameOf(c, m.series?.id)}{c.owned_count ? "" : "（未拥有）"}</option>)}</optgroup>)}
                </select>
              </label>
              <label className="trade-pick give"><i />
                <select value={giveF} onChange={(e) => setGiveF(e.target.value)} aria-label="你交出">
                  <option value="">你交出…</option>
                  {dupCards.map((c) => <option key={c.id} value={c.id}>{c.rarity} · {nameOf(c, m.series?.id)}（×{c.free_count}）</option>)}
                </select>
              </label>
              <button className="btn primary trade-new" onClick={openList}>+ 挂出交换</button>
            </div>
            <input className="trade-search" type="search" value={kw} onChange={(e) => setKw(e.target.value)} placeholder="搜索卡名、挂单人或备注" aria-label="搜索交换" />
            <div className="row album-filter" role="group" aria-label="等级">
              {(["all", ...RARITIES] as const).map((x) => <button key={x} className={`chip${rare === x ? " on" : ""}`} onClick={() => setRare(x)}>{x === "all" ? "全部" : x}</button>)}
              {(getF || giveF || kwN || rare !== "all") && <button className="chip" onClick={() => { setGetF(""); setGiveF(""); setKw(""); setRare("all"); }}>清除筛选 ×</button>}
            </div>
            {groups.length === 0 ? (
              <div className="empty"><p className="muted">{m.trades.length ? "没有符合条件的交换，换个筛选试试。" : "交换大厅还空着，挂出你的第一张票根吧！"}</p></div>
            ) : (
              <div className="trade-grid">
                {groups.map((g) => (
                  <button key={g.card.id} className={`trade-tile${g.canAny ? " can" : ""}${focus === g.card.id ? " on" : ""}`} onClick={() => setFocus(focus === g.card.id ? null : g.card.id)}>
                    <Thumb card={g.card} badge={g.card.owned_count === 0 ? "NEW" : undefined} />
                    <b className="ellipsis">{nameOf(g.card, m.series?.id)}</b>
                    <small>{g.trades.length} 个交换{g.canAny ? " · 可换" : ""}</small>
                  </button>
                ))}
              </div>
            )}
          </section>
        </>
      ) : (
        <section className="stack">
          {!me ? null : m.mine.length === 0 ? (
            <div className="empty"><h2>还没有交换</h2><p className="muted">在集卡册点开一张票根，或按下面的按钮挂出来。</p><button className="btn primary" onClick={openList}>+ 挂出交换</button></div>
          ) : (
            <>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <b>挂单中 {myOpen.length}/{m.rules.max_open}</b>
                <button className="btn small primary" onClick={openList} disabled={myOpen.length >= m.rules.max_open}>+ 挂出交换</button>
              </div>
              <ul className="card trade-list">
                {m.mine.map((t) => (
                  <li key={t.id} className={`trade-row st-${t.status}`}>
                    <Thumb card={byId.get(t.offer.id) ?? t.offer} size="sm" />
                    <span className="trade-arrow" aria-hidden="true">{t.status === "completed" ? "⇄" : "→"}</span>
                    {t.status === "completed" && t.taker_card ? <Thumb card={byId.get(t.taker_card.id) ?? t.taker_card} size="sm" />
                      : <span className="trade-wants">{t.wanted_any ? <em>同等级任意</em> : t.wanted.map((w) => <em key={w.id}>{nameOf(w, t.offer.series)}</em>)}</span>}
                    <span className="trade-row-main">
                      {t.mine ? (
                        <>
                          <b>{t.status === "open" ? "等待交换" : t.status === "completed" ? "已成交" : "已撤下"}</b>
                          「{t.offer.title}」No.{String(t.serial).padStart(3, "0")}
                          {t.status === "completed" && t.taker && <> → {t.taker.profile_id ? <Link to={`/u/${t.taker.profile_id}`}>{t.taker.name}</Link> : t.taker.name} <small className="muted">@{t.taker.login_name}</small> 换给你「{t.taker_card?.title}」</>}
                        </>
                      ) : (
                        <><b>我换到</b>「{t.offer.title}」No.{String(t.serial).padStart(3, "0")}，来自 {t.owner.profile_id ? <Link to={`/u/${t.owner.profile_id}`}>{t.owner.name}</Link> : t.owner.name} <small className="muted">@{t.owner.login_name}</small></>
                      )}
                      <small className="muted">{fmtDate(t.closed_at ?? t.created_at)}{t.note ? ` · ${t.note}` : ""}</small>
                    </span>
                    {t.mine && t.status === "open" && <button className="btn small ghost danger" onClick={() => void cancel(t)}>撤下</button>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      {focusGroup && (
        <TradeSheet group={focusGroup} byId={byId} onClose={() => setFocus(null)} onChoose={choose} loggedIn={!!me} />
      )}
      {listing !== false && (
        <ListSheet market={m} preset={listing} onClose={() => setListing(false)}
          onDone={(text) => { setListing(false); setMsg({ kind: "ok", text }); setTab("mine"); void load(); }}
          onGate={() => { setListing(false); setGate("card"); }} />
      )}
      {swap && <SwapShow gave={swap.gave} got={swap.got} onClose={() => setSwap(null)} />}
      <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
    </div>
  );
}

// ── 某一款的全部挂单 ─────────────────────────────────────────────
function TradeSheet({ group, byId, onClose, onChoose, loggedIn }: { group: { card: TCard; trades: Trade[] }; byId: Map<string, TCard>; onClose: () => void; onChoose: (t: Trade) => void; loggedIn: boolean }) {
  useModal(onClose);
  const c = group.card;
  return createPortal(
    <div className="inspector" role="dialog" aria-modal="true" aria-label={`「${c.title}」的交换`} onClick={onClose}>
      <div className="inspector-body trade-sheet" onClick={(e) => e.stopPropagation()}>
        <button className="inspector-close" onClick={onClose} aria-label="关闭">×</button>
        <div className="trade-sheet-head">
          <Ticket t={{ ...c, art_url: c.owned_count ? c.art_url : null }} locked={!c.owned_count} interactive={!!c.owned_count} size="sm" />
          <div>
            <span className={`rarity-pill r-${r(c.rarity)}`}>{c.rarity} · {RARITY_LABEL[c.rarity]}</span>
            <h2>{c.title}</h2>
            <p className="muted">{c.episode} · 限量 {c.supply} · {c.owned_count ? `你有 ${c.owned_count} 张` : "你还没有这一款"}</p>
          </div>
        </div>
        <ul className="trade-offers">
          {group.trades.map((t) => (
            <li key={t.id}>
              <span className="trade-offer-who">
                {t.owner.profile_id ? <Link to={`/u/${t.owner.profile_id}`}><b>{t.owner.name}</b></Link> : <b>{t.owner.name}</b>} <small className="muted">@{t.owner.login_name} · No.{String(t.serial).padStart(3, "0")}</small>
                {t.note && <small className="muted">“{t.note}”</small>}
              </span>
              <span className="trade-offer-wants">
                <small className="muted">想要</small>
                {t.wanted_any ? <em className="any">任意一款 {t.rarity}</em> : t.wanted.map((w) => {
                  const mine = byId.get(w.id);
                  return <em key={w.id} className={t.can_give.includes(w.id) ? "have" : ""}>{nameOf(w, t.offer.series)}{mine?.free_count ? ` ×${mine.free_count}` : ""}</em>;
                })}
              </span>
              <button className="btn small primary" onClick={() => onChoose(t)} disabled={loggedIn && t.can_give.length === 0}>
                {!loggedIn ? "登录后交换" : t.can_give.length ? "选这张" : "没有对方想要的"}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>,
    document.body,
  );
}

// ── 挂出交换：选一张票根（不必重复）→ 选想要的同等级卡 ───────────────────────
function ListSheet({ market, preset, onClose, onDone, onGate }: { market: Market; preset: string | null; onClose: () => void; onDone: (msg: string) => void; onGate: () => void }) {
  useModal(onClose);
  const [copies, setCopies] = useState<TicketCopy[] | null>(null);
  const [copyId, setCopyId] = useState<string | null>(preset);
  const [wanted, setWanted] = useState<string[]>([]);
  const [any, setAny] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<TicketCopy[]>("GET", "/me/cards").then((x) => setCopies(x.data)).catch((e) => setErr(errorText(e))); }, []);
  // 每款可挂的副本：未挂单的、编号最大的那张（编号小的留给自己）
  const options = useMemo(() => {
    const g = new Map<string, TicketCopy[]>();
    for (const c of copies ?? []) if (!c.listed_trade) g.set(c.card_id, [...(g.get(c.card_id) ?? []), c]);
    return [...g.values()].filter((l) => l.length >= market.rules.min_copies)
      .map((l) => ({ copy: [...l].sort((a, b) => b.serial - a.serial)[0]!, n: l.length }))
      .sort((a, b) => RARITY_RANK[b.copy.rarity] - RARITY_RANK[a.copy.rarity] || a.copy.code.localeCompare(b.copy.code));
  }, [copies, market.rules.min_copies]);
  const chosen = options.find((o) => o.copy.id === copyId) ?? (copyId ? options.find((o) => (copies ?? []).find((c) => c.id === copyId)?.card_id === o.copy.card_id) : undefined);
  // 跨弹也能换：同等级的所有弹卡款都可以选
  const pool = chosen ? market.cards.filter((c) => c.rarity === chosen.copy.rarity && c.id !== chosen.copy.card_id) : [];
  const chosenSeries = chosen ? market.cards.find((c) => c.id === chosen.copy.card_id)?.series : undefined;
  // 我还没有的排前面，再按弹分组
  const sortedPool = [...pool].sort((a, b) => Number(a.owned_count > 0) - Number(b.owned_count > 0) || (a.series ?? "").localeCompare(b.series ?? ""));
  const toggle = (id: string) => setWanted((w) => w.includes(id) ? w.filter((x) => x !== id) : w.length >= market.rules.max_wanted ? w : [...w, id]);
  const submit = async () => {
    if (!chosen) return;
    setBusy(true); setErr(null);
    try {
      await api("POST", "/me/cards/trades", { copy_id: chosen.copy.id, wanted: any ? [] : wanted, note: note.trim() });
      onDone(`已挂出「${chosen.copy.title}」${serialText(chosen.copy)}，有人来换时会通知你`);
    } catch (e) { if (isEmailVerificationError(e)) onGate(); else setErr(errorText(e)); } finally { setBusy(false); }
  };
  return createPortal(
    <div className="inspector" role="dialog" aria-modal="true" aria-label="挂出交换" onClick={onClose}>
      <div className="inspector-body gift-picker trade-list-sheet" onClick={(e) => e.stopPropagation()}>
        <button className="inspector-close" onClick={onClose} aria-label="关闭">×</button>
        <h2 style={{ margin: 0 }}>挂出交换</h2>
        <ol className="trade-steps"><li className={chosen ? "done" : "on"}>选一张票根</li><li className={chosen ? "on" : ""}>想换哪几款</li></ol>
        {err && <div className="alert error" role="alert">{err}</div>}
        {!copies ? <p className="muted">正在加载…</p>
          : !chosen ? (
            options.length === 0 ? <div className="empty"><p>你还没有可以挂出的票根，<Link to="/cards" onClick={onClose}>再开一包</Link>试试吧。</p></div> : (
              <div className="trade-grid">
                {options.map(({ copy, n }) => (
                  <button key={copy.id} className="trade-tile can" onClick={() => { setCopyId(copy.id); setWanted([]); setAny(false); }}>
                    <Thumb card={{ ...copy, remaining: 0, owned_count: n, free_count: n, art_url: copy.art_url }} badge={`×${n}`} />
                    <b className="ellipsis">{copy.title}</b>
                    <small>{serialText(copy)}</small>
                  </button>
                ))}
              </div>
            )
          ) : (
            <form className="stack" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
              <div className="trade-list-chosen">
                <Thumb card={{ ...chosen.copy, remaining: 0, owned_count: chosen.n, free_count: chosen.n }} badge={`×${chosen.n}`} />
                <span><b>{chosen.copy.title}</b><small className="muted">挂出 {serialText(chosen.copy)}，{chosen.n > 1 ? `你会保留另外 ${chosen.n - 1} 张` : "这是你唯一的一张，换走后这一款会从集卡册移除"}</small></span>
                <button type="button" className="btn small ghost" onClick={() => setCopyId(null)}>换一张</button>
              </div>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <b>想换哪几款？<small className="muted">只能同等级 {chosen.copy.rarity}（可跨弹），最多 {market.rules.max_wanted} 款</small></b>
                <label className="dm-check"><input type="checkbox" checked={any} onChange={(e) => setAny(e.target.checked)} /> 同等级任意</label>
              </div>
              {!any && (
                <div className="trade-want-grid">
                  {sortedPool.map((c) => (
                    <button type="button" key={c.id} className={`trade-want${wanted.includes(c.id) ? " on" : ""}`} onClick={() => toggle(c.id)} aria-pressed={wanted.includes(c.id)}>
                      <Thumb card={c} size="sm" badge={c.owned_count ? undefined : "缺"} /><span className="ellipsis">{nameOf(c, chosenSeries)}</span>
                    </button>
                  ))}
                </div>
              )}
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="附一句话（选填），例如：求糖葫芦！" maxLength={40} aria-label="附一句话" />
              <div className="row" style={{ justifyContent: "center" }}>
                <button type="button" className="btn small" onClick={onClose} disabled={busy}>取消</button>
                <button className="btn primary" disabled={busy || (!any && wanted.length === 0)}>{busy ? "处理中…" : any ? "挂出（同等级任意）" : `挂出 · 想换 ${wanted.length} 款`}</button>
              </div>
              <small className="muted">挂单期间这张票根不能转赠或分解，随时可以在「我的交换」撤下。</small>
            </form>
          )}
      </div>
    </div>,
    document.body,
  );
}

// ── 成交动画：两张票根交错飞过，再亮出换到的那张 ─────────────────
function SwapShow({ gave, got, onClose }: { gave: TCard; got: TicketCopy; onClose: () => void }) {
  useModal(onClose);
  const { canvas, fire } = useBurst();
  const [stage, setStage] = useState<"swap" | "done">(reducedMotion() ? "done" : "swap");
  useEffect(() => {
    vibrate([20, 60, 40]);
    const t = window.setTimeout(() => { setStage("done"); fire(got.rarity, 0.5, 0.42); vibrate(RARITY_RANK[got.rarity] >= 3 ? [30, 40, 80] : 30); }, reducedMotion() ? 0 : 1500);
    return () => window.clearTimeout(t);
  }, [fire, got.rarity]);
  return createPortal(
    <div className={`pack-stage trade-swap stage-${stage}`} role="dialog" aria-modal="true" aria-label="交换成功" onClick={stage === "done" ? onClose : undefined}>
      <div className="pack-stage-bg" />
      <canvas ref={canvas} className="pack-burst" aria-hidden="true" />
      {stage === "swap" ? (
        <div className="swap-lane" aria-hidden="true">
          <div className="swap-card out"><Thumb card={gave} /></div>
          <div className="swap-ring"><i /><i /></div>
          <div className="swap-card in"><Thumb card={{ ...gave, ...got, remaining: 0, owned_count: 1, free_count: 1, id: got.card_id }} /></div>
        </div>
      ) : (
        <div className="pack-center reveal" onClick={(e) => e.stopPropagation()}>
          <p className="pack-pity">✦ 交换成功 ✦</p>
          <Ticket t={got} interactive size="lg" />
          <div className="reveal-info">
            <span className={`rarity-pill r-${r(got.rarity)}`}>{got.rarity} · {RARITY_LABEL[got.rarity]}</span>
            <span className="muted">{serialText(got)} · 用「{gave.title}」换来</span>
          </div>
          <div className="row" style={{ justifyContent: "center" }}>
            <Link className="btn" to="/cards/album" onClick={onClose}>去集卡册</Link>
            <button className="btn primary" onClick={onClose}>继续逛</button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

function useModal(onClose: () => void) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    document.documentElement.classList.add("cards-modal-open");
    return () => { window.removeEventListener("keydown", k); document.documentElement.classList.remove("cards-modal-open"); };
  }, [onClose]);
}
