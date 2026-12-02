import { useCallback, useEffect, useState } from "react";
import { QuizBanner } from "../components/QuizBanner";
import { createPortal } from "react-dom";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api, errorText, idemKey } from "../api";
import { useSession } from "../session";
import { BottomSheet } from "../components/Sheet";
import { CardsPromo } from "../components/CardsPromo";
import { ShareToChatButton } from "../chat/entry";

export interface Reward {
  id: string;
  title: string;
  description: string;
  category: string;
  category_label: string;
  cost: number;
  stock_total: number | null;
  stock_left: number | null;
  per_user_limit: number;
  sale_ends_at: string | null;
  cover_url: string | null;
  preview_urls: string[];
  pack_name: string | null;
  pack_size: number | null;
  sticker_count: number;
  creator?: { name: string; profile_id: string | null } | null;
  version: number;
  my_count?: number;
  gift_points?: number | null;
  /** 组合包商品：只和该弹卡包一起卖 */
  list_cost?: number | null;
  bundle?: { series_id: string; series_title: string; cost: number; unlocked_cost?: number; sale_starts_at: string | null; preview: boolean; on_sale: boolean } | null;
}
const bjTime = (s: string) => new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).replace(/\//, "月").replace(/ /, "日 ");
const comboName = (b: NonNullable<Reward["bundle"]>) => b.series_title.replace(/^WKKW\s*/, "");
interface Earn { key: string; title: string; text: string; link: string | null }
type CampaignGift = Pick<Reward, "id" | "title" | "sticker_count" | "pack_name" | "pack_size">;
type StickerAccess = Pick<CampaignGift, "id" | "title" | "pack_name" | "pack_size"> & { campaignGift?: boolean; downloadable: boolean };
interface Mall { enabled: boolean; logged_in: boolean; balance: number | null; items: Reward[]; earn: Earn[]; spend?: Earn[]; my_gifts?: CampaignGift[] }
export interface Redemption {
  id: string;
  reward_id: string;
  title: string;
  cost: number;
  code: string;
  status: "issued" | "fulfilled" | "revoked";
  fulfilled_at: string | null;
  fulfill_method: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  refunded: boolean;
  download_count: number;
  created_at: string;
  downloadable: boolean;
  pack_name: string | null;
  pack_size: number | null;
  sticker_count: number;
  category_label: string | null;
  cover_url: string | null;
  preview_urls: string[];
}

export const REDEEM_STATUS: Record<Redemption["status"], string> = { issued: "待核销", fulfilled: "已核销", revoked: "已作废" };
export const fmtSize = (n: number | null) => (n == null ? "" : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fmtTime = (s: string) => new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const inWeChat = () => /MicroMessenger/i.test(navigator.userAgent);

/** 预览大图：左右切换，点背景关闭 */
function Lightbox({ urls, start, onClose, allowSave = false }: { urls: string[]; start: number; onClose: () => void; allowSave?: boolean }) {
  const [i, setI] = useState(start);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight") setI((x) => (x + 1) % urls.length);
      if (e.key === "ArrowLeft") setI((x) => (x - 1 + urls.length) % urls.length);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [urls.length, onClose]);
  return createPortal(
    <div className="lightbox" role="dialog" aria-label="预览" onClick={(e) => { e.stopPropagation(); onClose(); }}>
      <img src={urls[i]} alt={`${allowSave ? "表情" : "预览"} ${i + 1}`} onClick={(e) => e.stopPropagation()} onContextMenu={allowSave ? undefined : (e) => e.preventDefault()} draggable={allowSave} />
      {urls.length > 1 && (
        <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
          <button className="btn small" onClick={() => setI((i - 1 + urls.length) % urls.length)} aria-label="上一张">‹</button>
          <span>{i + 1} / {urls.length}</span>
          <button className="btn small" onClick={() => setI((i + 1) % urls.length)} aria-label="下一张">›</button>
        </div>
      )}
    </div>,
    document.body,
  );
}

export function PreviewGrid({ urls }: { urls: string[] }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!urls.length) return <p className="muted">暂无预览图</p>;
  return (
    <>
      <div className="reward-previews">
        {urls.map((u, i) => (
          <button key={u} onClick={() => setOpen(i)} aria-label={`查看预览 ${i + 1}`}>
            <img src={u} alt="" loading="lazy" decoding="async" draggable={false} onContextMenu={(e) => e.preventDefault()} />
          </button>
        ))}
      </div>
      {open != null && <Lightbox urls={urls} start={open} onClose={() => setOpen(null)} />}
    </>
  );
}

