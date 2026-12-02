import { PollStrip } from "./polls";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useLocation } from "react-router";
import { api, errorText, idemKey } from "../api";
import { useSession } from "../session";
import { EmailVerifyDialog, isEmailVerificationError, needsEmailVerification, type GatedAction } from "../components/EmailVerifyDialog";
import { RARITIES, RARITY_LABEL, RARITY_RANK, TRANSFER_DAILY_MAX, type CardRarity } from "../../shared/cards";
import "../cards.css";

// ── 类型 ───────────────────────────────────────────────────────
export interface CatalogCard {
  id: string; code: string; rarity: CardRarity; title: string; episode: string;
  supply: number; issued: number; remaining: number; dismantled: number; teaser_url: string;
  quote: string | null; story: string | null; art_url: string | null; owned_count: number; active?: boolean;
}
export interface Catalog {
  series: { id: string; title: string; subtitle: string; status: string; pack_cost: number; pack_size: number; pity_every: number; version: number; sold_out: boolean; daily_user_limit?: number | null; high_tier_left?: number; pity_available?: boolean; preview?: boolean; sale_starts_at?: string | null };
  series_list?: { id: string; title: string; subtitle: string; status: string; preview?: boolean; sale_starts_at?: string | null }[];
  bundle?: Bundle | null;
  odds: Record<CardRarity, number>;
  dismantle_points: Record<CardRarity, number>;
  craft?: Record<"N" | "R", { cards: number; stars: number }>;
  stars?: number | null;
  transfer_daily_max: number;
  logged_in: boolean;
  balance: number | null;
  pity: { packs_since_ssr: number; next_is_pity: boolean; available?: boolean } | null;
  cards: CatalogCard[];
}
export interface TicketCopy {
  id: string; card_id: string; code: string; serial: number; supply: number; rarity: CardRarity; title: string; episode: string;
  quote: string | null; story: string | null; art_url: string; teaser_url: string; obtained_via: string; obtained_at: string | null; dismantle_points: number; is_new?: boolean;
  gift_from?: { login_name: string; name: string; profile_id: string | null; message: string } | null;
  listed_trade?: string | null;
  source?: string;
}
interface BundleSticker { id: string; title: string; version: number; sticker_count: number; cover_url: string | null }
/** 组合包：卡包只和一套表情一起卖；第一次固定搭配 first，解锁后从 options 任选（只列还没兑换过的） */
interface Bundle { first: BundleSticker | null; unlocked: boolean; options: BundleSticker[]; left: number; unlocked_cost?: number }

