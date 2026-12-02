import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { ApiError, CSRF_HEADER, api, errorText } from "../../api";
import "../../cards.css";
import { RARITIES, RARITY_LABEL, RARITY_RANK, type CardRarity } from "../../../shared/cards";

type Odds = Record<CardRarity, number>;
type Craft = Record<"N" | "R", { cards: number; stars: number }>;
interface Series {
  id: string; title: string; subtitle: string; status: "draft" | "on_sale" | "off_sale"; pack_cost: number; pack_size: number; pity_every: number; version: number;
  odds: Odds; dismantle_points: Odds; craft: Craft; odds_custom: boolean; pack_limit: number | null; daily_user_limit: number | null;
}
interface Stock {
  sold: number; remaining_cards: number; max_packs_by_cards: number; packs_left_by_limit: number | null; max_packs: number; r_plus_packs: number | null;
  tiers: { rarity: CardRarity; supply: number; left: number; low: boolean; out: boolean }[];
}
interface AdminCard {
  id: string; code: string; rarity: CardRarity; title: string; episode: string; supply: number; issued: number; remaining: number; dismantled: number;
  quote: string | null; story: string | null; art_url: string | null; teaser_url: string; active: boolean; art_ready: boolean; owned: number; holders: number;
}
interface Recent { id: string; created_at: string; cost: number; pity_used: boolean; login_name: string; name: string; cards: string }
interface Data { series: Series; series_list?: { id: string; title: string; status: Series["status"] }[]; default_odds: Odds; default_dismantle: Odds; stock: Stock; totals: { packs: number; users: number; points: number }; cards: AdminCard[]; recent: Recent[] }
interface Stats {
  days: number;
  daily: { date: string; packs: number; users: number; points: number; pity: number; dismantled: number; transfers: number; trades: number }[];
  totals: { dismantled: number; dismantle_points: number; dismantle_stars?: number; crafted?: number; star_shop_sold?: number; transfers: number; trades: number; open_trades: number; pity_packs: number; collectors: number; full_sets: number; active_kinds: number };
  distribution: Record<"normal" | "pity", { cards: number; actual: Odds; expected: Odds }>;
  top: { login_name: string; name: string; packs: number; points: number; kinds: number }[];
}

/** 二进制上传（卡面图）：与头像、小说封面一样走 application/octet-stream */
async function putImage(path: string, blob: Blob) {
  const res = await fetch(`/api/v1${path}`, { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1" }, body: await blob.arrayBuffer() });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(json?.error?.code ?? "INTERNAL_ERROR", json?.error?.message ?? "上传失败", res.status, json?.error?.details);
}

const STATUS: Record<Series["status"], string> = { draft: "未开售（仅工作人员可见）", on_sale: "发售中", off_sale: "已暂停" };
const pct = (x: number, d = 2) => `${(x * 100).toFixed(d)}%`;
const fmtTime = (s: string) => new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });

/** 由单张概率推算：第 5 张（至少 R）各等级概率、每包至少一张 SSR+ / UR 的概率 */
function derive(odds: Odds, size: number) {
  const rPlus = odds.R + odds.SR + odds.SSR + odds.UR || 1;
  const last = Object.fromEntries(RARITIES.map((r) => [r, RARITY_RANK[r] >= 1 ? odds[r] / rPlus : 0])) as Odds;
  const ssrPlus = odds.SSR + odds.UR;
  const atLeastSsr = 1 - (1 - ssrPlus) ** (size - 1) * (1 - (last.SSR + last.UR));
  const atLeastUr = 1 - (1 - odds.UR) ** (size - 1) * (1 - last.UR);
  return { last, atLeastSsr, atLeastUr };
}