const stickerAccessPath = (r: StickerAccess) => `/me/${r.campaignGift ? "campaign-gifts" : "redemptions"}/${r.id}`;

function DownloadButton({ r, className = "btn small primary" }: { r: StickerAccess; className?: string }) {
  if (!r.downloadable) return null;
  return (
    <a className={className} href={`/api/v1${stickerAccessPath(r)}/download`} download={r.pack_name ?? undefined} onClick={(e) => {
      if (inWeChat()) {
        e.preventDefault();
        alert("微信内无法直接下载文件。请点右上角「…」选择「在浏览器打开」，再到“我的兑换”下载。");
      }
    }}>
      下载{r.pack_size ? `（${fmtSize(r.pack_size)}）` : ""}
    </a>
  );
}

/** 积分商城：/rewards（商城）与 /rewards?tab=mine（我的兑换） */
export function RewardsPage() {
  const { me } = useSession();
  const nav = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "mine" ? "mine" : "shop";
  const [mall, setMall] = useState<Mall | null>(null);
  const [mine, setMine] = useState<Redemption[] | null>(null);
  const [detail, setDetail] = useState<Reward | null>(null);
  const [view, setView] = useState<Redemption | null>(null);
  const [stickers, setStickers] = useState<StickerAccess | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [code, setCode] = useState("");
  const [claiming, setClaiming] = useState(false);

  const load = useCallback(async () => {
    try {
      setMall((await api<Mall>("GET", "/rewards")).data);
      if (me) setMine((await api<Redemption[]>("GET", "/me/redemptions")).data);
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }, [me]);
  useEffect(() => { void load(); }, [load]);

  // 商品链接：/rewards?item=<商品编号> 打开即显示该商品详情；打开 / 关闭详情时同步网址，方便复制分享
  const itemId = params.get("item");
  useEffect(() => {
    if (!mall || !itemId) return;
    const hit = mall.items.find((x) => x.id === itemId);
    if (hit) setDetail((cur) => (cur?.id === hit.id ? cur : hit));
    else {
      setMsg({ kind: "error", text: "这个商品已下架或不存在，看看其他的吧" });
      setParams((p) => { p.delete("item"); return p; }, { replace: true });
    }
  }, [mall, itemId, setParams]);
  const openDetail = (r: Reward) => {
    setDetail(r);
    setParams((p) => { p.set("item", r.id); p.delete("tab"); return p; }, { replace: true });
  };
  const closeDetail = () => {
    setDetail(null);
    setParams((p) => { p.delete("item"); return p; }, { replace: true });
  };

  const claim = async () => {
    if (!me) return nav("/login", { state: { from: "/rewards" } });
    if (!code.trim() || claiming) return;
    setClaiming(true);
    try {
      const r = await api<{ campaign: { title: string }; credited: number; gift?: CampaignGift | null }>("POST", "/campaigns/claim", { code });
      const gift = r.data.gift;
      setMsg({ kind: "ok", text: gift ? `已领取 ${gift.sticker_count} 张表情和 ${r.data.credited} 积分` : `已领取「${r.data.campaign.title}」+${r.data.credited} 积分` });
      setCode("");
      if (gift) {
        setDetail(null);
        setParams({ tab: "mine" });
        setStickers({ ...gift, campaignGift: true, downloadable: !!gift.pack_name });
      }
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setClaiming(false); }
  };

  const balance = mall?.balance ?? 0;
  const gifts = mall?.my_gifts ?? [];
  const myCount = (mine?.length ?? 0) + gifts.length;
  return (
    <div className="stack rewards-page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>积分商城</h1>
        <div className="row">
          <button className={`btn small ${tab === "shop" ? "primary" : ""}`} onClick={() => setParams({})}>兑换</button>
          <button className={`btn small ${tab === "mine" ? "primary" : ""}`} onClick={() => (me ? setParams({ tab: "mine" }) : nav("/login", { state: { from: "/rewards?tab=mine" } }))}>我的兑换{myCount > 0 ? ` · ${myCount}` : ""}</button>
        </div>
      </div>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      {tab === "shop" && <QuizBanner />}

      <section className="card reward-wallet">
        <div className="stat">
          <span className="muted">我的积分</span>
          <b>{me ? balance : "—"}</b>
          {me ? <Link to="/me/points" className="muted" style={{ fontSize: 13 }}>积分明细 ›</Link> : <Link to="/login" state={{ from: "/rewards" }}>登录查看积分</Link>}
        </div>
        <form className="reward-claim" onSubmit={(e) => { e.preventDefault(); void claim(); }}>
          <label htmlFor="cp-code" className="muted" style={{ fontSize: 13 }}>活动口令 / 兑换码</label>
          <div className="row" style={{ flexWrap: "nowrap" }}>
            <input id="cp-code" value={code} maxLength={32} placeholder="输入兑换码领取奖励" onChange={(e) => setCode(e.target.value)} autoComplete="off" />
            <button className="btn primary" disabled={!code.trim() || claiming}>领取</button>
          </div>
        </form>
      </section>

      {tab === "shop" ? (
        <>
          <CardsPromo />
          {mall && mall.earn.length > 0 && (
            <section className="card">
              <h2>怎么赚积分</h2>
              <ul className="earn-list">
                {mall.earn.map((e) => (
                  <li key={e.key}>
                    <b>{e.title}</b>
                    <span className="muted">{e.text}</span>
                    {e.link && <Link className="btn small" to={e.link}>去{e.key === "checkin" ? "签到" : e.key === "fanwork" ? "投稿" : e.key === "invite" ? "邀请" : e.key === "novel_read" || e.key === "novel_comment" ? "读小说" : "看看"}</Link>}
                  </li>
                ))}
              </ul>
              <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>积分只能通过参与平台任务获得，不能购买或转让，也不会过期。</p>
            </section>
          )}
          {mall && mall.spend && mall.spend.length > 0 && (
            <section className="card">
              <h2>积分还能这样用</h2>
              <ul className="earn-list">
                {mall.spend.map((e) => (
                  <li key={e.key}>
                    <b>{e.title}</b>
                    <span className="muted">{e.text}</span>
                    {e.link && <Link className="btn small" to={e.link}>看看</Link>}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!mall ? <p className="muted">正在加载…</p> : !mall.enabled ? (
            <div className="empty"><h2>积分商城暂未开放</h2><p className="muted">积分会一直保留，开放后即可兑换。</p></div>
          ) : mall.items.length === 0 ? (
            <div className="empty"><h2>商品准备中</h2><p className="muted">官方表情包正在制作，先攒积分吧。</p></div>
          ) : (
            <div className="reward-grid">
              {mall.items.map((r) => {
                const soldOut = r.stock_left === 0;
                const redeemed = (r.my_count ?? 0) > 0;
                const limited = (r.my_count ?? 0) >= r.per_user_limit;
                return (
                  <button key={r.id} className="reward-card" onClick={() => openDetail(r)}>
                    <span className="reward-cover">
                      {r.cover_url ? <img src={r.cover_url} alt="" loading="lazy" decoding="async" draggable={false} /> : <span className="reward-cover-empty">{r.category_label}</span>}
                      <span className="tag">{r.bundle ? "组合包" : r.category_label}</span>
                      {r.bundle?.preview && <span className="reward-flag preview">预告</span>}
                      {soldOut && !redeemed && <span className="reward-flag">已兑完</span>}
                      {redeemed && <span className="reward-flag">已兑换</span>}
                    </span>
                    <span className="reward-body">
                      <b className="ellipsis">{r.bundle ? `${r.title} ＋ ${comboName(r.bundle)}卡包` : r.title}</b>
                      {r.bundle ? <>
                        <span className="reward-price">{r.bundle.cost}<small> 积分 / 组</small></span>
                        <small className="muted">{r.bundle.preview && r.bundle.sale_starts_at ? `${bjTime(r.bundle.sale_starts_at)} 开售` : limited ? `已解锁 · 卡包 ${r.bundle.unlocked_cost ?? r.bundle.cost} 积分/包` : "表情 ＋ 卡包 1 包 · 买后解锁卡包"}</small>
                      </> : <>
                      <span className="reward-price">{r.gift_points == null ? (r.list_cost ? <span className="sale-price"><s>{r.list_cost}</s><em className="sale-badge">特价</em>{r.cost}<small> 积分</small></span> : <>{r.cost}<small> 积分</small></>) : <>兑换码领取 <small>另赠 {r.gift_points} 积分</small></>}</span>
                      <small className="muted">{r.stock_left == null ? "不限量" : `剩余 ${r.stock_left}`} · 每人限 {r.per_user_limit}</small>
                      </>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <section className="stack">
          {gifts.map((gift) => (
            <article className="card stack" key={gift.id}>
              <div className="row"><b>{gift.title}</b><span className="tag">兑换码已领取</span></div>
              <div className="row">
                <button className="btn small primary" onClick={() => setStickers({ ...gift, campaignGift: true, downloadable: !!gift.pack_name })}>查看表情（{gift.sticker_count} 张）</button>
                <DownloadButton r={{ ...gift, campaignGift: true, downloadable: !!gift.pack_name }} className="btn small" />
              </div>
            </article>
          ))}
          {!mine ? <p className="muted">正在加载…</p> : myCount === 0 ? (
            <div className="empty"><p>还没有兑换记录。</p><button className="btn" onClick={() => setParams({})}>去兑换</button></div>
          ) : (
            mine.map((r) => (
              <article key={r.id} className={`card redemption ${r.status}`}>
                <button className="redemption-cover" onClick={() => setView(r)} aria-label="预览">
                  {r.cover_url ? <img src={r.cover_url} alt="" loading="lazy" decoding="async" /> : <span>{r.category_label}</span>}
                </button>
                <div className="redemption-body">
                  <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
                    <b className="ellipsis">{r.title}</b>
                    <span className={`tag ${r.status === "issued" ? "accent" : r.status === "revoked" ? "warn" : ""}`}>{REDEEM_STATUS[r.status]}</span>
                  </div>
                  <div className="redemption-code">
                    核销码 <span className="mono">{r.code}</span>
                    <button className="btn small ghost" onClick={() => { void navigator.clipboard?.writeText(r.code); setMsg({ kind: "ok", text: "核销码已复制" }); }}>复制</button>
                  </div>
                  <small className="muted">
                    {fmtTime(r.created_at)} 兑换 · -{r.cost} 积分
                    {r.status === "fulfilled" && r.fulfilled_at && ` · ${fmtTime(r.fulfilled_at)} ${r.fulfill_method === "download" ? "下载核销" : "人工核销"}`}
                    {r.status === "revoked" && ` · 已作废${r.refunded ? "，积分已退回" : ""}${r.revoke_reason ? `（${r.revoke_reason}）` : ""}`}
                  </small>
                  <div className="row">
                    {r.sticker_count > 0 ? (
                      <>
                        <button className="btn small primary" onClick={() => setStickers(r)}>查看表情（{r.sticker_count} 张）</button>
                        <DownloadButton r={r} className="btn small" />
                      </>
                    ) : (
                      <>
                        <button className="btn small" onClick={() => setView(r)}>预览</button>
                        <DownloadButton r={r} />
                      </>
                    )}
                  </div>
                </div>
              </article>
            ))
          )}
          <p className="muted" style={{ fontSize: 13 }}>第一次打开表情或下载即自动核销，之后可以随时再看、再下载（下载每小时最多 30 次）。微信表情不用下载压缩包：点「查看表情」长按就能保存。</p>
        </section>
      )}

      {detail?.gift_points != null && (
        <BottomSheet label={detail.title} onClose={closeDetail} head={<div className="sheet-head"><b>{detail.title}</b><button className="btn small ghost" onClick={closeDetail}>关闭</button></div>}>
          <div className="sheet-scroll stack">
            <p>凭兑换码领取 {detail.sticker_count} 张动图，另赠 {detail.gift_points} 积分。每个账号限领一次。</p>
            <p><b>兑换码提示</b>　{detail.description}</p>
            <button className="btn primary" onClick={() => {
              if (detail.my_count) {
                setDetail(null);
                setParams({ tab: "mine" });
              } else {
                closeDetail();
                requestAnimationFrame(() => document.getElementById("cp-code")?.focus());
              }
            }}>{detail.my_count ? "查看我的兑换" : "输入兑换码"}</button>
          </div>
        </BottomSheet>
      )}
      {detail && detail.gift_points == null && (
        <RewardSheet
          reward={detail}
          balance={me ? balance : null}
          onClose={closeDetail}
          onDone={async (r) => {
            setDetail(null);
            setMsg({ kind: "ok", text: r.sticker_count > 0 ? `兑换成功！核销码 ${r.code}` : `兑换成功！核销码 ${r.code}，可以下载了` });
            setParams({ tab: "mine" });
            await load();
            if (r.sticker_count > 0) setStickers(r);
          }}
        />
      )}
      {stickers && <StickerSheet r={stickers} onClose={() => { setStickers(null); void load(); }} />}
      {view && (
        <BottomSheet label="预览" className="tall" onClose={() => setView(null)} head={<div className="sheet-head"><b className="ellipsis">{view.title}</b><button className="btn small ghost" onClick={() => setView(null)}>关闭</button></div>}>
          <div className="sheet-scroll stack">
            <PreviewGrid urls={view.preview_urls} />
            <div className="row"><DownloadButton r={view} className="btn primary" /></div>
          </div>
        </BottomSheet>
      )}
    </div>
  );
}

/** 商品详情：预览、规则、确认兑换（显示扣分后余额，按页面看到的价格版本提交） */
function RewardSheet({ reward: r, balance, onClose, onDone }: { reward: Reward; balance: number | null; onClose: () => void; onDone: (r: Redemption) => void }) {
  const nav = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [key] = useState(idemKey); // 同一次确认重复点击不会重复扣分
  const soldOut = r.stock_left === 0;
                const redeemed = (r.my_count ?? 0) > 0;
  const limited = (r.my_count ?? 0) >= r.per_user_limit;
  const short = balance != null && balance < r.cost;
  const link = `${window.location.origin}/rewards?item=${r.id}`;
  const [copied, setCopied] = useState(false);
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      window.prompt("复制这个链接", link);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };
  const redeem = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await api<{ redemption: Redemption }>("POST", `/rewards/${r.id}/redemptions`, { version: r.version, cost: r.cost, idempotency_key: key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) });
      onDone(res.data.redemption);
    } catch (e) {
      setErr(errorText(e));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <BottomSheet label={r.title} className="tall" onClose={onClose} head={<div className="sheet-head"><b className="ellipsis">{r.title}</b><div className="row" style={{ gap: 6, flexWrap: "nowrap" }}><button className="btn small ghost" onClick={copyLink}>{copied ? "已复制" : "复制链接"}</button><button className="btn small ghost" onClick={onClose}>关闭</button></div></div>}>
      <div className="sheet-scroll stack">
        {r.sticker_count > 0 ? (
          <div className="sticker-preview">
            {r.cover_url && <img className="sticker-banner" src={r.cover_url} alt="" draggable={false} onContextMenu={(e) => e.preventDefault()} />}
            {r.preview_urls.length > 0 && (
              <div className="sticker-icons">
                {r.preview_urls.map((u) => <img key={u} src={u} alt="" loading="lazy" draggable={false} onContextMenu={(e) => e.preventDefault()} />)}
              </div>
            )}
          </div>
        ) : (
          <PreviewGrid urls={r.preview_urls.length ? r.preview_urls : r.cover_url ? [r.cover_url] : []} />
        )}
          {r.creator && <p className="muted" style={{ margin: 0 }}>作者：{r.creator.profile_id ? <Link to={`/u/${r.creator.profile_id}`}>{r.creator.name}</Link> : r.creator.name}</p>}
        {r.description && <p style={{ whiteSpace: "pre-wrap", margin: 0 }}>{r.description}</p>}
        {r.bundle && (
          <div className="alert bundle-note">
            <b>组合包：本套表情 ＋ {comboName(r.bundle)}票根卡包 1 包 = {r.bundle.cost} 积分</b>
            <p>本弹表情维持 {r.bundle.cost} 积分，只以组合包出售：表情 ＋ 卡包 1 包。买过组合包才会解锁{comboName(r.bundle)}卡包，之后卡包可用 {r.bundle.unlocked_cost ?? r.bundle.cost} 积分单买，不限数量。{r.bundle.preview && r.bundle.sale_starts_at ? `${bjTime(r.bundle.sale_starts_at)}（北京时间）开售。` : ""}</p>
          </div>
        )}
        <ul className="reward-facts">
          <li><span>类型</span><b>{r.category_label}</b></li>
          <li><span>所需积分</span><b>{r.bundle ? `${r.bundle.cost}（含卡包）` : r.list_cost ? <span className="sale-price"><s>{r.list_cost}</s><em className="sale-badge">特价</em>{r.cost}</span> : r.cost}</b></li>
          <li><span>库存</span><b>{r.stock_left == null ? "不限量" : `剩余 ${r.stock_left}`}</b></li>
          <li><span>每人限兑</span><b>{r.per_user_limit} 次{r.my_count ? `（已兑 ${r.my_count}）` : ""}</b></li>
          {r.sticker_count > 0 && <li><span>表情</span><b>{r.sticker_count} 张</b></li>}
          {r.pack_size != null && <li><span>压缩包</span><b>{fmtSize(r.pack_size)}</b></li>}
          {r.sale_ends_at && <li><span>兑换截止</span><b>{new Date(r.sale_ends_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</b></li>}
        </ul>
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          {r.sticker_count > 0 ? "兑换后在“我的兑换”打开表情，长按就能保存，可添加到微信、QQ、抖音私信表情，不用下载压缩包。" : ""}
          虚拟商品，兑换后不退换。兑换成功即生成核销码，第一次{r.sticker_count > 0 ? "打开表情或" : ""}下载即视为核销。仅限个人使用，请勿转售或二次分发。
        </p>
        {err && <div className="alert error" role="alert">{err}</div>}
        {balance != null && <ShareToChatButton share={{ type: "reward", id: r.id, title: r.title }} className="btn small ghost" label="分享给好友" />}
      </div>
      <div className="reward-action">
        {r.bundle ? (
          r.bundle.preview && r.bundle.sale_starts_at
            ? <button className="btn block" onClick={() => nav(`/cards?s=${r.bundle!.series_id}`)}>{bjTime(r.bundle.sale_starts_at)} 开售 · 先看{comboName(r.bundle)}票根</button>
            : <button className="btn primary block" onClick={() => nav(`/cards?s=${r.bundle!.series_id}`)}>{limited ? "再买一组组合包" : `购买组合包 · ${r.bundle.cost} 积分`}</button>
        ) : balance == null ? (
          <button className="btn primary block" onClick={() => nav("/login", { state: { from: `/rewards?item=${r.id}` } })}>登录后兑换</button>
        ) : soldOut ? (
          <button className="btn block" disabled>已兑完</button>
        ) : limited ? (
          <button className="btn block" disabled>已达每人兑换上限</button>
        ) : short ? (
          <button className="btn block" disabled>积分不足（还差 {r.cost - balance}）</button>
        ) : !confirm ? (
          <button className="btn primary block" onClick={() => setConfirm(true)}>{r.cost} 积分兑换</button>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            <div className="muted" style={{ fontSize: 14 }}>确认用 <b style={{ color: "var(--text)" }}>{r.cost}</b> 积分兑换「{r.title}」？兑换后剩余 {balance - r.cost} 积分。</div>
            <div className="row" style={{ flexWrap: "nowrap" }}>
              <button className="btn ghost" style={{ flex: 1 }} onClick={() => setConfirm(false)} disabled={busy}>再想想</button>
              <button className="btn primary" style={{ flex: 2 }} onClick={redeem} disabled={busy}>{busy ? "正在兑换…" : "确认兑换"}</button>
            </div>
          </div>
        )}
      </div>
    </BottomSheet>
  );
}

const isMobile = () => /Android|iPhone|iPad|iPod|HarmonyOS/i.test(navigator.userAgent);
const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent);

/**
 * 表情页：逐张显示原图（签名网址，长按可保存 / 发送），按所在环境给出添加到微信表情的步骤；
 * 手机浏览器支持系统分享时提供「全部存到相册」（微信内置浏览器不支持，改为长按）。
 */
function StickerSheet({ r, onClose }: { r: StickerAccess; onClose: () => void }) {
  const [list, setList] = useState<{ n: number; url: string }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [files, setFiles] = useState<File[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const wx = inWeChat();
  const mobile = isMobile();
  const shareable = !wx && mobile && typeof navigator.canShare === "function";

  const path = stickerAccessPath(r);
  useEffect(() => {
    let alive = true;
    api<{ stickers: { n: number; url: string }[] }>("GET", `${path}/stickers`)
      .then(async (res) => {
        if (!alive) return;
        setList(res.data.stickers);
        // 先把图片取好：iOS 要求分享在点击当下立即调用，不能点了才下载
        if (!shareable) return;
        const fs = await Promise.all(
          res.data.stickers.map(async (s, i) => {
            const b = await (await fetch(s.url)).blob();
            return new File([b], `wkkw-${String(i + 1).padStart(2, "0")}.${b.type === "image/gif" ? "gif" : "png"}`, { type: b.type || "image/png" });
          }),
        ).catch(() => []);
        // 不支持分享图片的浏览器：空数组 = 不显示「全部存到相册」，只用长按
        if (alive) setFiles(fs.length && navigator.canShare?.({ files: fs }) ? fs : []);
      })
      .catch((e) => alive && setErr(errorText(e)));
    return () => { alive = false; };
  }, [path, shareable]);

  const saveAll = async () => {
    if (!files) return;
    setSaving(true);
    try {
      await navigator.share({ files });
      setNote(isIOS() ? `选「存储 ${files.length} 张图像」即可存到相册。` : "在分享菜单里选择保存到相册 / 图库。");
    } catch (e) {
      if ((e as Error).name !== "AbortError") setNote("这个浏览器不能一次保存全部，请长按每张图片保存。");
    } finally {
      setSaving(false);
    }
  };

  const urls = list?.map((s) => s.url) ?? [];
  return (
    <BottomSheet label="查看表情" className="tall" onClose={onClose} head={<div className="sheet-head"><b className="ellipsis">{r.title}</b><button className="btn small ghost" onClick={onClose}>关闭</button></div>}>
      <div className="sheet-scroll stack">
        <div className="sticker-guide">
          {wx ? (
            <>
              <b>添加到微信表情</b>
              <ol>
                <li>长按下面任意一张表情 →「发送给朋友」→ 选「文件传输助手」；</li>
                <li>到文件传输助手的聊天里点开这张图，长按 →「添加到表情」。</li>
              </ol>
              <small className="muted">也可以长按 →「保存图片」存到相册，之后在聊天框点「表情」→「♡」→「＋」从相册添加。</small>
            </>
          ) : mobile ? (
            <>
              <b>添加到微信表情</b>
              <ol>
                <li>{shareable && files?.length !== 0 ? "点下面「全部存到相册」，或长按单张保存；" : "长按每张表情 →「保存图片」/「添加到照片」；"}</li>
                <li>打开微信任意聊天 → 点「表情」→「♡」→「＋」→ 从相册选这些图片。</li>
              </ol>
            </>
          ) : (
            <>
              <b>添加到电脑微信</b>
              <ol>
                <li>下载压缩包并解压（或在图片上右键 →「图片另存为」）；</li>
                <li>把图片拖进任意聊天窗口发送（例如发给「文件传输助手」），右键这张图 →「添加到表情」。</li>
              </ol>
              <small className="muted">用手机打开本页更方便：长按就能保存。</small>
            </>
          )}
        </div>
        <details className="sticker-guide">
          <summary><b>QQ、抖音私信怎么加</b></summary>
          <p style={{ margin: "6px 0 2px" }}><b>QQ</b></p>
          <ol>
            <li>先长按表情保存到相册，在 QQ 聊天框点「表情」→「♡」→「＋」从相册添加；</li>
            <li>或把图片发给「我的电脑」/好友，长按聊天里的图 →「添加到表情」。</li>
          </ol>
          <p style={{ margin: "6px 0 2px" }}><b>抖音私信</b></p>
          <ol>
            <li>先保存到相册，在私信里把图片发给好友（或自己的群聊）；</li>
            <li>长按聊天里的这张图 →「添加到表情」，之后在表情面板「♡」里直接用。</li>
          </ol>
          <small className="muted">各 App 版本不同，按钮名称可能略有差别。</small>
        </details>
        {err && <div className="alert error" role="alert">{err}</div>}
        {note && <div className="alert ok" role="status">{note}</div>}
        {!list && !err && <p className="muted">正在加载表情…</p>}
        {list && (
          <div className="sticker-grid">
            {list.map((s, i) => (
              // 不用 <button> 包图片：部分手机浏览器在按钮里长按不弹出「保存图片」
              <span key={s.n} className="sticker-cell">
                <img src={s.url} alt={`表情 ${i + 1}`} decoding="async" onClick={() => setOpen(i)} />
              </span>
            ))}
          </div>
        )}
      </div>
      {((shareable && files?.length !== 0) || !mobile) && (
        <div className="reward-action row" style={{ flexWrap: "nowrap" }}>
          {shareable && files?.length !== 0 && (
            <button className="btn primary block" disabled={!files || saving} onClick={saveAll}>{files ? (saving ? "正在打开…" : `全部存到相册（${files.length} 张）`) : "正在准备图片…"}</button>
          )}
          {!mobile && <DownloadButton r={r} className="btn primary" />}
        </div>
      )}
      {open != null && <Lightbox urls={urls} start={open} onClose={() => setOpen(null)} allowSave />}
    </BottomSheet>
  );
}