/** 北京时间「11月29日 21:00」 */
/** 部分国产浏览器精简了时区数据，带 timeZone 会抛 RangeError：退回本机时间，不让整页崩 */
const safeLocale = (d: Date, opt: Intl.DateTimeFormatOptions, date = false) => {
  try { return date ? d.toLocaleDateString("zh-CN", opt) : d.toLocaleString("zh-CN", opt); }
  catch { const { timeZone: _tz, ...rest } = opt; try { return date ? d.toLocaleDateString("zh-CN", rest) : d.toLocaleString("zh-CN", rest); } catch { return d.toISOString().slice(0, 16).replace("T", " "); } }
};
export const fmtBjTime = (s: string) => safeLocale(new Date(s), { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).replace(/\//, "月").replace(/ /, "日 ");
/** 倒计时：到点回调一次 */
export function useCountdown(target: string | null | undefined, onZero?: () => void) {
  const [now, setNow] = useState(() => Date.now());
  const fired = useRef(false);
  useEffect(() => {
    if (!target) return;
    fired.current = false;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [target]);
  const left = target ? Math.max(0, Date.parse(target) - now) : 0;
  useEffect(() => { if (target && left === 0 && !fired.current) { fired.current = true; onZero?.(); } }, [left, target, onZero]);
  const d = Math.floor(left / 86400000), h = Math.floor(left / 3600000) % 24, m = Math.floor(left / 60000) % 60, sec = Math.floor(left / 1000) % 60;
  return { left, text: `${d > 0 ? `${d} 天 ` : ""}${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` };
}

interface Transfer { direction: "in" | "out"; other: string; other_login: string; other_profile: string | null; title: string; rarity: CardRarity; serial: number; supply: number; message: string; created_at: string }

const pad = (n: number, w = 3) => String(n).padStart(w, "0");
export const serialText = (t: { serial: number; supply: number }) => `No.${pad(t.serial, Math.max(3, String(t.supply).length))}/${pad(t.supply, 3)}`;
export const fmtDate = (s: string | null) => (s ? safeLocale(new Date(s), { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }, true) : "");
export const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
export const vibrate = (p: number | number[]) => { try { navigator.vibrate?.(p); } catch { /* 不支持 */ } };

// ── 多弹：从卡图网址认出是哪一弹；第二弹起票面套 ChatGPT 生成的稀有度图框 ──
const CN_NUM = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
export const seriesName = (id: string) => { const n = Number(id.replace(/\D/g, "")); return n >= 1 && n <= 10 ? `第${CN_NUM[n - 1]}弹` : id.toUpperCase(); };
export const seriesOf = (t: { art_url?: string | null; teaser_url?: string; card_id?: string; id?: string }) =>
  /\/cards\/(?:art|teaser)\/([a-z0-9]+)\//.exec(t.art_url ?? t.teaser_url ?? "")?.[1] ?? /^(s\d+)-/.exec(t.card_id ?? t.id ?? "")?.[1] ?? "s1";
const FRAMED = new Set(["s2"]);
/** 第三弹起：外框与稀有度字样已烘焙进卡图（字样按人脸位置放左上或右上），不再叠图框 */
const BAKED = new Set(["s3"]);
const frameUrl = (series: string, r: CardRarity) => (FRAMED.has(series) ? `/cards/frames/${series}-${r.toLowerCase()}.webp` : null);
const packUrl = (series: string) => (["s1", "s2", "s3"].includes(series) ? `/cards/pack-${series}.webp` : "/cards/pack-s1.webp");

/** 网址上的 ?s=s2：在卡包、集卡册、交换所之间切换时保留 */
export function useSeriesParam(): [string | null, (id: string) => void] {
  const loc = useLocation();
  const nav = useNavigate();
  const s = new URLSearchParams(loc.search).get("s");
  const set = (id: string) => { const q = new URLSearchParams(loc.search); q.set("s", id); nav({ search: `?${q.toString()}` }, { replace: true }); };
  return [s && /^[a-z0-9]{1,10}$/.test(s) ? s : null, set];
}

export function SeriesSwitch({ list, current, onPick }: { list?: { id: string; title: string; status: string; preview?: boolean }[]; current: string; onPick: (id: string) => void }) {
  if (!list || list.length < 2) return null;
  return (
    <div className="row series-switch" role="tablist" aria-label="选择第几弹">
      {list.map((x) => (
        <button key={x.id} role="tab" aria-selected={x.id === current} className={`chip${x.id === current ? " on" : ""}`} onClick={() => onPick(x.id)}>
          {seriesName(x.id)}{x.status === "draft" ? " · 草稿" : x.status === "off_sale" ? " · 停售" : x.preview ? " · 预告" : ""}
        </button>
      ))}
    </div>
  );
}

// ── 票根本体：指针 / 触摸倾斜 + 光影 ───────────────────────────
interface TicketData { rarity: CardRarity; title: string; episode: string; quote?: string | null; story?: string | null; art_url?: string | null; teaser_url?: string; serial?: number; supply: number; code?: string; obtained_at?: string | null; card_id?: string; id?: string }

export function Ticket({ t, interactive = false, flipped = false, onFlip, size = "md", locked = false, holder }: {
  t: TicketData; interactive?: boolean; flipped?: boolean; onFlip?: () => void; size?: "sm" | "md" | "lg"; locked?: boolean; holder?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const raf = useRef(0);
  const setVars = (x: number, y: number, active: boolean) => {
    const el = ref.current;
    if (!el) return;
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      el.style.setProperty("--mx", `${(x * 100).toFixed(1)}%`);
      el.style.setProperty("--my", `${(y * 100).toFixed(1)}%`);
      el.style.setProperty("--rx", `${((0.5 - y) * 18).toFixed(2)}deg`);
      el.style.setProperty("--ry", `${((x - 0.5) * 24).toFixed(2)}deg`);
      el.style.setProperty("--pos", `${(x * 100).toFixed(1)}% ${(y * 100).toFixed(1)}%`);
      el.style.setProperty("--hyp", Math.min(1, Math.hypot(x - 0.5, y - 0.5) * 2).toFixed(3));
      el.classList.toggle("active", active);
    });
  };
  const onMove = (e: RPointerEvent<HTMLDivElement>) => {
    if (!interactive || reducedMotion()) return;
    const r = e.currentTarget.getBoundingClientRect();
    setVars(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)), true);
  };
  const onLeave = () => interactive && setVars(0.5, 0.5, false);
  // 手机：用陀螺仪（安卓直接可用；iOS 需授权时就退回触摸倾斜）
  useEffect(() => {
    if (!interactive || reducedMotion()) return;
    const h = (e: DeviceOrientationEvent) => {
      if (e.gamma == null || e.beta == null || ref.current?.classList.contains("touching")) return;
      setVars(Math.min(1, Math.max(0, 0.5 + e.gamma / 50)), Math.min(1, Math.max(0, 0.5 + (e.beta - 45) / 50)), true);
    };
    window.addEventListener("deviceorientation", h);
    return () => window.removeEventListener("deviceorientation", h);
  }, [interactive]);

  const style = { "--mx": "50%", "--my": "50%", "--rx": "0deg", "--ry": "0deg", "--pos": "50% 50%", "--hyp": "0" } as CSSProperties;
  const series = seriesOf(t);
  const frame = frameUrl(series, t.rarity);
  return (
    <div
      ref={ref}
      className={`tk tk-${t.rarity.toLowerCase()} tk-${size}${interactive ? " tk-live" : ""}${flipped ? " flipped" : ""}${locked ? " tk-locked" : ""}${frame || BAKED.has(series) ? " tk-framed" : ""}`}
      style={style}
      onPointerMove={onMove}
      onPointerDown={(e) => { if (interactive) e.currentTarget.classList.add("touching"); onMove(e); }}
      onPointerUp={(e) => e.currentTarget.classList.remove("touching")}
      onPointerLeave={(e) => { e.currentTarget.classList.remove("touching"); onLeave(); }}
      onClick={onFlip}
      onContextMenu={(e) => e.preventDefault()}
      role={onFlip ? "button" : undefined}
      aria-label={`${RARITY_LABEL[t.rarity]}票根「${t.title}」${t.serial ? serialText({ serial: t.serial, supply: t.supply }) : ""}`}
    >
      <div className="tk-rot">
        <div className="tk-face tk-front">
          <div className="tk-art">
            {locked ? <img src={t.teaser_url} alt="" className="tk-teaser" draggable={false} /> : t.art_url ? <img src={t.art_url} alt="" draggable={false} decoding="async" /> : <div className="tk-art-empty" />}
            {frame && <img className="tk-frame" src={frame} alt="" draggable={false} decoding="async" />}
            {!locked && <><i className="tk-holo" /><i className="tk-sparkle" /><i className="tk-glare" /></>}
            {locked && <span className="tk-lock">?</span>}
            <div className="tk-caption">
              <small>{t.episode}</small>
              <b>{t.title}</b>
              {!locked && t.quote && <q>{t.quote}</q>}
            </div>
          </div>
          <div className="tk-stub">
            <span className="tk-rarity">{t.rarity}</span>
            <span className="tk-rlabel">{RARITY_LABEL[t.rarity]}</span>
            <span className="tk-admit">ADMIT&nbsp;ONE</span>
            <span className="tk-serial">{t.serial ? serialText({ serial: t.serial, supply: t.supply }) : `限量 ${t.supply}`}</span>
            <span className="tk-brand">WKKW<br />{series.toUpperCase()}</span>
            <i className="tk-barcode" />
          </div>
          <i className="tk-perf" />
        </div>
        <div className="tk-face tk-back">
          {!locked && t.art_url && <img className="tk-back-bg" src={t.art_url} alt="" draggable={false} />}
          <div className="tk-back-main">
            <small className="tk-back-ep">{t.episode} · {RARITY_LABEL[t.rarity]} {t.rarity}</small>
            <b className="tk-back-title">{t.title}</b>
            {t.story && <p>{t.story}</p>}
            {t.quote && <q>「{t.quote}」</q>}
            <div className="tk-back-meta">
              <span>东北傻大个想让我告白 · {seriesName(series)}</span>
              {holder && <span>持有人 {holder}</span>}
              {t.obtained_at && <span>入手 {fmtDate(t.obtained_at)}</span>}
            </div>
          </div>
          <div className="tk-stub tk-back-stub">
            <span className="tk-serial big">{t.serial ? pad(t.serial, 3) : "—"}</span>
            <span className="tk-of">/ {pad(t.supply, 3)}</span>
            <i className="tk-barcode" />
          </div>
          <i className="tk-perf" />
        </div>
      </div>
    </div>
  );
}

// ── 粒子：开包与高稀有度揭晓 ───────────────────────────────────
export function useBurst() {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const fire = useCallback((rarity: CardRarity, x = 0.5, y = 0.45) => {
    const cv = canvas.current;
    if (!cv || reducedMotion()) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    cv.width = cv.clientWidth * dpr;
    cv.height = cv.clientHeight * dpr;
    const palette: Record<CardRarity, string[]> = {
      N: ["#d8d2e6", "#ffffff"], R: ["#7fb2ff", "#c9e0ff", "#ffffff"], SR: ["#c7a4ff", "#f0e4ff", "#7fb2ff", "#ffffff"],
      SSR: ["#ffd76e", "#fff2c4", "#ff9a8b", "#ffffff"], UR: ["#ff6f9c", "#ffd76e", "#7fffd4", "#7fb2ff", "#c7a4ff", "#ffffff"],
    };
    const n = { N: 18, R: 36, SR: 70, SSR: 120, UR: 200 }[rarity];
    const cols = palette[rarity];
    const ps = Array.from({ length: n }, () => {
      const a = Math.random() * Math.PI * 2;
      const v = (2 + Math.random() * (RARITY_RANK[rarity] + 2) * 2.2) * dpr;
      return { x: x * cv.width, y: y * cv.height, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 2 * dpr, life: 1, size: (1.5 + Math.random() * 3.5) * dpr, c: cols[(Math.random() * cols.length) | 0]!, star: Math.random() < 0.35 };
    });
    let frame = 0;
    const tick = () => {
      ctx.clearRect(0, 0, cv.width, cv.height);
      let alive = 0;
      for (const p of ps) {
        if (p.life <= 0) continue;
        alive++;
        p.x += p.vx; p.y += p.vy; p.vy += 0.06 * dpr; p.vx *= 0.985; p.life -= 0.012;
        ctx.globalAlpha = Math.max(0, p.life);
        ctx.fillStyle = p.c;
        if (p.star) {
          const s = p.size * 1.8;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y - s); ctx.lineTo(p.x + s * 0.25, p.y - s * 0.25); ctx.lineTo(p.x + s, p.y); ctx.lineTo(p.x + s * 0.25, p.y + s * 0.25);
          ctx.lineTo(p.x, p.y + s); ctx.lineTo(p.x - s * 0.25, p.y + s * 0.25); ctx.lineTo(p.x - s, p.y); ctx.lineTo(p.x - s * 0.25, p.y - s * 0.25);
          ctx.fill();
        } else {
          ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2); ctx.fill();
        }
      }
      if (alive && frame++ < 400) requestAnimationFrame(tick);
      else ctx.clearRect(0, 0, cv.width, cv.height);
    };
    requestAnimationFrame(tick);
  }, []);
  return { canvas, fire };
}