export function AdminCards() {
  const [d, setD] = useState<Data | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [cost, setCost] = useState("");
  const [pity, setPity] = useState("");
  const [packLimit, setPackLimit] = useState("");
  const [dailyLimit, setDailyLimit] = useState("");
  const [odds, setOdds] = useState<Record<CardRarity, string>>({ N: "", R: "", SR: "", SSR: "", UR: "" });
  const [dis, setDis] = useState<Record<CardRarity, string>>({ N: "", R: "", SR: "", SSR: "", UR: "" });
  const [craft, setCraft] = useState({ nc: "", ns: "", rc: "", rs: "" });
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<AdminCard | "new" | null>(null);
  const [filter, setFilter] = useState<CardRarity | "all" | "paused">("all");
  const [sid, setSid] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const r = (await api<Data>("GET", sid ? `/admin/cards?series=${sid}` : "/admin/cards")).data;
      setD(r); setCost(String(r.series.pack_cost)); setPity(String(r.series.pity_every));
      setPackLimit(r.series.pack_limit == null ? "" : String(r.series.pack_limit)); setDailyLimit(r.series.daily_user_limit == null ? "" : String(r.series.daily_user_limit));
      setOdds(Object.fromEntries(RARITIES.map((x) => [x, String(+(r.series.odds[x] * 100).toFixed(2))])) as Record<CardRarity, string>);
      setDis(Object.fromEntries(RARITIES.map((x) => [x, String(r.series.dismantle_points[x])])) as Record<CardRarity, string>);
      if (r.series.craft) setCraft({ nc: String(r.series.craft.N.cards), ns: String(r.series.craft.N.stars), rc: String(r.series.craft.R.cards), rs: String(r.series.craft.R.stars) });
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [sid]);
  useEffect(() => { void load(); }, [load]);
  const draft = useMemo(() => Object.fromEntries(RARITIES.map((r) => [r, (Number(odds[r]) || 0) / 100])) as Odds, [odds]);
  if (!d) return msg ? <div className="alert error">{msg.text}</div> : <p className="muted">正在加载…</p>;
  const s = d.series;
  const sumBp = RARITIES.reduce((a, r) => a + Math.round((Number(odds[r]) || 0) * 100), 0);
  const der = derive(draft, s.pack_size);
  const patch = async (body: Record<string, unknown>, text: string) => {
    setBusy(true);
    try {
      await api("PATCH", `/admin/cards/series/${s.id}`, { version: s.version, ...body });
      setMsg({ kind: "ok", text }); await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  };
  const saveOdds = () => patch({ odds_bp: Object.fromEntries(RARITIES.map((r) => [r, Math.round((Number(odds[r]) || 0) * 100)])) }, "已保存单张概率，之后开的包立即按新概率抽");
  const list = d.cards.filter((c) => filter === "all" || (filter === "paused" ? !c.active : c.rarity === filter));
  const tiers = RARITIES.map((r) => {
    const cs = d.cards.filter((c) => c.rarity === r && c.active);
    return { r, kinds: cs.length, supply: cs.reduce((a, c) => a + c.supply, 0), issued: cs.reduce((a, c) => a + c.issued, 0) };
  });

  return (
    <div className="stack admin-cards">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>票根盲盒</h1>
        <Link className="btn small" to={`/cards?s=${s.id}`}>打开前台预览 ›</Link>
      </div>
      {(d.series_list?.length ?? 0) > 1 && (
        <div className="row series-switch" role="tablist" aria-label="选择第几弹">
          {d.series_list!.map((x) => (
            <button key={x.id} role="tab" aria-selected={x.id === s.id} className={`btn small${x.id === s.id ? " primary" : ""}`} onClick={() => { setMsg(null); setSid(x.id); }}>
              {x.title} · {STATUS[x.status]}
            </button>
          ))}
        </div>
      )}
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div><b>{s.title}</b> <span className="muted">{s.subtitle}</span></div>
          <span className="tag">{STATUS[s.status]}</span>
        </div>
        <div className="row">
          {s.status !== "on_sale" && <button className="btn primary" disabled={busy} onClick={() => void patch({ status: "on_sale" }, "已开售，会员现在可以开包")}>开售</button>}
          {s.status === "on_sale" && <button className="btn danger" disabled={busy} onClick={() => void patch({ status: "off_sale" }, "已暂停发售，会员已有票根不受影响")}>暂停发售</button>}
        </div>
        <form className="row" onSubmit={(e) => { e.preventDefault(); void patch({ pack_cost: Number(cost), pity_every: Number(pity) }, "已保存价格与保底"); }}>
          <label>每包积分 <input type="number" min={1} max={100000} value={cost} onChange={(e) => setCost(e.target.value)} style={{ width: 100 }} /></label>
          <label>保底（连续几包没出 SSR） <input type="number" min={1} max={100} value={pity} onChange={(e) => setPity(e.target.value)} style={{ width: 80 }} /></label>
          <button className="btn" disabled={busy}>保存</button>
        </form>
        <p className="muted" style={{ margin: 0 }}>已开 {d.totals.packs} 包 · {d.totals.users} 位会员参与 · 共消耗 {d.totals.points} 积分</p>
      </section>

      <StockPanel stock={d.stock} series={s} />

      <section className="card stack">
        <h2 style={{ margin: 0 }}>活动限量</h2>
        <p className="muted" style={{ margin: 0 }}>留空 = 不限。卖满后会员端显示「已售完」，并发抢购也不会超卖。会员看不到剩余包数。</p>
        <form className="row" onSubmit={(e) => {
          e.preventDefault();
          const pl = packLimit.trim() ? Math.floor(Number(packLimit)) : null;
          const dl = dailyLimit.trim() ? Math.floor(Number(dailyLimit)) : null;
          if (pl != null && pl < d.stock.sold && !confirm(`本弹已经卖出 ${d.stock.sold} 包，设成 ${pl} 包会立即停售。确定吗？`)) return;
          void patch({ pack_limit: pl, daily_user_limit: dl }, `已保存活动限量：${pl == null ? "总量不限" : `本弹最多 ${pl} 包`}，${dl == null ? "每人每天不限" : `每人每天最多 ${dl} 包`}`);
        }}>
          <label>本弹最多卖（包，含已卖出的 {d.stock.sold} 包） <input type="number" min={1} max={10000000} placeholder="不限" value={packLimit} onChange={(e) => setPackLimit(e.target.value)} style={{ width: 110 }} /></label>
          <label>每人每天最多开（包） <input type="number" min={1} max={1000} placeholder="不限" value={dailyLimit} onChange={(e) => setDailyLimit(e.target.value)} style={{ width: 90 }} /></label>
          <button className="btn" disabled={busy}>保存</button>
        </form>
        {packLimit.trim() && Number(packLimit) > d.stock.sold && <p className="muted" style={{ margin: 0 }}>保存后还能再卖 <b>{Math.min(Number(packLimit) - d.stock.sold, d.stock.max_packs_by_cards)}</b> 包{Number(packLimit) - d.stock.sold > d.stock.max_packs_by_cards ? `（剩余票根只够 ${d.stock.max_packs_by_cards} 包，会先发完）` : ""}。</p>}
      </section>

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>单张概率 {s.odds_custom ? <span className="tag">已自定义</span> : <span className="tag">默认值</span>}</h2>
          <button className="btn small ghost" disabled={busy || !s.odds_custom} onClick={() => void patch({ odds_bp: null }, "已恢复默认概率")}>恢复默认</button>
        </div>
        <div className="alert" style={{ fontSize: 13 }}>
          <b>什么是「单张概率」？</b>每包 {s.pack_size} 张里，<b>第 1～{s.pack_size - 1} 张每一张</b>各自独立地按这个概率决定等级（先抽等级，再在该等级里按剩余张数抽款式）。
          <b>第 {s.pack_size} 张保底至少 R</b>：把 N 的概率去掉、其余按比例放大；保底包的第 {s.pack_size} 张则只在 SSR、UR 之间按比例抽。
          某等级发完时，它的概率按比例让给其他还有剩的等级。五个等级合计必须是 100%。
        </div>
        <div className="table-wrap">
          <table className="odds-table">
            <thead><tr><th>等级</th><th>单张概率（第 1～{s.pack_size - 1} 张）</th><th>第 {s.pack_size} 张（至少 R）</th><th>启用款数</th><th>已发行 / 总限量</th></tr></thead>
            <tbody>
              {tiers.map((t) => (
                <tr key={t.r}>
                  <td><span className={`rarity-pill r-${t.r.toLowerCase()}`}>{t.r}</span> {RARITY_LABEL[t.r]}</td>
                  <td><input type="number" min={0} max={100} step={0.01} value={odds[t.r]} onChange={(e) => setOdds((o) => ({ ...o, [t.r]: e.target.value }))} style={{ width: 90 }} aria-label={`${t.r} 单张概率`} /> %</td>
                  <td className="muted">{t.r === "N" ? "—" : pct(der.last[t.r])}</td>
                  <td>{t.kinds}</td>
                  <td>{t.issued} / {t.supply}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className={sumBp === 10000 ? "muted" : "danger-text"}>合计 {(sumBp / 100).toFixed(2)}%{sumBp !== 10000 && "（必须是 100%）"}</span>
          <span className="muted">按这组概率：每包至少一张 SSR 以上 ≈ <b>{pct(der.atLeastSsr, 1)}</b> · 至少一张 UR ≈ <b>{pct(der.atLeastUr, 2)}</b></span>
          <button className="btn primary" disabled={busy || sumBp !== 10000} onClick={() => void saveOdds()}>保存概率</button>
        </div>
      </section>

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>分解得纸星星</h2>
          <button className="btn small ghost" disabled={busy} onClick={() => void patch({ dismantle: null }, "已恢复默认分解纸星星")}>恢复默认</button>
        </div>
        <p className="muted" style={{ margin: 0 }}>会员分解一张票根得到几颗纸星星（不再返还积分）。</p>
        <form className="row" onSubmit={(e) => { e.preventDefault(); void patch({ dismantle: Object.fromEntries(RARITIES.map((r) => [r, Math.max(0, Math.floor(Number(dis[r]) || 0))])) }, "已保存分解纸星星"); }}>
          {RARITIES.map((r) => <label key={r}>{r} <input type="number" min={0} max={100000} value={dis[r]} onChange={(e) => setDis((o) => ({ ...o, [r]: e.target.value }))} style={{ width: 80 }} /></label>)}
          <button className="btn" disabled={busy}>保存</button>
        </form>
      </section>

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>合成配方</h2>
          <button className="btn small ghost" disabled={busy} onClick={() => void patch({ craft: null }, "已恢复默认合成配方")}>恢复默认</button>
        </div>
        <p className="muted" style={{ margin: 0 }}>会员指定一款本弹的 N / R 票根，用本弹等级不高于它的票根若干张 + 纸星星合成。SR 以上不能合成。</p>
        <form className="row" onSubmit={(e) => {
          e.preventDefault();
          const n = (v: string, min: number) => Math.max(min, Math.floor(Number(v) || 0));
          void patch({ craft: { N: { cards: n(craft.nc, 1), stars: n(craft.ns, 0) }, R: { cards: n(craft.rc, 1), stars: n(craft.rs, 0) } } }, "已保存合成配方");
        }}>
          <label>N：票根 <input type="number" min={1} max={50} value={craft.nc} onChange={(e) => setCraft((o) => ({ ...o, nc: e.target.value }))} style={{ width: 60 }} /> 张 + <input type="number" min={0} max={100000} value={craft.ns} onChange={(e) => setCraft((o) => ({ ...o, ns: e.target.value }))} style={{ width: 70 }} /> ⭐</label>
          <label>R：票根 <input type="number" min={1} max={50} value={craft.rc} onChange={(e) => setCraft((o) => ({ ...o, rc: e.target.value }))} style={{ width: 60 }} /> 张 + <input type="number" min={0} max={100000} value={craft.rs} onChange={(e) => setCraft((o) => ({ ...o, rs: e.target.value }))} style={{ width: 70 }} /> ⭐</label>
          <button className="btn" disabled={busy}>保存</button>
        </form>
      </section>

      <StarShopAdmin />

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>卡款管理 <small className="muted">{d.cards.length} 款</small></h2>
          <button className="btn primary small" onClick={() => setEdit("new")}>+ 新增卡款</button>
        </div>
        <div className="row" role="group" aria-label="筛选">
          {(["all", ...RARITIES, "paused"] as const).map((f) => <button key={f} className={`btn small${filter === f ? " primary" : ""}`} onClick={() => setFilter(f)}>{f === "all" ? "全部" : f === "paused" ? "已暂停" : f}</button>)}
        </div>
        <div className="table-wrap">
          <table className="admin-card-table">
            <thead><tr><th>卡面</th><th>编号</th><th>标题 / 出处</th><th>已发行 / 限量</th><th>剩余</th><th>持有人</th><th>已分解</th><th>状态</th><th /></tr></thead>
            <tbody>
              {list.map((c) => (
                <tr key={c.id} className={c.active ? "" : "row-muted"}>
                  <td>{c.art_ready && c.art_url ? <img className="admin-card-thumb" src={c.art_url} alt="" loading="lazy" /> : <span className="admin-card-thumb empty">无图</span>}</td>
                  <td><span className={`rarity-pill r-${c.rarity.toLowerCase()}`}>{c.rarity}</span> {c.code}</td>
                  <td><b>{c.title}</b><br /><small className="muted">{c.episode}</small></td>
                  <td>{c.issued} / {c.supply}<div className="mini-bar"><i style={{ width: `${Math.min(100, (c.issued / Math.max(1, c.supply)) * 100)}%` }} /></div></td>
                  <td>{c.remaining === 0 ? <span className="danger-text">已发完</span> : c.remaining}</td>
                  <td>{c.holders}</td>
                  <td>{c.dismantled}</td>
                  <td>{c.active ? <span className="tag">抽卡中</span> : <span className="tag warn">已暂停</span>}</td>
                  <td><button className="btn small" onClick={() => setEdit(c)}>编辑</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <StatsSection key={s.id} series={s.id} />

      <section className="card">
        <h2>最近开包</h2>
        {d.recent.length === 0 ? <p className="muted">还没有人开包。</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>时间</th><th>会员</th><th>积分</th><th>抽到</th></tr></thead>
              <tbody>
                {d.recent.map((r) => (
                  <tr key={r.id}><td>{fmtTime(r.created_at)}</td><td>{r.name} <small className="muted">@{r.login_name}</small></td><td>{r.cost}{r.pity_used ? " · 保底" : ""}</td><td style={{ fontSize: 12 }}>{r.cards}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {edit && <CardEditor series={s.id} card={edit === "new" ? null : edit} onClose={() => setEdit(null)} onSaved={(t) => { setMsg({ kind: "ok", text: t }); setEdit(null); void load(); }} />}
    </div>
  );
}

// ── 卡款编辑 / 新增 ─────────────────────────────────────────────
/** 在浏览器里把上传的图转成 WebP 原图（最长边 1600）与模糊预览（宽 240） */
async function makeImages(file: File): Promise<{ art: Blob; teaser: Blob; preview: string }> {
  const bmp = await createImageBitmap(file);
  const draw = (w: number, blur: number, q: number) => new Promise<Blob>((resolve, reject) => {
    const scale = Math.min(1, w / Math.max(bmp.width, bmp.height));
    const cv = document.createElement("canvas");
    cv.width = Math.round(bmp.width * scale); cv.height = Math.round(bmp.height * scale);
    const ctx = cv.getContext("2d")!;
    if (blur) ctx.filter = `blur(${blur}px) saturate(.7)`;
    ctx.drawImage(bmp, 0, 0, cv.width, cv.height);
    cv.toBlob((b) => (b ? resolve(b) : reject(new Error("图片转换失败"))), "image/webp", q);
  });
  const art = await draw(1600, 0, 0.9);
  const teaser = await draw(240, 3, 0.6);
  return { art, teaser, preview: URL.createObjectURL(art) };
}

function CardEditor({ series, card, onClose, onSaved }: { series: string; card: AdminCard | null; onClose: () => void; onSaved: (msg: string) => void }) {
  const [f, setF] = useState({
    rarity: (card?.rarity ?? "N") as CardRarity, title: card?.title ?? "", episode: card?.episode ?? "", quote: card?.quote ?? "", story: card?.story ?? "",
    supply: String(card?.supply ?? 100), active: card?.active ?? false,
  });
  const [img, setImg] = useState<{ art: Blob; teaser: Blob; preview: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  useEffect(() => () => { if (img) URL.revokeObjectURL(img.preview); }, [img]);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setErr(null);
    try { setImg(await makeImages(file)); } catch (e) { setErr(e instanceof Error ? e.message : "图片读取失败"); }
  };
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      let id = card?.id;
      const text = { title: f.title.trim(), episode: f.episode.trim(), quote: f.quote.trim() || null, story: f.story.trim() };
      if (!id) {
        const r = await api<{ id: string }>("POST", `/admin/cards?series=${series}`, { ...text, rarity: f.rarity, supply: Number(f.supply) });
        id = r.data.id;
      }
      if (img) {
        await putImage(`/admin/cards/${id}/art`, img.art);
        await putImage(`/admin/cards/${id}/teaser`, img.teaser);
      }
      if (card) await api("PATCH", `/admin/cards/${id}`, { ...text, supply: Number(f.supply), active: f.active });
      else if (f.active && img) await api("PATCH", `/admin/cards/${id}`, { active: true });
      onSaved(card ? `已保存「${text.title}」` : `已新增「${text.title}」${f.active && img ? "，已加入卡池" : "（暂停中，上传卡面并启用后才会被抽到）"}`);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const minSupply = card?.issued ?? 1;
  return (
    <div className="inspector" role="dialog" aria-modal="true" aria-label={card ? "编辑卡款" : "新增卡款"} onClick={onClose}>
      <div className="card stack card-editor" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>{card ? `编辑 ${card.code}` : "新增卡款"}</h2>
          <button className="btn small ghost" onClick={onClose} aria-label="关闭">×</button>
        </div>
        {err && <div className="alert error" role="alert">{err}</div>}
        <div className="card-editor-grid">
          <div className="stack">
            <div className="card-editor-art">
              {img ? <img src={img.preview} alt="新卡面预览" /> : card?.art_ready && card.art_url ? <img src={card.art_url} alt="当前卡面" /> : <span className="muted">还没有卡面</span>}
            </div>
            <label className="btn small">{img || card?.art_ready ? "更换卡面图" : "上传卡面图"}
              <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void pick(e.target.files?.[0])} />
            </label>
            <small className="muted">建议横向 16:9。会自动转成 WebP，并生成未拥有者看到的模糊预览。</small>
          </div>
          <div className="stack">
            {!card && (
              <label>等级
                <select value={f.rarity} onChange={(e) => set("rarity", e.target.value as CardRarity)}>
                  {RARITIES.map((r) => <option key={r} value={r}>{r} {RARITY_LABEL[r]}</option>)}
                </select>
              </label>
            )}
            <label>标题 <input value={f.title} onChange={(e) => set("title", e.target.value)} maxLength={30} required /></label>
            <label>出处（例如 第18集） <input value={f.episode} onChange={(e) => set("episode", e.target.value)} maxLength={30} /></label>
            <label>正面台词 <input value={f.quote} onChange={(e) => set("quote", e.target.value)} maxLength={60} placeholder="选填" /></label>
            <label>背面剧情 <textarea value={f.story} onChange={(e) => set("story", e.target.value)} maxLength={300} rows={4} /></label>
            <label>限量（张）
              <input type="number" min={minSupply} max={1000000} value={f.supply} onChange={(e) => set("supply", e.target.value)} />
              {card && <small className="muted">已发行 {card.issued} 张，不能改得比这更少；加量后新编号接着往后发。</small>}
            </label>
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={f.active} onChange={(e) => set("active", e.target.checked)} disabled={!card?.art_ready && !img} style={{ width: 18, height: 18 }} />
              加入卡池（会被抽到）{!card?.art_ready && !img && <small className="muted">· 先上传卡面</small>}
            </label>
            {card && !f.active && card.active && <small className="muted">暂停后不会再被抽到；已抽到的票根照常保留，集卡册里仍显示。</small>}
          </div>
        </div>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose} disabled={busy}>取消</button>
          <button className="btn primary" onClick={() => void save()} disabled={busy || !f.title.trim() || Number(f.supply) < minSupply}>{busy ? "保存中…" : "保存"}</button>
        </div>
      </div>
    </div>
  );
}

// ── 统计 ───────────────────────────────────────────────────────
function StatsSection({ series }: { series: string }) {
  const [days, setDays] = useState(14);
  const [st, setSt] = useState<Stats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setSt(null);
    api<Stats>("GET", `/admin/cards/stats?days=${days}&series=${series}`).then((r) => setSt(r.data)).catch((e) => setErr(errorText(e)));
  }, [days, series]);
  if (err) return <section className="card"><div className="alert error">{err}</div></section>;
  const max = Math.max(1, ...(st?.daily.map((x) => x.packs) ?? [1]));
  const sum = (k: keyof Stats["daily"][number]) => st?.daily.reduce((a, x) => a + (x[k] as number), 0) ?? 0;
  return (
    <section className="card stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>统计</h2>
        <div className="row">{[7, 14, 30, 90].map((n) => <button key={n} className={`btn small${days === n ? " primary" : ""}`} onClick={() => setDays(n)}>近 {n} 天</button>)}</div>
      </div>
      {!st ? <p className="muted">正在统计…</p> : (
        <>
          <div className="stat-grid">
            <div className="card stat"><span className="muted">近 {days} 天开包</span><b>{sum("packs")}</b><small className="muted">消耗 {sum("points")} 积分</small></div>
            <div className="card stat"><span className="muted">收藏人数</span><b>{st.totals.collectors}</b><small className="muted">集齐 {st.totals.active_kinds} 款：{st.totals.full_sets} 人</small></div>
            <div className="card stat"><span className="muted">保底触发</span><b>{st.totals.pity_packs}</b><small className="muted">累计包数</small></div>
            <div className="card stat"><span className="muted">已分解</span><b>{st.totals.dismantled}</b><small className="muted">发出 {st.totals.dismantle_stars ?? 0} ⭐（改制前返还 {st.totals.dismantle_points} 积分）</small></div>
            <div className="card stat"><span className="muted">合成 / 星星商店</span><b>{st.totals.crafted ?? 0} / {st.totals.star_shop_sold ?? 0}</b><small className="muted">张</small></div>
            <div className="card stat"><span className="muted">转赠</span><b>{st.totals.transfers}</b><small className="muted">累计次数</small></div>
            <div className="card stat"><span className="muted">交换所</span><b>{st.totals.trades}</b><small className="muted">成交 · 挂单中 {st.totals.open_trades}</small></div>
          </div>
          <div className="bar-chart" role="img" aria-label={`近 ${days} 天每日开包数`}>
            {st.daily.map((x) => (
              <div key={x.date} className="bar-col" title={`${x.date}：开包 ${x.packs}（${x.users} 人，${x.points} 积分），分解 ${x.dismantled}，转赠 ${x.transfers}，交换 ${x.trades}`}>
                <span className="bar-n">{x.packs || ""}</span>
                <i style={{ height: `${(x.packs / max) * 100}%` }} />
                <small>{x.date.slice(5)}</small>
              </div>
            ))}
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>日期</th><th>开包</th><th>参与人数</th><th>积分</th><th>保底</th><th>分解</th><th>转赠</th><th>交换</th></tr></thead>
              <tbody>
                {[...st.daily].reverse().filter((x) => x.packs || x.dismantled || x.transfers || x.trades).map((x) => (
                  <tr key={x.date}><td>{x.date}</td><td>{x.packs}</td><td>{x.users}</td><td>{x.points}</td><td>{x.pity}</td><td>{x.dismantled}</td><td>{x.transfers}</td><td>{x.trades}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <h3 style={{ margin: "8px 0 0" }}>实际出卡 vs 期望</h3>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>全部包里每一张卡的等级分布（含第 5 张保底），和按当前概率算出的期望值对照。张数少时波动大属正常。</p>
          <div className="table-wrap">
            <table>
              <thead><tr><th>等级</th><th>普通包实际</th><th>普通包期望</th><th>保底包实际</th><th>保底包期望</th></tr></thead>
              <tbody>
                {RARITIES.map((r) => {
                  const n = st.distribution.normal; const p = st.distribution.pity;
                  return (
                    <tr key={r}>
                      <td><span className={`rarity-pill r-${r.toLowerCase()}`}>{r}</span></td>
                      <td>{n.actual[r]} 张 · {n.cards ? pct(n.actual[r] / n.cards) : "—"}</td><td className="muted">{pct(n.expected[r])}</td>
                      <td>{p.actual[r]} 张 · {p.cards ? pct(p.actual[r] / p.cards) : "—"}</td><td className="muted">{pct(p.expected[r])}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <h3 style={{ margin: "8px 0 0" }}>开包排行</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>#</th><th>会员</th><th>开包</th><th>积分</th><th>收集款数</th></tr></thead>
              <tbody>{st.top.map((u, i) => <tr key={u.login_name}><td>{i + 1}</td><td>{u.name} <small className="muted">@{u.login_name}</small></td><td>{u.packs}</td><td>{u.points}</td><td>{u.kinds}</td></tr>)}</tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/** 库存：剩余可开包数、好卡还够几包、各等级告急（只在后台显示） */
function StockPanel({ stock, series }: { stock: Stock; series: Series }) {
  const warn = stock.tiers.filter((t) => t.supply > 0 && (t.low || t.out));
  const limitBinding = stock.packs_left_by_limit != null && stock.packs_left_by_limit <= stock.max_packs_by_cards;
  return (
    <section className="card stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>库存</h2>
        <span className="tag">仅后台可见</span>
      </div>
      <div className="stat-grid">
        <div className="card stat"><span className="muted">还能开</span><b className={stock.max_packs === 0 ? "danger-text" : ""}>{stock.max_packs} 包</b><small className="muted">{limitBinding ? "受活动限量限制" : `剩 ${stock.remaining_cards} 张票根 ÷ 每包 ${series.pack_size} 张`}</small></div>
        <div className="card stat"><span className="muted">已卖出</span><b>{stock.sold} 包</b><small className="muted">{series.pack_limit != null ? `活动限量 ${series.pack_limit} 包` : "未设活动限量"}</small></div>
        <div className="card stat"><span className="muted">R 以上还够开约</span><b className={stock.r_plus_packs != null && stock.r_plus_packs < stock.max_packs ? "danger-text" : ""}>{stock.r_plus_packs ?? "—"} 包</b><small className="muted">之后第 {series.pack_size} 张保底 R 无法兑现</small></div>
      </div>
      {warn.length > 0 && (
        <div className="alert warn">
          <b>快发完：</b>
          {warn.map((t) => <span key={t.rarity} style={{ marginRight: 12 }}><span className={`rarity-pill r-${t.rarity.toLowerCase()}`}>{t.rarity}</span> {t.out ? "已发完" : `剩 ${t.left} / ${t.supply} 张`}</span>)}
          {warn.some((t) => t.rarity === "SSR" || t.rarity === "UR") && <div className="muted" style={{ marginTop: 4 }}>SSR、UR 都发完后，保底包会暂停。可以在下方给卡款加量。</div>}
        </div>
      )}
      <div className="table-wrap">
        <table className="odds-table">
          <thead><tr><th>等级</th><th>剩余 / 限量</th><th>状态</th></tr></thead>
          <tbody>
            {stock.tiers.filter((t) => t.supply > 0).map((t) => (
              <tr key={t.rarity}>
                <td><span className={`rarity-pill r-${t.rarity.toLowerCase()}`}>{t.rarity}</span> {RARITY_LABEL[t.rarity]}</td>
                <td>{t.left} / {t.supply}<div className="mini-bar"><i style={{ width: `${Math.min(100, (t.left / Math.max(1, t.supply)) * 100)}%` }} /></div></td>
                <td>{t.out ? <span className="danger-text">已发完</span> : t.low ? <span className="danger-text">告急（不到一成）</span> : <span className="muted">充足</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted" style={{ margin: 0 }}>「R 以上还够开约几包」按当前概率的平均出卡数估算，实际会有些出入。</p>
    </section>
  );
}

// ── 星星商店上架管理（0079）：只能上架 N / R ──────────────────────
interface StarOffer { id: string; card_id: string; title: string; rarity: CardRarity; code: string; series_title: string; price: number; status: "on_sale" | "off_sale"; per_user_limit: number | null; sold_count: number; version: number; remaining: number; active: boolean }
interface StarAdmin {
  offers: StarOffer[];
  candidates: { id: string; title: string; rarity: CardRarity; code: string; series_title: string; remaining: number }[];
  totals: { outstanding: number; issued: number; spent_craft: number; spent_shop: number; crafted: number; holders: number } | null;
}

function StarShopAdmin() {
  const [d, setD] = useState<StarAdmin | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [cardId, setCardId] = useState("");
  const [price, setPrice] = useState("30");
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setD((await api<StarAdmin>("GET", "/admin/cards/star-offers")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, text: string) => {
    setBusy(true);
    try { await fn(); setMsg({ kind: "ok", text }); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  };
  if (!d) return <section className="card"><p className="muted">{msg?.text ?? "正在加载星星商店…"}</p></section>;
  const listed = new Set(d.offers.filter((o) => o.status === "on_sale").map((o) => o.card_id));
  const t = d.totals;
  return (
    <section className="card stack">
      <h2 style={{ margin: 0 }}>星星商店（纸星星兑换票根）</h2>
      <p className="muted" style={{ margin: 0 }}>上架官方票根让会员用纸星星兑换，每次兑换发出一张新编号（占用该款限量）。只能上架 N、R；SR 以上只能抽卡获得。</p>
      {t && <p className="muted" style={{ margin: 0 }}>全站已发出 {t.issued} ⭐，会员手上还有 {t.outstanding} ⭐（{t.holders} 人）· 合成消耗 {t.spent_craft} ⭐（{t.crafted} 张）· 商店消耗 {t.spent_shop} ⭐</p>}
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      <form className="row" onSubmit={(e) => {
        e.preventDefault();
        if (!cardId) return;
        void run(() => api("POST", "/admin/cards/star-offers", { card_id: cardId, price: Math.max(1, Math.floor(Number(price) || 0)), per_user_limit: limit ? Math.max(1, Math.floor(Number(limit))) : null }), "已上架到星星商店");
      }}>
        <select value={cardId} onChange={(e) => setCardId(e.target.value)} aria-label="选择票根">
          <option value="">选择要上架的票根…</option>
          {d.candidates.filter((c) => !listed.has(c.id)).map((c) => <option key={c.id} value={c.id}>{c.series_title} · {c.rarity} {c.code} 「{c.title}」（剩 {c.remaining}）</option>)}
        </select>
        <label>价格 <input type="number" min={1} max={100000} value={price} onChange={(e) => setPrice(e.target.value)} style={{ width: 80 }} /> ⭐</label>
        <label>每人限换 <input type="number" min={1} max={1000} value={limit} onChange={(e) => setLimit(e.target.value)} placeholder="不限" style={{ width: 70 }} /></label>
        <button className="btn primary" disabled={busy || !cardId}>上架</button>
      </form>
      {d.offers.length === 0 ? <p className="muted">还没有上架的票根。</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>票根</th><th>价格</th><th>每人限换</th><th>已兑换</th><th>剩余限量</th><th>状态</th><th /></tr></thead>
            <tbody>
              {d.offers.map((o) => (
                <tr key={o.id}>
                  <td><span className={`rarity-pill r-${o.rarity.toLowerCase()}`}>{o.rarity}</span> {o.series_title} {o.code}「{o.title}」</td>
                  <td>{o.price} ⭐</td>
                  <td>{o.per_user_limit ?? "不限"}</td>
                  <td>{o.sold_count}</td>
                  <td>{o.remaining}{!o.active && <small className="muted">（卡款已暂停）</small>}</td>
                  <td>{o.status === "on_sale" ? "上架中" : "已下架"}</td>
                  <td className="row" style={{ gap: 6 }}>
                    <button className="btn small" disabled={busy} onClick={() => {
                      const v = window.prompt(`「${o.title}」新价格（纸星星）`, String(o.price));
                      const n = Math.floor(Number(v));
                      if (v && n >= 1) void run(() => api("PATCH", `/admin/cards/star-offers/${o.id}`, { version: o.version, price: n }), "已改价");
                    }}>改价</button>
                    <button className="btn small" disabled={busy} onClick={() => void run(() => api("PATCH", `/admin/cards/star-offers/${o.id}`, { version: o.version, status: o.status === "on_sale" ? "off_sale" : "on_sale" }), o.status === "on_sale" ? "已下架" : "已重新上架")}>
                      {o.status === "on_sale" ? "下架" : "重新上架"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