// ── 卡包外观 ───────────────────────────────────────────────────
function PackArt({ title, subtitle, series = "s1", glow, torn, tear }: { title: string; subtitle: string; series?: string; glow?: CardRarity | null; torn?: boolean; tear?: number }) {
  return (
    <div className={`pack pack-${series}${glow ? ` pack-glow-${glow.toLowerCase()}` : ""}${torn ? " torn" : ""}`} style={{ "--tear": `${(tear ?? 0) * 100}%` } as CSSProperties}>
      <i className="pack-halo" aria-hidden="true" />
      <div className="pack-top"><span className="pack-tear-line" /><span className="pack-tear-progress" /></div>
      <div className="pack-body">
        <img src={packUrl(series)} alt="" draggable={false} decoding="async" />
        {torn && <i className="pack-peek" aria-hidden="true" />}
        <i className="pack-foil" />
        <div className="pack-label">
          <small>东北傻大个想让我告白</small>
          <b>{title}</b>
          <span>{subtitle}</span>
          <em>限量编号票根 · 每包 5 张</em>
        </div>
      </div>
      <div className="pack-crimp" />
    </div>
  );
}

// ── 开包流程（全屏） ───────────────────────────────────────────
function PackOpening({ cat, onClose, onDone, rewardId }: { cat: Catalog; onClose: () => void; onDone: (balance: number) => void; rewardId?: string | null }) {
  const { me } = useSession();
  const [stage, setStage] = useState<"buying" | "pack" | "tearing" | "reveal" | "summary">("buying");
  const [cards, setCards] = useState<TicketCopy[]>([]);
  const [pity, setPity] = useState(false);
  const [sticker, setSticker] = useState<{ id: string; title: string; code: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tear, setTear] = useState(0);
  const [idx, setIdx] = useState(0);
  const [faceUp, setFaceUp] = useState(false);
  const [flash, setFlash] = useState<CardRarity | null>(null);
  const { canvas, fire } = useBurst();
  const drag = useRef<{ x: number; w: number } | null>(null);
  const best = useMemo(() => cards.reduce<CardRarity | null>((b, c) => (!b || RARITY_RANK[c.rarity] > RARITY_RANK[b] ? c.rarity : b), null), [cards]);

  const buy = useCallback(async () => {
    setStage("buying");
    setErr(null);
    try {
      const r = await api<{ pack: { id: string; pity_used: boolean; cards: TicketCopy[] }; sticker?: { id: string; title: string; code: string } | null; balance: number }>("POST", "/cards/packs", {
        series_id: cat.series.id, version: cat.series.version, cost: cat.series.pack_cost, idempotency_key: idemKey(), ...(rewardId ? { reward_id: rewardId } : {}),
      });
      setSticker(r.data.sticker ?? null);
      setCards(r.data.pack.cards);
      setPity(r.data.pack.pity_used);
      setIdx(0); setFaceUp(false); setTear(0);
      onDone(r.data.balance);
      setStage("pack");
    } catch (e) {
      setErr(errorText(e));
    }
  }, [cat.series.id, cat.series.version, cat.series.pack_cost, onDone, rewardId]);

  useEffect(() => { void buy(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && (stage === "summary" || err) && onClose();
    window.addEventListener("keydown", k);
    document.documentElement.classList.add("cards-modal-open");
    return () => { window.removeEventListener("keydown", k); document.documentElement.classList.remove("cards-modal-open"); };
  }, [stage, err, onClose]);

  const ripOpen = () => {
    setTear(1);
    setStage("tearing");
    vibrate(best && RARITY_RANK[best] >= 3 ? [30, 40, 60] : 25);
    fire(best ?? "N", 0.5, 0.22);
    window.setTimeout(() => setStage("reveal"), reducedMotion() ? 50 : 900);
  };
  const onTearDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (stage !== "pack") return;
    const r = e.currentTarget.getBoundingClientRect();
    drag.current = { x: e.clientX, w: r.width };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onTearMove = (e: RPointerEvent<HTMLDivElement>) => {
    if (!drag.current || stage !== "pack") return;
    const p = Math.min(1, Math.max(0, (e.clientX - drag.current.x) / (drag.current.w * 0.7)));
    setTear(p);
    if (p >= 1) { drag.current = null; ripOpen(); }
  };
  const onTearUp = () => {
    if (!drag.current) return;
    drag.current = null;
    if (tear > 0.55) ripOpen(); else setTear(0);
  };

  const current = cards[idx];
  const flipCurrent = () => {
    if (!current) return;
    if (!faceUp) {
      setFaceUp(true);
      const rk = RARITY_RANK[current.rarity];
      if (rk >= 2) {
        window.setTimeout(() => { fire(current.rarity, 0.5, 0.45); setFlash(current.rarity); vibrate(rk >= 4 ? [40, 30, 40, 30, 120] : rk >= 3 ? [30, 40, 80] : 30); }, 260);
        window.setTimeout(() => setFlash(null), 1300);
      }
      return;
    }
    if (idx < cards.length - 1) { setIdx(idx + 1); setFaceUp(false); } else setStage("summary");
  };
  const revealAll = () => { setStage("summary"); if (best && RARITY_RANK[best] >= 2) window.setTimeout(() => fire(best, 0.5, 0.4), 120); };

  return createPortal(
    <div className={`pack-stage stage-${stage}${flash ? ` flash-${flash.toLowerCase()}` : ""}`} role="dialog" aria-modal="true" aria-label="开启卡包">
      <div className="pack-stage-bg" />
      <canvas ref={canvas} className="pack-burst" aria-hidden="true" />
      {flash && <div className="pack-rays" aria-hidden="true" />}

      {err ? (
        <div className="pack-msg">
          <p>{err}</p>
          <div className="row" style={{ justifyContent: "center" }}>
            <button className="btn" onClick={onClose}>返回</button>
            {!/积分不足|售|开售/.test(err) && <button className="btn primary" onClick={() => void buy()}>重试</button>}
          </div>
        </div>
      ) : stage === "buying" ? (
        <div className="pack-center"><div className="pack-float pack-wait"><PackArt title={cat.series.title} subtitle={cat.series.subtitle} series={cat.series.id} /></div><p className="pack-hint">正在为你封装卡包…</p></div>
      ) : stage === "pack" || stage === "tearing" ? (
        <div className="pack-center">
          {pity && <p className="pack-pity">✦ 保底触发：本包必出 SSR 以上 ✦</p>}
          <div className={`pack-float${stage === "tearing" ? " ripping" : ""}`} onPointerDown={onTearDown} onPointerMove={onTearMove} onPointerUp={onTearUp} onPointerCancel={onTearUp}>
            <PackArt title={cat.series.title} subtitle={cat.series.subtitle} series={cat.series.id} glow={best && RARITY_RANK[best] >= 3 ? best : null} torn={stage === "tearing"} tear={tear} />
          </div>
          {stage === "pack" && <>
            <p className="pack-hint">按住卡包顶部，向右划开 →</p>
            <button className="btn ghost small" onClick={ripOpen}>直接撕开</button>
          </>}
        </div>
      ) : stage === "reveal" && current ? (
        <div className="pack-center reveal">
          <div className="reveal-count">{idx + 1} / {cards.length}</div>
          <div className={`reveal-card${faceUp ? " up" : ""} r-${current.rarity.toLowerCase()}`} key={current.id} onClick={flipCurrent}>
            <div className="reveal-back"><CardBack rarity={current.rarity} series={cat.series.id} /></div>
            <div className="reveal-front"><Ticket t={current} interactive={faceUp} size="lg" holder={me ? me.identity?.display_name ?? me.login_name : undefined} /></div>
          </div>
          <div className="reveal-info" aria-live="polite">
            {faceUp ? (
              <>
                <span className={`rarity-pill r-${current.rarity.toLowerCase()}`}>{current.rarity} · {RARITY_LABEL[current.rarity]}</span>
                {current.is_new && <span className="new-pill">NEW</span>}
                <span className="muted">{serialText(current)}</span>
              </>
            ) : <span className="muted">点一下翻开</span>}
          </div>
          <div className="row" style={{ justifyContent: "center" }}>
            <button className="btn ghost small" onClick={revealAll}>全部翻开</button>
            {faceUp && <button className="btn primary small" onClick={flipCurrent}>{idx < cards.length - 1 ? "下一张" : "看本包收获"}</button>}
          </div>
        </div>
      ) : (
        <div className="pack-summary">
          <h2>本包收获{pity ? <small className="muted"> · 保底已触发</small> : null}</h2>
          {sticker && <p className="bundle-got">🎁 组合包里的表情「{sticker.title}」已放进 <Link to="/rewards?tab=mine" onClick={onClose}>我的兑换</Link>（核销码 {sticker.code}）</p>}
          <div className="summary-grid">
            {cards.map((c, i) => (
              <div key={c.id} className="summary-item" style={{ animationDelay: `${i * 90}ms` }}>
                <Ticket t={c} interactive size="sm" />
                <div className="summary-meta">
                  <span className={`rarity-pill r-${c.rarity.toLowerCase()}`}>{c.rarity}</span>
                  {c.is_new && <span className="new-pill">NEW</span>}
                  <small className="muted">{serialText(c)}</small>
                </div>
              </div>
            ))}
          </div>
          <div className="row" style={{ justifyContent: "center" }}>
            <Link className="btn" to={`/cards/album?s=${cat.series.id}`} onClick={onClose}>去集卡册</Link>
            {cat.bundle ? <button className="btn primary" onClick={onClose}>再买一组</button>
              : <button className="btn primary" onClick={() => void buy()} disabled={(cat.balance ?? 0) < cat.series.pack_cost}>再开一包 · {cat.series.pack_cost} 积分</button>}
            <button className="btn ghost" onClick={onClose}>完成</button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

function CardBack({ rarity, series = "s1" }: { rarity?: CardRarity; series?: string }) {
  return (
    <div className={`card-back${rarity ? ` hint-${rarity.toLowerCase()}` : ""}`}>
      <div className="card-back-inner">
        <span className="cb-logo">WKKW</span>
        <span className="cb-sub">TICKET · {series.toUpperCase()}</span>
        <span className="cb-film" />
      </div>
    </div>
  );
}

// ── 大图查看：翻面、编号列表、分解、转赠 ──────────────────────
function Inspector({ card, copies, cat, onClose, onChanged, onReply }: { card: CatalogCard; copies: TicketCopy[]; cat: Catalog; onClose: () => void; onChanged: (msg: string) => void; onReply: (login: string, name: string) => void }) {
  const { me, site } = useSession();
  const [flipped, setFlipped] = useState(false);
  const [sel, setSel] = useState(0);
  const [mode, setMode] = useState<null | "dismantle" | "transfer">(null);
  const [gate, setGate] = useState<GatedAction | null>(null);
  const needVerify = needsEmailVerification(site, me, "card");
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const cp = copies[Math.min(sel, copies.length - 1)];
  const free = copies.filter((c) => !c.listed_trade).length;
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    document.documentElement.classList.add("cards-modal-open");
    return () => { window.removeEventListener("keydown", k); document.documentElement.classList.remove("cards-modal-open"); };
  }, [onClose]);
  if (!cp) return null;
  const doDismantle = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api<{ credited: number }>("POST", "/me/cards/dismantle", { copy_ids: [cp.id] });
      onChanged(`已分解「${cp.title}」${serialText(cp)}，获得 ${r.data.credited} 颗纸星星 ⭐`);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const doTransfer = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api<{ to: { name: string } }>("POST", "/me/cards/transfer", { copy_id: cp.id, to_login: to.trim(), message: note.trim() });
      onChanged(`已把「${cp.title}」${serialText(cp)} 送给 ${r.data.to.name}`);
    } catch (e) { if (isEmailVerificationError(e)) { setMode(null); setGate("card"); } else setErr(errorText(e)); } finally { setBusy(false); }
  };
  return createPortal(
    <div className="inspector" role="dialog" aria-modal="true" aria-label={`票根「${card.title}」`} onClick={onClose}>
      <div className="inspector-body" onClick={(e) => e.stopPropagation()}>
        <button className="inspector-close" onClick={onClose} aria-label="关闭">×</button>
        <div className="inspector-stage">
          <Ticket t={cp} interactive size="lg" flipped={flipped} onFlip={() => setFlipped((f) => !f)} holder={me ? me.identity?.display_name ?? me.login_name : undefined} />
        </div>
        <p className="muted inspector-tip">移动鼠标或手指感受光影 · 点票根翻到背面</p>
        {copies.length > 1 && (
          <div className="copy-chips" role="tablist" aria-label="我持有的编号">
            {copies.map((c, i) => (
              <button key={c.id} role="tab" aria-selected={i === sel} className={`chip${i === sel ? " on" : ""}`} onClick={() => { setSel(i); setMode(null); }}>{serialText(c)}</button>
            ))}
          </div>
        )}
        <div className="inspector-meta">
          <span className={`rarity-pill r-${cp.rarity.toLowerCase()}`}>{cp.rarity} · {RARITY_LABEL[cp.rarity]}</span>
          <span className="muted">持有 {copies.length} 张 · 全站已发行 {card.issued}/{card.supply}</span>
        </div>
        {cp.gift_from && (
          <div className="gift-from">
            <span>🎁 {serialText(cp)} 来自 {cp.gift_from.profile_id ? <Link to={`/u/${cp.gift_from.profile_id}`}><b>{cp.gift_from.name}</b></Link> : <b>{cp.gift_from.name}</b>} <span className="muted">@{cp.gift_from.login_name}</span> 的赠送{cp.gift_from.message && <small className="muted"> · “{cp.gift_from.message}”</small>}</span>
            {mode === null && <button className="btn small primary" onClick={() => needVerify ? setGate("card") : onReply(cp.gift_from!.login_name, cp.gift_from!.name)}>回赠 TA</button>}
          </div>
        )}
        {err && <div className="alert error" role="alert">{err}</div>}
        {cp.listed_trade && (
          <div className="gift-from"><span>🔁 {serialText(cp)} 正挂在交换所，等别人来换。挂单期间不能转赠或分解。</span><Link className="btn small" to={`/cards/trade?tab=mine&s=${seriesOf(cp)}`} onClick={onClose}>去看看</Link></div>
        )}
        {mode === null && !cp.listed_trade && (
          <div className="row" style={{ justifyContent: "center" }}>
            <button className="btn small" onClick={() => setFlipped((f) => !f)}>{flipped ? "看正面" : "看背面"}</button>
            <button className="btn small" onClick={() => needVerify ? setGate("card") : setMode("transfer")} disabled={free < 2} title={free < 2 ? "只能转赠重复的票根" : undefined}>{free < 2 ? "仅一张不可转赠" : "转赠重复的一张"}</button>
            {free >= 1 && <Link className="btn small primary" to={`/cards/trade?list=${cp.id}&s=${seriesOf(cp)}`} onClick={onClose}>挂到交换所</Link>}
            <button className="btn small danger" onClick={() => setMode("dismantle")}>分解 +{cat.dismantle_points[cp.rarity]} ⭐</button>
          </div>
        )}
        {mode === "dismantle" && (
          <div className="inspector-confirm">
            <p>分解 <b>{serialText(cp)}</b> 可获得 <b>{cat.dismantle_points[cp.rarity]} 颗纸星星</b>（可在「纸星星」页合成票根、兑换官方票根）。分解后这个编号永久作废，不会回到卡池{copies.length === 1 ? "，你也会失去这款票根" : ""}。</p>
            <div className="row" style={{ justifyContent: "center" }}>
              <button className="btn small" onClick={() => setMode(null)} disabled={busy}>取消</button>
              <button className="btn small danger" onClick={() => void doDismantle()} disabled={busy}>{busy ? "处理中…" : "确认分解"}</button>
            </div>
          </div>
        )}
        {mode === "transfer" && (
          <form className="inspector-confirm" onSubmit={(e) => { e.preventDefault(); if (to.trim()) void doTransfer(); }}>
            <label className="muted" htmlFor="tk-to">对方账号（对方「我的」页面 @ 后面的账号）</label>
            <input id="tk-to" value={to} onChange={(e) => setTo(e.target.value)} placeholder="例如 wk99" autoComplete="off" maxLength={64} />
            <label className="muted" htmlFor="tk-note">附一句话（选填）</label>
            <input id="tk-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="送你一张～" maxLength={60} />
            <p className="muted" style={{ fontSize: 12 }}>{transferRuleText(cat.transfer_daily_max)}</p>
            <div className="row" style={{ justifyContent: "center" }}>
              <button type="button" className="btn small" onClick={() => setMode(null)} disabled={busy}>取消</button>
              <button className="btn small primary" disabled={busy || !to.trim()}>{busy ? "处理中…" : `送出 ${serialText(cp)}`}</button>
            </div>
          </form>
        )}
        <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
      </div>
    </div>,
    document.body,
  );
}

const transferRuleText = (dailyMax: number) =>
  `转赠后无法撤回。需先完成邮箱验证，只能送重复的票根（挂在交换所的不算）；每人每天最多送出 ${dailyMax} 次、收到 ${dailyMax} 次，对方今天收满了也送不出去。`;

// ── 回赠：从自己的收藏挑一张送回去 ─────────────────────────────
function GiftPicker(props: { toLogin: string; toName: string; dailyMax: number; onClose: () => void; onDone: (msg: string) => void }) {
  const { me, site } = useSession();
  // 未验证邮箱：不打开挑卡窗，直接引导去验证
  if (needsEmailVerification(site, me, "card")) return <EmailVerifyDialog action="card" onClose={props.onClose} />;
  return <GiftPickerInner {...props} />;
}

function GiftPickerInner({ toLogin, toName, dailyMax, onClose, onDone }: { toLogin: string; toName: string; dailyMax: number; onClose: () => void; onDone: (msg: string) => void }) {
  const [gate, setGate] = useState<GatedAction | null>(null);
  const [copies, setCopies] = useState<TicketCopy[] | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<TicketCopy[]>("GET", "/me/cards").then((r) => setCopies(r.data)).catch((e) => setErr(errorText(e)));
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    document.documentElement.classList.add("cards-modal-open");
    return () => { window.removeEventListener("keydown", k); document.documentElement.classList.remove("cards-modal-open"); };
  }, [onClose]);
  // 重复的排前面（送掉不影响收集进度），同类按稀有度高到低
  const list = useMemo(() => {
    if (!copies) return [];
    const seen = new Set<string>();
    const tagged = copies.filter((c) => !c.listed_trade).sort((a, b) => a.serial - b.serial).map((c) => { const dupe = seen.has(c.card_id); seen.add(c.card_id); return { c, dupe }; });
    // 只能送重复卡：每款保留编号最小的一张，其余可选
    return tagged.filter((x) => x.dupe).sort((a, b) => RARITY_RANK[b.c.rarity] - RARITY_RANK[a.c.rarity]);
  }, [copies]);
  const chosen = list.find((x) => x.c.id === pick);
  const send = async () => {
    if (!chosen) return;
    setBusy(true); setErr(null);
    try {
      await api("POST", "/me/cards/transfer", { copy_id: chosen.c.id, to_login: toLogin, message: note.trim() });
      onDone(`已回赠「${chosen.c.title}」${serialText(chosen.c)} 给 ${toName}`);
    } catch (e) { if (isEmailVerificationError(e)) setGate("card"); else setErr(errorText(e)); } finally { setBusy(false); }
  };
  return createPortal(
    <div className="inspector" role="dialog" aria-modal="true" aria-label={`回赠给 ${toName}`} onClick={onClose}>
      <div className="inspector-body gift-picker" onClick={(e) => e.stopPropagation()}>
        <button className="inspector-close" onClick={onClose} aria-label="关闭">×</button>
        <h2 style={{ margin: 0 }}>回赠给 {toName} <small className="muted">@{toLogin}</small></h2>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>只能送重复的票根，每款会替你保留一张，送掉不影响收集进度。</p>
        {err && <div className="alert error" role="alert">{err}</div>}
        {!copies ? <p className="muted">正在加载…</p>
          : list.length === 0 ? <div className="empty"><p>你还没有重复的票根可以送，<Link to="/cards" onClick={onClose}>再开一包</Link>试试吧。</p></div>
          : (
            <div className="album-grid compact gift-grid">
              {list.map(({ c, dupe }) => (
                <button key={c.id} className={`album-btn gift-opt${pick === c.id ? " on" : ""}`} onClick={() => setPick(c.id)} aria-pressed={pick === c.id} aria-label={`${c.title} ${serialText(c)}`}>
                  <Ticket t={c} size="sm" />
                  <span className="gift-cap"><span className={`rarity-pill r-${c.rarity.toLowerCase()}`}>{c.rarity}</span>{dupe ? <em>重复</em> : <em className="last">唯一</em>}</span>
                </button>
              ))}
            </div>
          )}
        {chosen && (
          <form className="inspector-confirm" onSubmit={(e) => { e.preventDefault(); void send(); }}>
            <p style={{ margin: 0 }}>送出「{chosen.c.title}」<b>{serialText(chosen.c)}</b>{!chosen.dupe && <span className="muted">（这是你唯一的一张）</span>}</p>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="附一句话（选填）" maxLength={60} aria-label="附一句话" />
            <p className="muted" style={{ fontSize: 12, margin: 0 }}>{transferRuleText(dailyMax)}</p>
            <div className="row" style={{ justifyContent: "center" }}>
              <button type="button" className="btn small" onClick={() => setPick(null)} disabled={busy}>重选</button>
              <button className="btn small primary" disabled={busy}>{busy ? "处理中…" : "确认回赠"}</button>
            </div>
          </form>
        )}
        <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
      </div>
    </div>,
    document.body,
  );
}

// ── 页面 ───────────────────────────────────────────────────────
export function useCatalog(series: string | null) {
  const [cat, setCat] = useState<Catalog | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setCat((await api<Catalog>("GET", series ? `/cards?series=${series}` : "/cards")).data); setErr(null); } catch (e) { setErr(errorText(e)); }
  }, [series]);
  useEffect(() => { void load(); }, [load]);
  return { cat, setCat, err, load };
}

export function CardsTabs() {
  const loc = useLocation();
  const [s] = useSeriesParam();
  const tabs = [["/cards", "卡包"], ["/cards/album", "集卡册"], ["/cards/stars", "纸星星"], ["/cards/trade", "交换所"], ["/cards/log", "转赠记录"]] as const;
  return (
    <div className="row cards-tabs" role="tablist">
      {tabs.map(([to, label]) => <Link key={to} to={s && to !== "/cards/log" ? `${to}?s=${s}` : to} role="tab" aria-selected={loc.pathname === to} className={`btn small${loc.pathname === to ? " primary" : ""}`}>{label}</Link>)}
    </div>
  );
}

/** 组合包展示：表情 ＋ 卡包 = 一个价格；解锁后可换搭配的表情 */
function BundlePanel({ cat, bundle, chosen, onPick, loggedIn }: { cat: Catalog; bundle: Bundle; chosen: BundleSticker | null; onPick: (id: string) => void; loggedIn: boolean }) {
  const s = cat.series;
  const show = chosen ?? bundle.first;
  const firstTitle = bundle.first?.title ?? "指定表情";
  return (
    <section className="card bundle-card">
      <div className="bundle-head">
        <h2>{seriesName(s.id)}组合包</h2>
        <span className="bundle-price">{bundle.unlocked ? <>已解锁 · 卡包 <b>{s.pack_cost}</b> 积分 / 包</> : <><b>{s.pack_cost}</b> 积分 / 组</>}</span>
      </div>
      <div className="bundle-combo">
        <div className="bundle-item">
          <div className="bundle-thumb">{show?.cover_url ? <img src={show.cover_url} alt="" decoding="async" /> : <span>表情</span>}</div>
          <b>{show?.title ?? firstTitle}</b>
          <small>{show ? `${show.sticker_count} 张微信表情` : "微信表情"}</small>
        </div>
        <span className="bundle-plus" aria-hidden="true">＋</span>
        <div className="bundle-item">
          <div className="bundle-thumb pack-thumb"><img src={packUrl(s.id)} alt="" decoding="async" /></div>
          <b>{s.title} 卡包</b>
          <small>1 包 · {s.pack_size} 张限量编号票根</small>
        </div>
      </div>
      {loggedIn && bundle.unlocked && <div className="alert">🎉 你已解锁{seriesName(s.id)}卡包，现在可以 {bundle.unlocked_cost ?? s.pack_cost} 积分一包单买，不限数量。</div>}
      <ul className="muted cards-rules">
        <li><b>第一步 · 买组合包</b>：「{firstTitle}」＋ {seriesName(s.id)}卡包 1 包，组合价 {bundle.unlocked ? "100" : s.pack_cost} 积分（本弹表情维持 100 积分）。</li>
        <li><b>第二步 · 解锁卡包</b>：买过组合包后，{seriesName(s.id)}卡包改为 {bundle.unlocked_cost ?? s.pack_cost} 积分一包单买，<b>不限购买数量</b>。</li>
        <li>没买组合包前不能单买卡包；组合包每人只能买 1 次。</li>
        <li>表情放进「积分商城 › 我的兑换」，随时预览、下载；票根放进集卡册。</li>
      </ul>
    </section>
  );
}

export function CardsShopPage() {
  const { me } = useSession();
  const nav = useNavigate();
  const [sid, setSid] = useSeriesParam();
  const { cat: rawCat, setCat, err, load } = useCatalog(sid);
  // 已解锁组合包：卡包按解锁价单买，不再搭配表情
  const cat = rawCat?.bundle?.unlocked ? { ...rawCat, series: { ...rawCat.series, pack_cost: rawCat.bundle.unlocked_cost ?? rawCat.series.pack_cost } } : rawCat;
  const [opening, setOpening] = useState(false);
  const [pick, setPick] = useState<string | null>(null);
  const cd = useCountdown(cat?.series.preview ? cat.series.sale_starts_at : null, load);
  if (err) return <div className="empty"><h2>{err}</h2><Link className="btn" to="/rewards">回积分商城</Link></div>;
  if (!cat) return <p className="muted">正在加载…</p>;
  const s = cat.series;
  const rPlus = RARITIES.filter((r) => r !== "N").reduce((a, r) => a + cat.odds[r], 0) || 1;
  const tiers = RARITIES.map((r) => {
    const list = cat.cards.filter((c) => c.rarity === r && c.active !== false);
    const sups = [...new Set(list.map((c) => c.supply))];
    return {
      r, kinds: list.length, supply: list.reduce((a, c) => a + c.supply, 0), left: list.reduce((a, c) => a + c.remaining, 0),
      per: sups.length <= 1 ? String(sups[0] ?? 0) : `${Math.min(...sups)}～${Math.max(...sups)}`,
      last: r === "N" ? 0 : cat.odds[r] / rPlus,
    };
  });
  const ssrPlus = cat.odds.SSR + cat.odds.UR;
  const packSsr = 1 - (1 - ssrPlus) ** (s.pack_size - 1) * (1 - ssrPlus / rPlus);
  const collected = cat.cards.filter((c) => c.owned_count > 0).length;
  const bundle = cat.bundle ?? null;
  const chosen = bundle ? bundle.options.find((o) => o.id === pick) ?? bundle.options[0] ?? null : null;
  const bundleFull = !!bundle && !!me && !bundle.unlocked && !chosen;
  const preview = !!s.preview && cd.left > 0;
  const canOpen = s.status === "on_sale" && !s.sold_out && !preview && !bundleFull;
  const start = () => {
    if (!me) return nav("/login", { state: { from: "/cards" } });
    setOpening(true);
  };
  return (
    <div className="stack cards-page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>票根盲盒</h1>
        <CardsTabs />
      </div>
      <SeriesSwitch list={cat.series_list} current={s.id} onPick={setSid} />
      <PollStrip place="cards" title="票卡票选" />
      {s.status === "draft" && <div className="alert warn">本弹尚未开售，目前只有工作人员能看到这个页面。到后台「票根盲盒」点「开售」后会员即可购买。</div>}
      {s.status === "off_sale" && <div className="alert warn">本弹暂停发售，已抽到的票根不受影响。</div>}
      {preview && <div className="preview-banner"><b>{seriesName(s.id)} · 预告</b><span>{fmtBjTime(s.sale_starts_at!)}（北京时间）开售</span><span className="preview-cd">倒计时 {cd.text}</span></div>}

      <section className="cards-hero">
        <div className="cards-hero-pack" onClick={canOpen ? start : undefined}>
          <PackArt title={s.title} subtitle={s.subtitle} series={s.id} glow={cat.pity?.next_is_pity ? "SSR" : null} />
        </div>
        <div className="cards-hero-info">
          <small className="muted">东北傻大个想让我告白 · 限量编号票根</small>
          <h2>{s.title} <span className="muted">{s.subtitle}</span></h2>
          <p className="muted">每包 {s.pack_size} 张，取材自正片关键帧、分镜、贴图师插画与全新绘制的传说卡。每款都有固定发行量，抽一张少一张，发完绝版。</p>
          <div className="cards-hero-stats">
            <div><b>{s.pack_cost}</b><small>{bundle && !bundle.unlocked ? "积分 / 组" : "积分 / 包"}</small></div>
            <div><b>{me ? cat.balance ?? 0 : "—"}</b><small>我的积分</small></div>
            <div><b>{collected}/{cat.cards.length}</b><small>已收集</small></div>
          </div>
          {s.pity_available === false && !s.sold_out && (
            <div className="alert warn" style={{ fontSize: 13 }}>本弹 SSR、UR 已全部发行完，保底暂停。你的保底进度会保留，补卡或新一弹开售后恢复。</div>
          )}
          {cat.pity && cat.pity.available !== false && (
            <div className="pity-bar" title="连续未出 SSR 以上的包数">
              <span>保底进度 {Math.min(cat.pity.packs_since_ssr, s.pity_every)}/{s.pity_every}</span>
              <i style={{ width: `${Math.min(100, (cat.pity.packs_since_ssr / s.pity_every) * 100)}%` }} />
              {cat.pity.next_is_pity && <em>下一包必出 SSR 以上！</em>}
            </div>
          )}
          <button className="btn primary cards-open-btn" onClick={start} disabled={!canOpen || (!!me && (cat.balance ?? 0) < s.pack_cost)}>
            {s.sold_out ? "本弹已售完" : preview ? `${fmtBjTime(s.sale_starts_at!)} 开售` : bundleFull ? "组合包已买满" : !canOpen ? "暂未开售" : bundle && !bundle.unlocked && me && (cat.balance ?? 0) >= s.pack_cost ? `购买组合包 · ${s.pack_cost} 积分` : me && (cat.balance ?? 0) < s.pack_cost ? `积分不足（需 ${s.pack_cost}）` : `开一包 · ${s.pack_cost} 积分`}
          </button>
          {me && (cat.balance ?? 0) < s.pack_cost && <Link to="/rewards" className="muted" style={{ fontSize: 13 }}>怎么赚积分 ›</Link>}
        </div>
      </section>

      {bundle && <BundlePanel cat={cat} bundle={bundle} chosen={chosen} onPick={setPick} loggedIn={!!me} />}

      <section className="card">
        <h2>等级与发行量</h2>
        <div className="tier-table" role="table">
          <div role="row" className="tier-head"><span>等级</span><span>款数</span><span>每款限量</span><span>单张概率*</span><span>第 {s.pack_size} 张</span><span>剩余 / 总量</span></div>
          {tiers.map((t) => (
            <div role="row" key={t.r} className={`tier-row r-${t.r.toLowerCase()}`}>
              <span><span className={`rarity-pill r-${t.r.toLowerCase()}`}>{t.r}</span> {RARITY_LABEL[t.r]}</span>
              <span>{t.kinds}</span>
              <span>{t.per}</span>
              <span>{+(cat.odds[t.r] * 100).toFixed(2)}%</span>
              <span>{t.r === "N" ? "—" : `${+(t.last * 100).toFixed(2)}%`}</span>
              <span>{t.left} / {t.supply}</span>
            </div>
          ))}
        </div>
        <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
          * 单张概率：每包第 1～{s.pack_size - 1} 张，每一张抽到该等级的机率。第 {s.pack_size} 张保底至少 R（不出 N，其余按比例放大）。按这组概率，每包至少一张 SSR 以上约 {(packSsr * 100).toFixed(1)}%。
        </p>
        <ul className="muted cards-rules">
          <li>每包第 5 张保底 R 以上；连续 {s.pity_every} 包没出 SSR 以上，下一包保底 SSR 以上。SSR、UR 全部发完时保底暂停，进度保留到补卡或新一弹。</li>
          <li>同等级里，剩余越多的款越容易出；某等级发完后，它的概率按比例分给其他等级。</li>
          <li>重复的票根可以留着、转赠，或分解成纸星星（N {cat.dismantle_points.N} · R {cat.dismantle_points.R} · SR {cat.dismantle_points.SR} · SSR {cat.dismantle_points.SSR} · UR {cat.dismantle_points.UR}）。分解的编号永久作废。</li>
          <li>纸星星可以合成指定的 N、R 票根，或在星星商店兑换官方上架的票根；SR 以上只能抽卡获得。</li>
          <li>转赠规则：需先完成邮箱验证；只能送重复的票根（每款至少留一张）；每人每天最多送出 {cat.transfer_daily_max} 次、收到 {cat.transfer_daily_max} 次（分开计算）。</li>
          <li>交换所：把票根挂出来（只有一张也可以），写明想换哪几款同等级的票根，别人拿其中一款来换，当场成交。每人每天最多成交 3 次。</li>
        </ul>
      </section>

      {opening && <PackOpening rewardId={chosen?.id ?? null} cat={cat} onClose={() => { setOpening(false); void load(); }} onDone={(balance) => setCat((c) => (c ? { ...c, balance } : c))} />}
    </div>
  );
}

export function CardsAlbumPage() {
  const { me } = useSession();
  const [sid, setSid] = useSeriesParam();
  const { cat, err, load } = useCatalog(sid);
  const [copies, setCopies] = useState<TicketCopy[] | null>(null);
  const [filter, setFilter] = useState<CardRarity | "all" | "owned">("all");
  const [open, setOpen] = useState<CatalogCard | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [bulk, setBulk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ login: string; name: string } | null>(null);
  const loadMine = useCallback(async () => {
    if (!me) return setCopies([]);
    try { setCopies((await api<TicketCopy[]>("GET", "/me/cards")).data); } catch (e) { setMsg(errorText(e)); }
  }, [me]);
  useEffect(() => { void loadMine(); }, [loadMine]);
  // 集卡册按弹分开：只统计、分解当前这一弹的票根
  const byCard = useMemo(() => {
    const ids = new Set((cat?.cards ?? []).map((c) => c.id));
    const m = new Map<string, TicketCopy[]>();
    for (const c of copies ?? []) if (ids.has(c.card_id)) m.set(c.card_id, [...(m.get(c.card_id) ?? []), c]);
    return m;
  }, [copies, cat]);
  const seriesCopies = useMemo(() => [...byCard.values()].reduce((a, l) => a + l.length, 0), [byCard]);
  const dupes = useMemo(() => [...byCard.values()].flatMap((l) => l.filter((c) => !c.listed_trade).sort((a, b) => a.serial - b.serial).slice(1)), [byCard]);
  if (err) return <div className="empty"><h2>{err}</h2></div>;
  if (!cat || !copies) return <p className="muted">正在加载…</p>;
  const owned = cat.cards.filter((c) => byCard.has(c.id)).length;
  const list = cat.cards.filter((c) => filter === "all" || (filter === "owned" ? byCard.has(c.id) : c.rarity === filter));
  const dupePoints = dupes.reduce((a, c) => a + c.dismantle_points, 0);
  const doBulk = async () => {
    setBusy(true);
    try {
      let credited = 0;
      for (let i = 0; i < dupes.length; i += 200) credited += (await api<{ credited: number }>("POST", "/me/cards/dismantle", { copy_ids: dupes.slice(i, i + 200).map((d) => d.id) })).data.credited;
      setMsg(`已分解 ${dupes.length} 张重复票根，获得 ${credited} 颗纸星星（每款保留编号最小的一张）`);
      setBulk(false);
      await Promise.all([loadMine(), load()]);
    } catch (e) { setMsg(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="stack cards-page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>集卡册</h1>
        <CardsTabs />
      </div>
      <SeriesSwitch list={cat.series_list} current={cat.series.id} onPick={setSid} />
      {msg && <div className="alert ok" role="status" onClick={() => setMsg(null)}>{msg}</div>}
      {!me && <div className="alert warn"><Link to="/login" state={{ from: "/cards/album" }}>登录</Link>后查看你的票根收藏。</div>}
      <section className="card album-head">
        <div className="album-progress">
          <b>{owned}<small>/{cat.cards.length}</small></b>
          <span className="muted">已收集 · 本弹共 {seriesCopies} 张票根</span>
          <i><em style={{ width: `${(owned / cat.cards.length) * 100}%` }} /></i>
        </div>
        <div className="album-tiers">
          {RARITIES.map((r) => {
            const all = cat.cards.filter((c) => c.rarity === r);
            const got = all.filter((c) => byCard.has(c.id)).length;
            return <span key={r} className={`rarity-pill r-${r.toLowerCase()}${got === all.length && all.length ? " full" : ""}`}>{r} {got}/{all.length}</span>;
          })}
        </div>
        {dupes.length > 0 && !bulk && <button className="btn small" onClick={() => setBulk(true)}>一键分解重复（{dupes.length} 张 · +{dupePoints} ⭐）</button>}
        {bulk && (
          <div className="inspector-confirm">
            <p>每款保留编号最小的一张，其余 {dupes.length} 张分解，共获得 <b>{dupePoints} 颗纸星星</b>。分解的编号永久作废。</p>
            <div className="row"><button className="btn small" onClick={() => setBulk(false)} disabled={busy}>取消</button><button className="btn small danger" onClick={() => void doBulk()} disabled={busy}>{busy ? "处理中…" : "确认分解"}</button></div>
          </div>
        )}
      </section>
      <div className="row album-filter" role="group" aria-label="筛选">
        {(["all", "owned", ...RARITIES] as const).map((f) => (
          <button key={f} className={`chip${filter === f ? " on" : ""}`} onClick={() => setFilter(f)}>{f === "all" ? "全部" : f === "owned" ? "已拥有" : f}</button>
        ))}
      </div>
      {(["owned", "missing"] as const).map((sec) => {
        const items = list.filter((c) => (sec === "owned") === byCard.has(c.id));
        if (!items.length) return null;
        return (
          <details key={`${sec}-${filter}`} className="album-section" open={sec === "owned" || filter !== "all"}>
            <summary>{sec === "owned" ? "已拥有" : "未拥有"} <small>{items.length} 款</small></summary>
            <div className="album-grid compact">
              {items.map((c) => {
                const mine = byCard.get(c.id);
                const first = mine?.[0];
                return (
                  <div key={c.id} className={`album-slot${mine ? " has" : ""}`}>
                    {first ? (
                      <button className="album-btn" onClick={() => setOpen(c)} aria-label={`查看「${c.title}」`}>
                        <Ticket t={first} interactive size="sm" />
                        {mine.length > 1 && <span className="album-count">×{mine.length}</span>}
                      </button>
                    ) : (
                      <Ticket t={{ ...c, art_url: null }} locked size="sm" />
                    )}
                    <div className="album-cap">
                      <span className={`rarity-pill r-${c.rarity.toLowerCase()}`}>{c.rarity}</span>
                      <span className="ellipsis">{c.title}</span>
                      <small className="muted">{c.remaining === 0 ? "已绝版" : `剩 ${c.remaining}/${c.supply}`}</small>
                    </div>
                  </div>
                );
              })}
            </div>
          </details>
        );
      })}
      {open && byCard.get(open.id) && (
        <Inspector card={open} copies={byCard.get(open.id)!} cat={cat} onClose={() => setOpen(null)}
          onChanged={(m) => { setMsg(m); setOpen(null); void loadMine(); void load(); }}
          onReply={(login, name) => { setOpen(null); setReply({ login, name }); }} />
      )}
      {reply && (
        <GiftPicker toLogin={reply.login} toName={reply.name} dailyMax={cat.transfer_daily_max} onClose={() => setReply(null)}
          onDone={(m) => { setMsg(m); setReply(null); void loadMine(); void load(); }} />
      )}
    </div>
  );
}

export function CardsLogPage() {
  const { me } = useSession();
  const [rows, setRows] = useState<Transfer[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const loc = useLocation();
  const nav = useNavigate();
  const [reply, setReply] = useState<{ login: string; name: string } | null>(null);
  const loadRows = useCallback(() => {
    if (!me) return;
    api<Transfer[]>("GET", "/me/cards/transfers").then((r) => setRows(r.data)).catch((e) => setErr(errorText(e)));
  }, [me]);
  useEffect(loadRows, [loadRows]);
  // 通知里的「点开可回赠」：/cards/log?reply=<账号>
  useEffect(() => {
    const login = new URLSearchParams(loc.search).get("reply");
    if (!login || !me || !rows) return;
    const hit = rows.find((r) => r.direction === "in" && r.other_login.toLowerCase() === login.toLowerCase());
    setReply({ login: hit?.other_login ?? login, name: hit?.other ?? login });
    nav("/cards/log", { replace: true });
  }, [loc.search, me, rows, nav]);
  return (
    <div className="stack cards-page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>转赠记录</h1>
        <CardsTabs />
      </div>
      {msg && <div className="alert ok" role="status" onClick={() => setMsg(null)}>{msg}</div>}
      {reply && (
        <GiftPicker toLogin={reply.login} toName={reply.name} dailyMax={TRANSFER_DAILY_MAX} onClose={() => setReply(null)}
          onDone={(m) => { setMsg(m); setReply(null); loadRows(); }} />
      )}
      {!me ? <div className="alert warn"><Link to="/login" state={{ from: "/cards/log" + loc.search }}>登录</Link>后查看。</div>
        : err ? <div className="alert error">{err}</div>
        : !rows ? <p className="muted">正在加载…</p>
        : rows.length === 0 ? <div className="empty"><h2>还没有转赠记录</h2><p className="muted">在集卡册点开一张票根，就能送给其他会员。</p></div>
        : (
          <ul className="card transfer-list">
            {rows.map((r, i) => (
              <li key={i}>
                <span className={`rarity-pill r-${r.rarity.toLowerCase()}`}>{r.rarity}</span>
                <span>
                  <b>{r.direction === "out" ? "送给 " : ""}{r.other_profile ? <Link to={`/u/${r.other_profile}`}>{r.other}</Link> : r.other}{r.direction === "in" ? " 送你" : ""}</b>
                  {" "}<small className="muted">@{r.other_login}</small>
                  「{r.title}」{serialText(r)}{r.message && <small className="muted"> · {r.message}</small>}
                </span>
                <span className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
                  <small className="muted">{fmtDate(r.created_at)}</small>
                  {r.direction === "in" && <button className="btn small primary" onClick={() => setReply({ login: r.other_login, name: r.other })}>回赠</button>}
                </span>
              </li>
            ))}
          </ul>
        )}
    </div>
  );
}

