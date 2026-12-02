import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";
import { api, errorText } from "../api";
import { useSession } from "../session";
import { fmtBjTime, reducedMotion, useCountdown, vibrate } from "./cards";
import "../quiz.css";

type Tier = "A" | "B" | "C" | "D";
type PrizeKind = "points" | "pack" | "pack_choice" | "sticker_voucher";
interface Ticket { id: string; batch_id: string; seq: number; status: "unused" | "torn"; expires_at: string; tier: Tier | null; pity: boolean; prize: string | null; box_no: number | null; torn_at: string | null; created_at: string; grant_status: string | null; pack_id: string | null; action: PrizeKind | null; pack_choices: string[] | null }
interface State {
  event: { title: string; heading: string; edition: number; badge_name: string; bank_size: number; picture: boolean; preview: boolean; starts_at: string; ends_at: string; reveal_at: string; question_count: number; attempts_per_day: number; pass_points: number; pass_tickets: number; ticket_expires_at: string; pass_correct: number; refill: boolean; fallback_tier: Tier | null; require_verified: boolean; phase: "before" | "live" | "ended"; revealed: boolean };
  server_now: string;
  box: { box_no: number; size: number; left: Record<Tier, number>; per_box: Partial<Record<Tier, number>> };
  tiers: Tier[];
  prizes: Partial<Record<Tier, { name: string; desc: string; kind: PrizeKind }>>;
  lottery: Lottery | null;
  feed: { tier: Tier; prize: string; name: string; at: string }[];
  stats: { passed: number; players: number };
  me: null | { ineligible: string | null; attempts_today: number; attempts_left: number; passed: boolean; best: number | null; active: { id: string; idx: number; total: number } | null; tickets_unused: number; tickets: Ticket[] };
}
interface Question { idx: number; total: number; kind: string; scope_label: string; stem: string; options: { pos: number; letter: string; text: string; img_url?: string; full_url?: string; px?: number; py?: number; fit?: "cover" | "contain" }[]; time_limit_sec: number; deadline_at: string; server_now: string }
interface Lottery { draw_at: string; seed_hash: string; seed_published_at: string | null; drawn: boolean; seed: string | null; tickets: number; pot: number; winners: number; payouts: { first: number; second: number; third: number; rest_each: number }; rule: { base: number; per_ticket: number; cap: number; top: number[]; rest_share: number; top_ratio: number }; my_serial: number | null; wins: { rank: number; name: string; serial: number; points: number; me: boolean }[]; order: number[] }
interface Result { need?: number; perfect?: boolean; lottery?: { serial: number | null; new: boolean } | null; correct: number; total: number; passed: boolean; timeouts: number; rewarded: boolean; points: number; tickets: number; already_rewarded: boolean; attempts_left: number }
interface PackCard { title: string; rarity: string; art_url: string; serial: number; supply: number }
interface TearRes { ticket: Ticket; cards: PackCard[] | null; tickets_unused: number; box: { box_no: number; left: Record<Tier, number> } }

type Prizes = State["prizes"];
const STAMP_IMG: Partial<Record<Tier, string>> = { A: "/quiz/stamp-a.webp", B: "/quiz/stamp-b.webp", C: "/quiz/stamp-c.webp" };
/** 奖品图：按奖品种类（第二届 A 赏是第三弹卡包、C 赏是表情包券……） */
function prizeImg(prizes: Prizes, t: Tier) {
  const k = prizes[t]?.kind;
  if (k === "sticker_voucher") return "/quiz/prize-a.webp";
  if (k === "points") return "/quiz/prize-c.webp";
  if (k === "pack") return t === "A" && prizes.D ? "/cards/pack-s3.webp" : "/cards/pack-s2.webp";
  return "/cards/pack-s2.webp";
}
const SERIES_NAME: Record<string, string> = { s1: "第一弹", s2: "第二弹", s3: "第三弹" };
const pad4 = (n: number) => String(n).padStart(4, "0");
const fmtT = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "");
const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** 数字滚动到目标值 */
function useCountUp(target: number, ms = 900) {
  const [v, setV] = useState(target);
  const from = useRef(0);
  useEffect(() => {
    if (reducedMotion()) { setV(target); from.current = target; return; }
    const a = from.current, t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
      setV(Math.round(a + (target - a) * e));
      if (k < 1) raf = requestAnimationFrame(step); else from.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}
function Num({ n }: { n: number }) { return <>{useCountUp(n)}</>; }

/** 倒计时翻牌：天 / 时 / 分 / 秒 */
function FlipClock({ target, label }: { target: string; label: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t); }, []);
  const ms = Math.max(0, Date.parse(target) - now);
  const parts = [Math.floor(ms / 86400000), Math.floor(ms / 3600000) % 24, Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60];
  return (
    <div className="qz-clock" aria-label={label}>
      <small>{label}</small>
      <div>{parts.map((n, i) => <span key={i} className="qz-flip"><b key={n}>{String(n).padStart(2, "0")}</b><i>{["天", "时", "分", "秒"][i]}</i></span>)}</div>
    </div>
  );
}

/** 撒纸屑庆祝 */
function confetti(n = 60) {
  if (reducedMotion()) return;
  const colors = ["#7fb2ff", "#c7a4ff", "#ff9a8b", "#ffd36b", "#6fdc9a"];
  for (let i = 0; i < n; i++) {
    const el = document.createElement("i");
    el.className = "qz-confetti";
    el.style.background = colors[i % colors.length]!;
    el.style.left = `${Math.random() * 100}vw`;
    document.body.appendChild(el);
    const dx = (Math.random() * 2 - 1) * 120, rot = Math.random() * 900;
    el.animate([{ transform: "translate(0,-20px) rotate(0)", opacity: 1 }, { transform: `translate(${dx}px, 105vh) rotate(${rot}deg)`, opacity: 0.9 }],
      { duration: 1800 + Math.random() * 1400, delay: Math.random() * 400, easing: "cubic-bezier(.25,.6,.4,1)" }).onfinish = () => el.remove();
  }
}

// ── 音效：Web Audio 合成，默认静音 ─────────────────────────────
let actx: AudioContext | null = null;
const soundOn = () => localStorage.getItem("quiz.sound") === "1";
function tone(freq: number, dur: number, type: OscillatorType = "sine", vol = 0.18, slide = 0) {
  if (!soundOn()) return;
  try {
    actx ??= new AudioContext();
    const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime;
    o.type = type; o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(40, freq + slide), t + dur);
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(actx.destination); o.start(t); o.stop(t + dur);
  } catch { /* 不支持 */ }
}
function noise(dur: number, vol = 0.25) {
  if (!soundOn()) return;
  try {
    actx ??= new AudioContext();
    const len = Math.floor(actx.sampleRate * dur), buf = actx.createBuffer(1, len, actx.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = actx.createBufferSource(), f = actx.createBiquadFilter(), g = actx.createGain();
    f.type = "highpass"; f.frequency.value = 1800; g.gain.value = vol; src.buffer = buf;
    src.connect(f).connect(g).connect(actx.destination); src.start();
  } catch { /* 不支持 */ }
}
const sfx = {
  tick: () => tone(1100, 0.05, "square", 0.07),
  right: () => { tone(660, 0.12, "triangle"); window.setTimeout(() => tone(990, 0.18, "triangle"), 110); },
  wrong: () => tone(220, 0.3, "sawtooth", 0.12, -90),
  timeout: () => { tone(400, 0.2, "square", 0.1, -150); window.setTimeout(() => tone(260, 0.3, "square", 0.1, -100), 180); },
  tear: () => noise(0.35),
  prize: (t: Tier) => {
    const notes = t === "A" ? [523, 659, 784, 1047, 1319] : t === "B" ? [523, 659, 784, 1047] : [659, 880];
    notes.forEach((n, i) => window.setTimeout(() => tone(n, 0.25, "triangle", 0.16), i * 90));
  },
};
function SoundToggle() {
  const [on, setOn] = useState(soundOn());
  return <button className="quiz-sound" aria-label={on ? "关闭音效" : "打开音效"} onClick={() => { const n = !on; localStorage.setItem("quiz.sound", n ? "1" : "0"); setOn(n); if (n) tone(880, 0.08); }}>{on ? "🔊" : "🔇"}</button>;
}

// ── 活动首页 ───────────────────────────────────────────────────
export function QuizPage() {
  const { me } = useSession();
  const nav = useNavigate();
  const [st, setSt] = useState<State | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [run, setRun] = useState<{ attemptId: string; q: Question; resumed: boolean } | null>(null);
  const [tearing, setTearing] = useState(false);
  const [voucher, setVoucher] = useState<Ticket | null>(null);
  const [packPick, setPackPick] = useState<Ticket | null>(null);
  const [demo, setDemo] = useState<"fx" | "draw" | null>(null);
  const load = useCallback(async () => {
    try { setSt((await api<State>("GET", "/quiz")).data); } catch (e) { setErr(errorText(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  type Prepared = { images: string[]; payload: string; signature: string };
  const pending = useRef<Prepared | null>(null);
  const busyStart = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const images = useRef(new Map<string, string>());
  const clearImages = useCallback(() => {
    for (const url of images.current.values()) URL.revokeObjectURL(url);
    images.current.clear();
  }, []);
  useEffect(() => () => { controller.current?.abort(); clearImages(); }, [clearImages]);
  const target = st ? (st.event.phase === "before" ? st.event.starts_at : st.event.phase === "live" ? st.event.ends_at : null) : null;
  const cd = useCountdown(target, load);
  if (err) return <div className="empty"><h2>{err}</h2></div>;
  if (!st) return <p className="muted">正在加载…</p>;
  const ev = st.event;
  const m = st.me;
  const start = async () => {
    if (!me) return nav("/login", { state: { from: "/quiz" } });
    if (busyStart.current) return;
    busyStart.current = true;
    const abort = new AbortController();
    controller.current = abort;
    setMsg(null);
    try {
      let body: { payload?: string; signature?: string } = {};
      if (ev.picture) {
        setProgress({ done: 0, total: 0 });
        const prep = pending.current ?? (await api<Prepared>("GET", "/quiz/prepare")).data;
        pending.current = prep;
        const effects = ["ready", "last5", "ball", "right", "wrong", "timeout", "grading", "result-pass", "result-fail", "bg-wide", "bg-tall"];
        const urls = [...new Set([...prep.images, ...effects.map(name => "/quiz/" + name + ".webp")])];
        if (abort.signal.aborted) throw new Error("cancelled");
        const needed = new Set(urls);
        for (const [src, blob] of images.current) if (!needed.has(src)) {
          URL.revokeObjectURL(blob);
          images.current.delete(src);
        }
        let done = images.current.size;
        setProgress({ done, total: urls.length });
        const queue = urls.filter(url => !images.current.has(url));
        async function download() {
          while (queue.length && !abort.signal.aborted) {
            const url = queue.shift()!;
            const timeout = window.setTimeout(() => abort.abort(), 90000);
            let blob: string;
            try {
              const response = await fetch(url, { signal: abort.signal });
              if (!response.ok) throw new Error();
              blob = URL.createObjectURL(await response.blob());
            } finally { window.clearTimeout(timeout); }
            try {
              const image = new Image();
              image.src = blob;
              await image.decode();
              if (abort.signal.aborted) throw new Error("cancelled");
              images.current.set(url, blob);
            } catch (e) { URL.revokeObjectURL(blob); throw e; }
            setProgress({ done: ++done, total: urls.length });
          }
        }
        await Promise.all(Array.from({ length: 4 }, download));
        body = { payload: prep.payload, signature: prep.signature };
      }
      if (abort.signal.aborted) throw new Error("cancelled");
      pending.current = null;
      const r = (await api<{ attempt_id: string; question: Question; resumed: boolean }>("POST", "/quiz/attempts", body)).data;
      setRun({ attemptId: r.attempt_id, q: r.question, resumed: r.resumed });
     } catch (e) {
      abort.abort();
      setMsg(e instanceof Error && e.name !== "ApiError" && !("code" in e) ? "图片准备失败，请检查网络后重试。" : errorText(e));
      void load();
    } finally { busyStart.current = false; setProgress(null); }
  };
  const canStart = ev.phase === "live" && !!m && !m.ineligible && (m.active || m.attempts_left > 0);
  const split = ev.pass_correct < ev.question_count || !!st.lottery;
  const openPrize = (t: Ticket) => (t.action === "pack_choice" ? setPackPick(t) : setVoucher(t));
  const torn = m?.tickets.filter((t) => t.status === "torn") ?? [];
  const boxTotal = st.tiers.reduce((n, t) => n + (st.box.left[t] ?? 0), 0);
  return (
    <div className="stack quiz-page">
      <section className="quiz-hero">
        <picture>
          <source media="(max-width: 640px)" srcSet="/quiz/hero-tall.webp" />
          <img src="/quiz/hero-wide.webp" alt={ev.title} />
        </picture>
        <div className="qz-hero-over">
          <span className="qz-edition">第 {ev.edition} 届</span>
          {ev.phase !== "ended" && target && <FlipClock target={target} label={ev.phase === "before" ? "距离开赛" : "距离截止"} />}
        </div>
        <div className="quiz-hero-bar">
          <b>{ev.title}</b>
          <span className={`quiz-phase ${ev.phase}`}>{ev.phase === "before" ? `${cd.text} 后开始` : ev.phase === "live" ? `进行中 · 剩 ${cd.text}` : "活动已结束"}</span>
          <small className="muted">{fmtBjTime(ev.starts_at)} – {fmtBjTime(ev.ends_at)}（北京时间）</small>
        </div>
      </section>
      {ev.preview && (
        <div className="qz-preview">
          <b>👑 测试预览</b>
          <span>这一届目前只开放给站长和测试成员，不受开始时间限制；其他会员看到的仍是上一届。正式开始时，测试期间的成绩、签箱和彩票统计全部归零重新计算，测试中拿到的奖励保留。</span>
          <div className="quiz-btns">
            <button className="btn small" onClick={() => setDemo("fx")}>看答题动画</button>
            {st.lottery && <button className="btn small" onClick={() => setDemo("draw")}>看开奖动画</button>}
            <button className="btn small" onClick={() => confetti()}>看过关撒花</button>
          </div>
        </div>
      )}
      <NoticeBoard ev={ev} lottery={st.lottery} />
      {msg && <div className="alert error" role="status" onClick={() => setMsg(null)}>{msg}</div>}

      {st.feed.length > 0 && (
        <section className="card quiz-feed" aria-label="中奖墙">
          <img src="/quiz/feed-head.webp" alt="中奖播报" />
          <div className="quiz-feed-track">
            {[...st.feed, ...st.feed].map((f, i) => (
              <span key={i}><span className={`tier-chip ${f.tier.toLowerCase()}`}>{f.tier}</span> {f.name} 撕中 {f.tier} 赏・{f.prize}</span>
            ))}
          </div>
        </section>
      )}

      <div className="quiz-grid">
        <div className="stack">
          <section className="card stack">
            <h2 style={{ margin: 0 }}>{ev.heading}</h2>
            <div className="quiz-stats">
              <div><b>{m ? m.attempts_left : ev.attempts_per_day}</b><small>今天剩余次数</small></div>
              <div><b>{m?.best != null ? `${m.best}/${ev.question_count}` : "—"}</b><small>我的最佳</small></div>
              <div><b><Num n={st.stats.passed} /></b><small>{split ? "全站过关人数" : "全站全对人数"}</small></div>
            </div>
            {m?.ineligible && ev.phase !== "ended" && <div className="alert error">{m.ineligible}</div>}
            {m?.passed && (split
              ? <div className="alert">你已经拿到一番赏（签纸 {ev.pass_tickets} 张）。{st.lottery && (st.lottery.my_serial ? `满分彩票也拿到了（${pad4(st.lottery.my_serial)} 号）。` : `再拿一次 ${ev.question_count} 题全对就能领彩票。`)}</div>
              : <div className="alert">你已经拿到过关奖励（+{ev.pass_points} 积分、签纸 {ev.pass_tickets} 张、「{ev.badge_name}」勋章）。之后再全对只显示成绩。</div>)}
            <button className="btn primary quiz-start" disabled={!!progress || (!!me && !canStart)} onClick={() => void start()}>
              {!me ? "登录后开始挑战" : m?.ineligible && ev.phase === "live" ? "本账号不符合参加资格" : ev.phase === "before" ? "活动还没开始" : ev.phase === "ended" ? "活动已结束" : m?.active ? `继续挑战（第 ${m.active.idx + 1} 题）` : m && m.attempts_left <= 0 ? "今天的次数用完了，明天再来" : "开始挑战"}
            </button>
            {progress && <div className="quiz-preload" role="status"><span aria-hidden="true">🐾</span> 小猫正在收集剧照… {progress.total > 0 && <>{progress.done} / {progress.total} <progress value={progress.done} max={progress.total} /></>}</div>}
            <ul className="quiz-rules">
              <li>每局从 {ev.bank_size} 题里随机抽 {ev.question_count} 题，题目和选项顺序都会打乱。</li>
              {ev.picture
                ? <li>看图选答案：每题 4 张剧照，选出题目问的那一张，每题 20 秒，超时算答错。点图上的 🔍 可以放大看。答题时只提示对或错，不显示正确答案。</li>
                : <li>单集题 20 秒、跨集题 25 秒，超时算答错。答题时只提示对或错，不显示正确答案。</li>}
              {split ? (
                <>
                  <li><b>答对 {ev.pass_correct} 题以上</b>：一番赏签纸 {ev.pass_tickets} 张（整个活动限领一次，第一次达到就发）。</li>
                  <li><b>{ev.question_count} 题全对</b>：满分彩票 1 张 + 「{ev.badge_name}」勋章（整个活动限领一次）。第一次就全对的，一番赏和彩票都拿得到。</li>
                </>
              ) : <li><b>{ev.question_count} 题全对</b>：+{ev.pass_points} 积分 + 一番赏签纸 {ev.pass_tickets} 张 + 「{ev.badge_name}」勋章（每个账号限一次，勋章显示在个人主页）。</li>}
              <li>每天可挑战 {ev.attempts_per_day} 次，北京时间 0 点重置，{fmtBjTime(ev.ends_at)} 截止。中途离开，计时照常进行。</li>
              {ev.require_verified && <li>参加资格：活动开始前已注册、且已完成邮箱验证的账号。</li>}
              <li>签纸有效期到 {fmtBjTime(ev.ticket_expires_at)}，可以留着慢慢撕。</li>
              <li>正确答案与解析在 {fmtBjTime(ev.reveal_at)} 活动结束后公开。</li>
            </ul>
            {ev.revealed && <Link className="btn" to="/quiz/answers">查看正确答案与解析</Link>}
            {ev.phase === "ended" && <Link className="btn" to="/quiz/history">历届纪录</Link>}
          </section>

          {m && (m.tickets.length > 0) && (
            <section className="card stack">
              <div className="quiz-tickets">
                <div className="slip-mini" aria-hidden />
                <div style={{ flex: 1 }}>
                  <h2 style={{ margin: 0 }}>我的签纸</h2>
                  <small className="muted">剩余 <b>{m.tickets_unused}</b> 张 · 已撕 {torn.length} 张</small>
                </div>
                <button className="btn primary" disabled={!m.tickets_unused} onClick={() => setTearing(true)}>{m.tickets_unused ? "去撕签纸" : "已撕完"}</button>
              </div>
              {torn.length > 0 && (
                <>
                  <h3 style={{ margin: "4px 0 0" }}>奖励记录</h3>
                  <ul className="quiz-log">
                    {torn.map((t) => (
                      <li key={t.id}>
                        <span className={`tier-chip ${t.tier!.toLowerCase()}`}>{t.tier}</span>
                        <span>{t.prize}{t.pity && <small className="muted">（保底）</small>}<br /><small className="muted">{fmtT(t.torn_at)}{t.box_no ? ` · 第 ${t.box_no} 箱` : " · 签箱已空的保底奖"}</small></span>
                        {t.action
                          ? <button className="btn small primary" onClick={() => openPrize(t)}>{t.action === "pack_choice" ? "选卡包" : "去兑换"}</button>
                          : <span className={`st ${t.grant_status === "已过期" ? "off" : ""}`}>{t.grant_status}</span>}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
        </div>

        <div className="stack">
          <section className="card stack">
            <h2 style={{ margin: 0 }}>一番赏奖池{ev.refill ? ` · 第 ${st.box.box_no} 箱` : ""}</h2>
            <div className="qz-tiers">
              {st.tiers.map((t, i) => (
                <div key={t} className={`qz-tier qz-tier-${t.toLowerCase()}${(st.box.left[t] ?? 0) === 0 ? " out" : ""}`} style={{ animationDelay: `${i * 0.08}s` }}>
                  <span className={`tier-chip ${t.toLowerCase()}`}>{t}</span>
                  <img src={prizeImg(st.prizes, t)} alt="" loading="lazy" />
                  <b>{st.prizes[t]?.name}</b>
                  <small><Num n={st.box.left[t] ?? 0} /> / {st.box.per_box[t]} 张</small>
                </div>
              ))}
            </div>
            <div className="quiz-box">
              <img src="/quiz/box.webp" alt="一番赏签箱" />
              <div>
                {st.tiers.map((t) => (
                  <div key={t} className="quiz-box-row">
                    <span className={`tier-${t.toLowerCase()}`}><b>{t} 赏</b></span>
                    <span className="bar"><i className={`bar-${t.toLowerCase()}`} style={{ width: `${((st.box.left[t] ?? 0) / (st.box.per_box[t] ?? 1)) * 100}%` }} /></span>
                    <span>{st.box.left[t] ?? 0} / {st.box.per_box[t]}</span>
                  </div>
                ))}
                <small className="muted">{ev.refill ? "本箱" : "签箱"}还剩 {boxTotal} / {st.box.size} 张</small>
              </div>
            </div>
            <ul className="quiz-rules">
              {st.tiers.map((t) => <li key={t}><b className={`tier-${t.toLowerCase()}`}>{t} 赏 · {st.prizes[t]?.name}</b>：{st.prizes[t]?.desc}（{ev.refill ? "每箱" : "共"} {st.box.per_box[t]} 张）</li>)}
              {ev.refill
                ? <li>每箱 {st.box.size} 张，撕开那一刻按本箱剩余张数抽，抽中就从箱里扣掉；一箱撕完自动开下一箱。</li>
                : <li>签箱共 {st.box.size} 张，撕开那一刻按剩余张数抽，抽中就扣掉；全部抽完后，之后过关的一律得 {ev.fallback_tier} 赏。</li>}
              {ev.pass_tickets > 1 && <li>保底：同一批 {ev.pass_tickets} 张里前 {ev.pass_tickets - 1} 张都是 C 赏，第 {ev.pass_tickets} 张必出 B 赏以上（A、B 赏都抽完时除外）。</li>}
            </ul>
          </section>
          {st.lottery && <LotteryCard lot={st.lottery} questionCount={ev.question_count} />}
        </div>
      </div>

      {demo === "fx" && createPortal(<FxDemo onClose={() => setDemo(null)} />, document.body)}
      {demo === "draw" && st.lottery && createPortal(<DrawShow lot={st.lottery} sample onClose={() => setDemo(null)} />, document.body)}
      {run && createPortal(<QuizRun images={images.current} attemptId={run.attemptId} first={run.q} resumed={run.resumed} onClose={(goTear) => { setRun(null); clearImages(); void load(); if (goTear) setTearing(true); }} />, document.body)}
      {tearing && m && createPortal(<TearStage prizes={st.prizes} unused={m.tickets_unused} onClose={() => { setTearing(false); void load(); }} onVoucher={(t) => { setTearing(false); void load(); openPrize(t); }} />, document.body)}
      {packPick && createPortal(<PackPickDialog ticket={packPick} onClose={(done) => { setPackPick(null); if (done) setMsg(done); void load(); }} />, document.body)}
      {voucher && createPortal(<VoucherDialog ticket={voucher} onClose={(done) => { setVoucher(null); if (done) setMsg(done); void load(); }} />, document.body)}
    </div>
  );
}

// ── 答题 ──────────────────────────────────────────────────────
function QuizRun({ images, attemptId, first, resumed, onClose }: { images: Map<string, string>; attemptId: string; first: Question; resumed: boolean; onClose: (goTear: boolean) => void }) {
  const [phase, setPhase] = useState<"count" | "q" | "grading" | "result">(resumed ? "q" : "count");
  const [count, setCount] = useState(3);
  const [q, setQ] = useState(first);
  const [picked, setPicked] = useState<number | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const [fb, setFb] = useState<"right" | "wrong" | "timeout" | null>(null);
  const [left, setLeft] = useState(first.time_limit_sec);
  const [result, setResult] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [marks, setMarks] = useState<Record<number, "right" | "wrong" | "timeout">>({});
  const [streak, setStreak] = useState(0);
  const offset = useRef(0);
  const busy = useRef(false);
  const lastTick = useRef(-1);

  useEffect(() => { offset.current = Date.parse(q.server_now) - Date.now(); lastTick.current = -1; }, [q]);
  // 3、2、1、开始
  useEffect(() => {
    if (phase !== "count") return;
    let n = 3;
    sfx.tick();
    const t = window.setInterval(() => {
      n -= 1; setCount(n);
      if (n > 0) sfx.tick(); else if (n === 0) tone(1320, 0.2, "triangle");
      if (n < 0) { window.clearInterval(t); void refresh(); }
    }, 600);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);
  // 倒数结束才开始计时：重新拿一次题（服务器的计时从开局就开始了，这里同步剩余时间）
  async function refresh() {
    try {
      const r = (await api<{ attempt_id: string | null; question: Question | null }>("GET", "/quiz/attempts/current")).data;
      if (r.question) { setQ(r.question); setPhase("q"); } else { setPhase("grading"); await submit(null, true); }
    } catch (e) { setErr(errorText(e)); }
  }
  // 倒计时
  useEffect(() => {
    if (phase !== "q") return;
    const t = window.setInterval(() => {
      const ms = Date.parse(q.deadline_at) - (Date.now() + offset.current);
      const s = Math.max(0, Math.ceil(ms / 1000));
      setLeft(s);
      if (s <= 5 && s > 0 && s !== lastTick.current && picked === null) { lastTick.current = s; sfx.tick(); vibrate(15); }
      if (ms <= 0 && picked === null && !busy.current) void submit(null);
    }, 200);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, q, picked]);

  async function submit(pos: number | null, silent = false) {
    if (busy.current) return;
    busy.current = true;
    setPicked(pos ?? -1);
    try {
      const r = (await api<{ correct: boolean; timed_out: boolean; next: Question | null; result: Result | null }>("POST", `/quiz/attempts/${attemptId}/answer`, { idx: q.idx, pos })).data;
      if (!silent) {
        const kind = r.timed_out ? "timeout" : r.correct ? "right" : "wrong";
        setFb(kind);
        setMarks((m) => ({ ...m, [q.idx]: kind }));
        setStreak((n) => (kind === "right" ? n + 1 : 0));
        sfx[kind]();
        vibrate(kind === "right" ? 20 : [30, 40, 30]);
        await sleep(kind === "timeout" ? 900 : 800);
      }
      setFb(null);
      if (r.next) { setQ(r.next); setPicked(null); setLeft(r.next.time_limit_sec); }
      else {
        setPhase("grading");
        await sleep(1200);
        setResult(r.result);
        setPhase("result");
        if (r.result?.passed) { sfx.prize(r.result.perfect ? "A" : "B"); confetti(r.result.perfect ? 120 : 60); }
      }
    } catch (e) {
      setErr(errorText(e));
      // 题目已经被服务器换掉（例如离开太久）：重新同步
      try { const c = (await api<{ question: Question | null }>("GET", "/quiz/attempts/current")).data; if (c.question) { setQ(c.question); setPicked(null); } } catch { /* 忽略 */ }
    } finally { busy.current = false; }
  }

  const ringR = 38, circ = 2 * Math.PI * ringR;
  const frac = Math.max(0, Math.min(1, left / q.time_limit_sec));
  const hot = left <= 5 && phase === "q" && picked === null;
  return (
    <div className="quiz-stage" role="dialog" aria-label="答题">
      <SoundToggle />
      {phase !== "result" && <button className="quiz-close" onClick={() => { if (confirm("离开后计时照常进行，没答的题会算超时。确定离开吗？")) onClose(false); }}>‹ 离开</button>}
      {err && <div className="alert error" style={{ position: "absolute", top: 56 }} onClick={() => setErr(null)}>{err}</div>}
      {phase === "count" && (count > 0 ? <div key={count} className="quiz-count">{count}</div> : <img key="go" className="quiz-ready-img" src={images.get("/quiz/ready.webp") ?? "/quiz/ready.webp"} alt="开始" />)}
      {phase === "q" && (
        <div className="quiz-q">
          <div className="quiz-top">
            <div className="quiz-progress">
              <span>第 <b>{q.idx + 1}</b> / {q.total} 题</span>
              <div className="bar"><i style={{ width: `${((q.idx + (picked !== null ? 1 : 0)) / q.total) * 100}%` }} /></div>
              <div className="qz-dots" aria-hidden>
                {Array.from({ length: q.total }, (_, i) => <i key={i} className={marks[i] ?? (i === q.idx ? "cur" : "")} />)}
              </div>
            </div>
            {streak >= 3 && <div key={streak} className="qz-combo">连对 ×{streak}</div>}
            <div className={`quiz-ring${hot ? " hot" : ""}`} aria-label={`剩余 ${left} 秒`}>
              {hot && <img className="quiz-last5" src={images.get("/quiz/last5.webp") ?? "/quiz/last5.webp"} alt="" style={{ position: "absolute", inset: "auto", right: 88, top: -4, width: 88, height: "auto" }} />}
              <svg viewBox="0 0 86 86" width="86" height="86" aria-hidden>
                <defs><linearGradient id="quiz-cp" x1="0" x2="1"><stop offset="0" stopColor="#7fb2ff" /><stop offset=".52" stopColor="#c7a4ff" /><stop offset="1" stopColor="#ff9a8b" /></linearGradient></defs>
                <circle className="bg" cx="43" cy="43" r={ringR} />
                <circle className="fg" cx="43" cy="43" r={ringR} strokeDasharray={circ} strokeDashoffset={circ * (1 - frac)} />
              </svg>
              <img src={images.get("/quiz/ball.webp") ?? "/quiz/ball.webp"} alt="" />
              <b>{left}</b>
            </div>
          </div>
          <div key={q.idx} className="stack quiz-slide" style={{ gap: 14 }}>
            <div className="quiz-card">
              <span className="scope">{q.scope_label}{q.kind === "cross" ? " · 跨集" : ""}</span>
              <p className="stem">{q.stem}</p>
            </div>
            <div className={`quiz-opts${q.options[0]?.img_url ? " pic" : ""}`}>
              {q.options.map((o) => {
                const mine = picked === o.pos;
                const cls = mine && fb === "right" ? " ok" : mine && fb === "wrong" ? " ng" : picked !== null && !mine ? " dim" : "";
                if (o.img_url) return (
                  <div key={o.pos} className={`quiz-opt quiz-pic${cls}`}>
                    <button className="quiz-pic-btn" disabled={picked !== null} onClick={() => void submit(o.pos)} aria-label={`${o.letter} ${o.text}`}>
                      <img src={images.get(o.img_url) ?? o.img_url} alt={o.text} draggable={false} style={{ objectFit: o.fit ?? "cover", objectPosition: `${o.px ?? 50}% ${o.py ?? 50}%` }} />
                      <span className="lt">{o.letter}</span>
                    </button>
                    <button className="quiz-zoom" aria-label="放大" onClick={() => setZoom(images.get(o.full_url ?? o.img_url!) ?? o.full_url ?? o.img_url!)}>🔍</button>
                  </div>
                );
                return (
                  <button key={o.pos} className={`quiz-opt${cls}`} disabled={picked !== null} onClick={() => void submit(o.pos)}>
                    <span className="lt">{o.letter}</span><span>{o.text}</span>
                  </button>
                );
              })}
            </div>
            {zoom && <div className="quiz-zoom-layer" role="dialog" aria-label="放大图" onClick={() => setZoom(null)}><img src={zoom} alt="" /></div>}
          </div>
          {fb && <img className="quiz-fb" src={images.get(`/quiz/${fb}.webp`) ?? `/quiz/${fb}.webp`} alt={fb === "right" ? "答对" : fb === "wrong" ? "答错" : "超时"} />}
        </div>
      )}
      {phase === "grading" && <div className="quiz-grading" style={{ textAlign: "center" }}><img src={images.get("/quiz/grading.webp") ?? "/quiz/grading.webp"} alt="判卷中" /><p>判卷中…</p></div>}
      {phase === "result" && result && (
        <div className="quiz-result">
          <img src={images.get(result.passed ? "/quiz/result-pass.webp" : "/quiz/result-fail.webp") ?? (result.passed ? "/quiz/result-pass.webp" : "/quiz/result-fail.webp")} alt="" />
          <div className="score">{result.correct}/{result.total}</div>
          {result.lottery?.new && result.lottery.serial && (
            <div className="alert" style={{ textAlign: "center" }}>🎟️ 满分！获得彩票 <b>{pad4(result.lottery.serial)}</b> 号，开奖时间见活动页</div>
          )}
          {result.passed && result.rewarded && (
            <>
              <h2 style={{ margin: 0 }}>{result.need != null && result.need < result.total ? `答对 ${result.correct} 题，过关！` : `全部答对！+${result.points} 积分`}</h2>
              <div className="quiz-fly">{Array.from({ length: result.tickets }, (_, i) => <i key={i} style={{ animationDelay: `${i * 0.12}s` }} />)}</div>
              <p className="muted" style={{ margin: 0 }}>{result.tickets} 张一番赏签纸已放进「我的签纸」</p>
              <div className="quiz-btns"><button className="btn primary" onClick={() => onClose(true)}>马上去撕</button><button className="btn" onClick={() => onClose(false)}>稍后再撕</button></div>
            </>
          )}
          {result.passed && !result.rewarded && <><h2 style={{ margin: 0 }}>{result.perfect ? "全部答对！" : `答对 ${result.correct} 题`}</h2><p className="muted" style={{ margin: 0 }}>{result.lottery && !result.lottery.new && result.perfect ? "一番赏和彩票每个账号各领一次，这次只记录成绩。" : result.lottery && !result.lottery.serial ? `一番赏已经领过了；${result.total} 题全对还能领彩票。` : "过关奖励每个账号只发一次，这次只记录成绩。"}</p><button className="btn primary" onClick={() => onClose(false)}>回活动页</button></>}
          {!result.passed && (
            <>
              <h2 style={{ margin: 0 }}>答对 {result.correct} 题{result.timeouts ? `（超时 ${result.timeouts} 题）` : ""}</h2>
              <p className="muted" style={{ margin: 0 }}>{result.attempts_left > 0 ? `今天还能挑战 ${result.attempts_left} 次，答对 ${result.need ?? result.total} 题就能拿奖励。` : "今天的次数用完了，明天 0 点再来。"}</p>
              <div className="quiz-btns">
                {result.attempts_left > 0 && <button className="btn primary" onClick={() => onClose(false)}>再挑战一次</button>}
                <button className="btn" onClick={() => onClose(false)}>回活动页</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ── 撕签纸 ─────────────────────────────────────────────────────
function burst(x: number, y: number) {
  if (reducedMotion()) return;
  const n = 6 + Math.floor(Math.random() * 5);
  for (let i = 0; i < n; i++) {
    const el = document.createElement("img");
    el.src = `/quiz/bit-${(i % 6) + 1}.webp`;
    el.className = "slip-bit";
    el.style.left = `${x}px`; el.style.top = `${y}px`;
    document.body.appendChild(el);
    const dx = (Math.random() * 2 - 0.6) * 160, up = 80 + Math.random() * 120, rot = (Math.random() * 2 - 1) * 540;
    el.animate([
      { transform: "translate(-50%, -50%) rotate(0) scale(1)", opacity: 1 },
      { transform: `translate(calc(-50% + ${dx * 0.6}px), calc(-50% - ${up}px)) rotate(${rot * 0.5}deg) scale(1)`, opacity: 1, offset: 0.35 },
      { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${up * 1.2}px)) rotate(${rot}deg) scale(.7)`, opacity: 0 },
    ], { duration: 800 + Math.random() * 200, easing: "cubic-bezier(.2,.6,.4,1)" }).onfinish = () => el.remove();
  }
}

function TearStage({ prizes, unused, onClose, onVoucher }: { prizes: Prizes; unused: number; onClose: () => void; onVoucher: (t: Ticket) => void }) {
  const [left, setLeft] = useState(unused);
  const [stage, setStage] = useState<"idle" | "tearing" | "open" | "stamped" | "revealed">("idle");
  const [res, setRes] = useState<TearRes | null>(null);
  const [batch, setBatch] = useState<TearRes[]>([]);
  const [auto, setAuto] = useState(false);
  const [summary, setSummary] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const top = useRef<HTMLImageElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const skip = useRef(false);

  const tear = useCallback(async () => {
    if (stage !== "idle") return;
    setStage("tearing");
    skip.current = false;
    try {
      const r = (await api<TearRes>("POST", "/quiz/tickets/tear", {})).data;
      const fast = reducedMotion() || skip.current;
      sfx.tear(); vibrate(25);
      const rect = wrap.current?.getBoundingClientRect();
      if (rect) burst(rect.left + rect.width * 0.75, rect.top + rect.height * 0.18);
      top.current?.animate([
        { transform: top.current.style.transform || "none" },
        { transform: "translate(160%, -120%) rotate(55deg)", opacity: 0 },
      ], { duration: fast ? 150 : 600, easing: "cubic-bezier(.3,.6,.4,1)", fill: "forwards" });
      await sleep(fast ? 150 : 450);
      setRes(r);
      setStage("open");
      await sleep(fast ? 200 : 600);
      setStage("stamped");
      wrap.current?.parentElement?.classList.add("quiz-shake-screen");
      window.setTimeout(() => wrap.current?.parentElement?.classList.remove("quiz-shake-screen"), 260);
      vibrate(r.ticket.tier === "A" ? [40, 60, 40] : 30);
      await sleep(fast ? 150 : 350);
      setStage("revealed");
      sfx.prize(r.ticket.tier!);
      setLeft(r.tickets_unused);
      setBatch((b) => [...b, r]);
    } catch (e) { setErr(errorText(e)); setStage("idle"); setAuto(false); }
  }, [stage]);

  const next = () => {
    setRes(null);
    if (top.current) { top.current.getAnimations().forEach((a) => a.cancel()); top.current.style.transform = ""; }
    setStage("idle");
  };
  // 一键撕完：按顺序播放，每张停 1.2 秒
  useEffect(() => {
    if (!auto) return;
    if (stage === "idle" && left > 0) { void tear(); return; }
    if (stage === "revealed") {
      const t = window.setTimeout(() => { if (left > 0) next(); else { setAuto(false); setSummary(true); } }, skip.current ? 300 : 1200);
      return () => window.clearTimeout(t);
    }
  }, [auto, stage, left, tear]);

  // 拖拉环：往右拖超过 35% 宽度就撕开；直接点一下也会自动撕
  const onDown = (e: RPointerEvent) => { if (stage !== "idle" || auto) return; drag.current = { x: e.clientX, y: e.clientY }; (e.target as HTMLElement).setPointerCapture?.(e.pointerId); };
  const onMove = (e: RPointerEvent) => {
    if (!drag.current || !top.current || !wrap.current) return;
    const dx = Math.max(0, e.clientX - drag.current.x), w = wrap.current.clientWidth;
    top.current.style.transform = `translate(${dx * 0.5}px, ${-dx * 0.15}px) rotate(${Math.min(40, (dx / w) * 50)}deg)`;
    if (dx > w * 0.35) { drag.current = null; void tear(); }
  };
  const onUp = (e: RPointerEvent) => {
    if (!drag.current) return;
    const moved = Math.abs(e.clientX - drag.current.x);
    drag.current = null;
    if (moved < 8) void tear();
    else if (top.current) top.current.style.transform = "";
  };

  const t = res?.ticket;
  return (
    <div className="quiz-stage" role="dialog" aria-label="一番赏">
      <SoundToggle />
      <button className="quiz-close" onClick={onClose}>‹ 返回</button>
      {err && <div className="alert error" style={{ position: "absolute", top: 56 }} onClick={() => setErr(null)}>{err}</div>}
      {summary ? (
        <div className="stack" style={{ alignItems: "center", gap: 14 }}>
          <h2 style={{ margin: 0 }}>这次撕开 {batch.length} 张</h2>
          <div className="tear-summary">
            {batch.map((b) => (
              <div key={b.ticket.id}>
                <img src={prizeImg(prizes, b.ticket.tier!)} alt="" />
                <span className={`tier-chip ${b.ticket.tier!.toLowerCase()}`}>{b.ticket.tier}</span><br />{b.ticket.prize}
              </div>
            ))}
          </div>
          <p className="muted" style={{ margin: 0 }}>积分和卡包已到账；兑换券、任选券在「奖励记录」里使用。</p>
          <div className="quiz-btns">
            {batch.find((b) => b.ticket.action) && <button className="btn primary" onClick={() => onVoucher(batch.find((b) => b.ticket.action)!.ticket)}>去使用</button>}
            {batch.some((b) => b.ticket.pack_id) && <Link className="btn" to="/cards/album" onClick={onClose}>看我的票根</Link>}
            <button className="btn" onClick={onClose}>完成</button>
          </div>
        </div>
      ) : (
        <>
          <div className="stack" style={{ alignItems: "center", gap: 0 }}>
            <div ref={wrap} className={`slip-wrap ${stage === "idle" ? "idle" : ""} ${["open", "stamped", "revealed"].includes(stage) ? "open" : ""} ${["stamped", "revealed"].includes(stage) ? "stamped" : ""} ${stage === "revealed" ? "revealed" : ""} ${t ? `tier-${t.tier!.toLowerCase()}` : ""}`}
              onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onClick={() => { if (stage === "tearing") skip.current = true; }}>
              <img className="slip-glow" src="/quiz/glow.webp" alt="" />
              <img className="slip-inner" src="/quiz/slip-inner.webp" alt="" />
              {t && (STAMP_IMG[t.tier!] ? <img className="slip-stamp" src={STAMP_IMG[t.tier!]} alt={`${t.tier} 赏`} /> : <span className="slip-stamp slip-stamp-text">{t.tier} 赏</span>)}
              {t && <img className="slip-prize" src={prizeImg(prizes, t.tier!)} alt={t.prize ?? ""} />}
              <img className="slip-body" src="/quiz/slip-body.webp" alt="" />
              <img ref={top} className="slip-top" src="/quiz/slip-top.webp" alt="" />
              {stage === "idle" && left > 0 && <span className="slip-hint">👉 按住拉环往右拖，或点一下</span>}
            </div>
          </div>
          <div className="tear-info">
            {stage === "revealed" && t ? (
              <>
                <h2>恭喜获得 <span className={`tier-${t.tier!.toLowerCase()}`}>{t.tier} 赏</span>・{t.prize}</h2>
                <small className="muted">{t.pity ? "保底触发 · " : ""}{t.action === "sticker_voucher" ? "兑换券已放进奖励记录，可任选一套表情包" : t.action === "pack_choice" ? "任选券已放进奖励记录，选一弹就当场开包" : "已到账"}</small>
                {res?.cards && <div className="tear-cards">{res.cards.map((c, i) => <img key={i} src={c.art_url} alt={`${c.rarity} ${c.title}`} title={`${c.rarity} ${c.title}`} />)}</div>}
                {!auto && (
                  <div className="quiz-btns">
                    {left > 0 && <button className="btn primary" onClick={next}>再撕一张（剩 {left}）</button>}
                    {left > 1 && <button className="btn" onClick={() => { next(); setAuto(true); }}>一键撕完</button>}
                    {t.action && <button className="btn" onClick={() => onVoucher(t)}>去使用</button>}
                    {t.pack_id && <Link className="btn" to="/cards/album" onClick={onClose}>看我的票根</Link>}
                    {left === 0 && <button className="btn" onClick={() => setSummary(true)}>看汇总</button>}
                  </div>
                )}
                {auto && <button className="btn small" onClick={() => { skip.current = true; }}>跳过动画</button>}
              </>
            ) : (
              <>
                <h2>剩余签纸 {left} 张</h2>
                {stage === "idle" && left > 1 && !auto && <button className="btn" onClick={() => setAuto(true)}>一键撕完</button>}
                {left === 0 && batch.length === 0 && <p className="muted">没有可以撕的签纸了</p>}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ── A 赏：挑一套贴图 ───────────────────────────────────────────
function VoucherDialog({ ticket, onClose }: { ticket: Ticket; onClose: (done?: string) => void }) {
  const [opts, setOpts] = useState<{ id: string; title: string; cost: number; cover_url: string | null }[] | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { void api<typeof opts>("GET", "/quiz/vouchers/options").then((r) => setOpts(r.data)).catch((e) => setErr(errorText(e))); }, []);
  const redeem = async () => {
    if (!pick) return;
    setBusy(true);
    try {
      const r = (await api<{ title: string; code: string }>("POST", `/quiz/tickets/${ticket.id}/voucher`, { reward_id: pick })).data;
      onClose(`已兑换「${r.title}」，可以到积分商城「我的兑换」下载。`);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="sheet-backdrop" onClick={() => onClose()}>
      <div className="sheet" role="dialog" aria-label="贴图兑换券" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head"><b>{ticket.tier} 赏 · 贴图兑换券</b><button className="btn small ghost" onClick={() => onClose()}>关闭</button></div>
        <p className="muted">任选一套贴图，免积分兑换。兑换后在积分商城「我的兑换」下载。有效期到 {fmtBjTime(ticket.expires_at)}。</p>
        {err && <div className="alert error">{err}</div>}
        {!opts ? <p className="muted">正在加载…</p> : opts.length === 0 ? <p className="muted">目前没有可以兑换的贴图（你可能都已经拥有了）。</p> : (
          <div className="tear-summary" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))", width: "100%", maxHeight: "48dvh", overflowY: "auto", overscrollBehavior: "contain", WebkitOverflowScrolling: "touch", touchAction: "pan-y" }}>
            {opts.map((o) => (
              <button key={o.id} type="button" className={`card${pick === o.id ? " picked" : ""}`} style={{ padding: 8, textAlign: "center", outline: pick === o.id ? "2px solid var(--accent)" : "none" }} onClick={() => setPick(o.id)}>
                {o.cover_url && <img src={o.cover_url} alt="" style={{ width: "100%", borderRadius: 8 }} />}
                <small>{o.title}</small><br /><small className="muted">原价 {o.cost} 积分</small>
              </button>
            ))}
          </div>
        )}
        <div className="row" style={{ marginTop: 12, position: "sticky", bottom: 0, paddingBottom: "env(safe-area-inset-bottom)" }}><button className="btn primary block" disabled={!pick || busy} onClick={() => void redeem()}>{pick ? "免积分兑换" : "先选一套贴图"}</button></div>
      </div>
    </div>
  );
}

// ── 活动结束后：答案与解析 ─────────────────────────────────────
export function QuizAnswersPage() {
  const [rows, setRows] = useState<{ id: string; scope_label: string; stem: string; options: string[]; answer: string; explanation: string }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const ev = new URLSearchParams(window.location.search).get("event");
  useEffect(() => { void api<typeof rows>("GET", `/quiz/answers${ev ? `?event=${encodeURIComponent(ev)}` : ""}`).then((r) => setRows(r.data)).catch((e) => setErr(errorText(e))); }, []);
  if (err) return <div className="empty"><h2>{err}</h2><Link className="btn" to="/quiz">回活动页</Link></div>;
  if (!rows) return <p className="muted">正在加载…</p>;
  return (
    <div className="stack quiz-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h1 style={{ margin: 0 }}>正确答案与解析</h1><Link className="btn small" to="/quiz/history">历届纪录</Link></div>
      {rows.map((q, i) => (
        <section key={q.id} className="card stack" style={{ gap: 6 }}>
          <small className="muted">{i + 1}. {q.scope_label}</small>
          <b>{q.stem}</b>
          <div>答案：<b style={{ color: "#6fdc9a" }}>{q.answer}</b></div>
          {q.explanation && <p className="muted" style={{ margin: 0 }}>{q.explanation}</p>}
        </section>
      ))}
    </div>
  );
}

// ── 历届存档 ───────────────────────────────────────────────────
interface Edition {
  event_id: string; edition: number; title: string; starts_at: string; ends_at: string; badge_name: string | null;
  config: { question_count: number; pass_points: number; pass_tickets: number };
  stats: { players: number; attempts: number; passed: number; torn: number; tier_a: number; tier_b: number; tier_c: number; tier_d?: number; lottery?: number } | null;
  me: null | { attempts: number; best: number | null; passed: boolean; passed_at: string | null; prizes: { tier: Tier; prize: string; at: string }[] };
}
const fmtD = (s: string) => new Date(s).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric" });

export function QuizHistoryPage() {
  const [rows, setRows] = useState<Edition[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { void api<Edition[]>("GET", "/quiz/history").then((r) => setRows(r.data)).catch((e) => setErr(errorText(e))); }, []);
  if (err) return <div className="empty"><h2>{err}</h2></div>;
  if (!rows) return <p className="muted">正在加载…</p>;
  return (
    <div className="stack quiz-page">
      <h1 style={{ margin: 0 }}>答题赏 · 历届纪录</h1>
      {rows.length === 0 && <div className="empty">还没有已结束的届次。</div>}
      {rows.map((e) => (
        <section key={e.event_id} className="card stack" style={{ gap: 8 }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <b>第 {e.edition} 届 · {e.title}</b>
            <small className="muted">{fmtD(e.starts_at)} – {fmtD(e.ends_at)}</small>
          </div>
          {e.stats && <div className="muted">{e.stats.players} 人参加 · 共 {e.stats.attempts} 局 · {e.stats.lottery ? `${e.stats.passed} 人过关、${e.stats.lottery} 人满分` : `${e.stats.passed} 人 ${e.config.question_count} 题全对`} · 撕出 A 赏 {e.stats.tier_a} / B 赏 {e.stats.tier_b} / C 赏 {e.stats.tier_c}{e.stats.tier_d ? ` / D 赏 ${e.stats.tier_d}` : ""}</div>}
          {e.me && (e.me.attempts > 0 ? (
            <div className="stack" style={{ gap: 4 }}>
              <div>我的成绩：挑战 {e.me.attempts} 局，最佳 {e.me.best ?? 0}/{e.config.question_count}{e.me.passed ? ` · 全对过关（${fmtT(e.me.passed_at)}）` : ""}{e.me.passed && e.badge_name ? ` · 勋章「${e.badge_name}」` : ""}</div>
              {e.me.prizes.length > 0 && <div className="muted">我撕到的奖：{e.me.prizes.map((p) => `${p.tier} 赏 ${p.prize}`).join("、")}</div>}
            </div>
          ) : <div className="muted">我没有参加这一届。</div>)}
          <div className="row"><Link className="btn small" to={`/quiz/answers?event=${encodeURIComponent(e.event_id)}`}>看题目与答案</Link></div>
        </section>
      ))}
    </div>
  );
}

// ── 满分彩票 ───────────────────────────────────────────────────
function LotteryCard({ lot, questionCount }: { lot: Lottery; questionCount: number }) {
  const [verify, setVerify] = useState(false);
  const [show, setShow] = useState(false);
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return (
    <section className="card stack qz-lottery">
      <h2 style={{ margin: 0 }}>🎟️ 满分彩票 · 公开开奖</h2>
      <div className="qz-pot">
        <small>{lot.drawn ? "本届奖池（已开奖）" : "目前奖池 · 人越多越高"}</small>
        <b><Num n={lot.pot} /><i>积分</i></b>
        <div className="qz-pot-bar"><span style={{ width: `${Math.min(100, (lot.pot / lot.rule.cap) * 100)}%` }} /></div>
        <small>{lot.pot >= lot.rule.cap ? "已达封顶" : `距封顶 ${lot.rule.cap} 还差 ${Math.ceil((lot.rule.cap - lot.pot) / lot.rule.per_ticket)} 张彩票`}</small>
      </div>
      <div className="qz-podium">
        <div className="p2"><small>第 2 名</small><b><Num n={lot.payouts.second} /></b></div>
        <div className="p1"><small>第 1 名</small><b><Num n={lot.payouts.first} /></b></div>
        <div className="p3"><small>第 3 名</small><b><Num n={lot.payouts.third} /></b></div>
      </div>
      <div className="quiz-stats">
        <div><b><Num n={lot.tickets} /></b><small>已发彩票</small></div>
        <div><b>{lot.winners}</b><small>得奖名额</small></div>
        <div>{lot.my_serial ? <span className="qz-stub">{pad4(lot.my_serial)}</span> : <b>—</b>}<small>我的彩票号</small></div>
      </div>
      {!lot.drawn && <FlipClock target={lot.draw_at} label="距离开奖" />}
      {!lot.drawn ? (
        <>
          <ul className="quiz-rules">
            <li>{questionCount} 题全对就得 1 张彩票（每人限 1 张），按领取先后编号。</li>
            <li>奖池会随彩票增加：<b>{lot.rule.base} + {lot.rule.per_ticket} × 彩票张数</b>，最高 {lot.rule.cap} 积分。</li>
            <li>第 1 名得奖池 {pct(lot.rule.top[0]!)}、第 2 名 {pct(lot.rule.top[1]!)}、第 3 名 {pct(lot.rule.top[2]!)}；其余 {pct(lot.rule.rest_share)} 由第 4 名到前 {pct(lot.rule.top_ratio)} 的人平分。一人只会中一个名次。</li>
            <li>照目前 {lot.tickets} 张估算：第 1 名 {lot.payouts.first}、第 2 名 {lot.payouts.second}、第 3 名 {lot.payouts.third}{lot.winners > 3 ? `，第 4～${lot.winners} 名每人 ${lot.payouts.rest_each}` : ""} 积分。人越多奖池越大。</li>
            <li><b>{fmtBjTime(lot.draw_at)}</b> 由系统公开开奖，积分自动到账。</li>
          </ul>
          <details>
            <summary className="muted">怎么保证公平？</summary>
            <p className="muted" style={{ margin: "6px 0" }}>系统事先产生一组随机密码，现在只公开它的「指纹」（SHA-256）。开奖时公开密码原文，每张彩票的排名＝SHA-256(密码 + &quot;:&quot; + 彩票号) 由小到大。密码在活动前就固定，谁都改不了，开奖后任何人都能自己验证。</p>
            <code style={{ wordBreak: "break-all", fontSize: 12 }}>{lot.seed_hash}</code>
          </details>
        </>
      ) : (
        <>
          {lot.wins.find((w) => w.me) ? <div className="alert">🎉 你的彩票排第 {lot.wins.find((w) => w.me)!.rank} 名，+{lot.wins.find((w) => w.me)!.points} 积分已到账</div>
            : lot.my_serial ? <div className="muted">你的 {pad4(lot.my_serial)} 号这次没有中奖，谢谢参加！</div> : null}
          {lot.wins.length === 0 ? <p className="muted">本届没有人拿到彩票。</p> : (
            <ol className="quiz-log" style={{ listStyle: "none", padding: 0 }}>
              {lot.wins.map((w) => (
                <li key={w.rank} style={w.me ? { fontWeight: 700 } : undefined}>
                  <span className={`tier-chip ${w.rank === 1 ? "a" : w.rank <= 3 ? "b" : "c"}`}>{w.rank}</span>
                  <span>{w.name} · {pad4(w.serial)} 号</span>
                  <span className="st">+{w.points}</span>
                </li>
              ))}
            </ol>
          )}
          {lot.wins.length > 0 && <button className="btn small primary" onClick={() => setShow(true)}>▶ 播放开奖动画</button>}
          {show && createPortal(<DrawShow lot={lot} onClose={() => setShow(false)} />, document.body)}
          <button className="btn small" onClick={() => setVerify((v) => !v)}>{verify ? "收起验证资料" : "验证开奖"}</button>
          {verify && (
            <div className="stack muted" style={{ gap: 4, fontSize: 12 }}>
              <div>事先公布的指纹：<code style={{ wordBreak: "break-all" }}>{lot.seed_hash}</code></div>
              <div>密码原文：<code style={{ wordBreak: "break-all" }}>{lot.seed}</code></div>
              <div>验证方式：SHA-256(密码原文) 应等于指纹；每张彩票算 SHA-256(密码原文 + &quot;:&quot; + 彩票号)，由小到大就是名次。</div>
              <div>全部名次（彩票号）：{lot.order.map(pad4).join("、")}</div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// ── 活动公告看板 ───────────────────────────────────────────────
function NoticeBoard({ ev, lottery }: { ev: State["event"]; lottery: Lottery | null }) {
  const days = Math.max(1, Math.round((Date.parse(ev.ends_at) - Date.parse(ev.starts_at)) / 86400000));
  const items = [
    { icon: "📅", k: `${days} 天 × 每天 ${ev.attempts_per_day} 次`, v: `${fmtBjTime(ev.starts_at)} 开赛` },
    { icon: "🎲", k: `${ev.bank_size} 题随机抽 ${ev.question_count}`, v: "题目与选项都打乱" },
    { icon: "🎯", k: `答对 ${ev.pass_correct} 题`, v: "一番赏签纸（限领一次）" },
    ...(lottery ? [{ icon: "💯", k: `${ev.question_count} 题全对`, v: "满分彩票 + 勋章" }, { icon: "🕘", k: "公开开奖", v: fmtBjTime(lottery.draw_at) }] : []),
  ];
  return (
    <section className="qz-board" aria-label="活动公告">
      <header><span>📢 活动公告</span><small>第 {ev.edition} 届 · {ev.heading}</small></header>
      <div className="qz-board-grid">
        {items.map((it, i) => <div key={i} style={{ animationDelay: `${i * 0.07}s` }}><span>{it.icon}</span><b>{it.k}</b><small>{it.v}</small></div>)}
      </div>
    </section>
  );
}

// ── 站长预览：答题动画演示（不连服务器、不计成绩） ────────────────
function FxDemo({ onClose }: { onClose: () => void }) {
  const [fb, setFb] = useState<"right" | "wrong" | "timeout" | null>(null);
  const [n, setN] = useState(0);
  const play = (k: "right" | "wrong" | "timeout") => { setFb(k); sfx[k](); setN((x) => (k === "right" ? x + 1 : 0)); window.setTimeout(() => setFb(null), 900); };
  return (
    <div className="quiz-stage" role="dialog" aria-label="动画演示">
      <SoundToggle />
      <button className="quiz-close" onClick={onClose}>‹ 关闭演示</button>
      <div className="quiz-q">
        <div className="quiz-card"><span className="scope">示例题 · 演示用</span><p className="stem">（示例）这里会显示题目。点下面的按钮看答对、答错、超时和连对的效果。</p></div>
        {n >= 3 && <div key={n} className="qz-combo">连对 ×{n}</div>}
        <div className="quiz-btns">
          <button className="btn primary" onClick={() => play("right")}>答对</button>
          <button className="btn" onClick={() => play("wrong")}>答错</button>
          <button className="btn" onClick={() => play("timeout")}>超时</button>
          <button className="btn" onClick={() => { sfx.prize("A"); confetti(120); }}>满分撒花</button>
        </div>
      </div>
      {fb && <img className="quiz-fb" src={`/quiz/${fb}.webp`} alt="" />}
    </div>
  );
}

// ── 开奖动画：号码滚动 → 第 3、2、1 名依次揭晓 ─────────────────
function DrawShow({ lot, sample, onClose }: { lot: Lottery; sample?: boolean; onClose: () => void }) {
  const [wins] = useState(() => (sample || lot.wins.length === 0
    ? [1, 2, 3].map((rank) => ({ rank, name: `示例会员${rank}`, serial: 1 + Math.floor(Math.random() * Math.max(30, lot.tickets)), points: [lot.payouts.first, lot.payouts.second, lot.payouts.third][rank - 1] ?? 0, me: false }))
    : lot.wins));
  const top = wins.slice(0, 3);
  const [step, setStep] = useState(0);
  const [roll, setRoll] = useState(0);
  useEffect(() => {
    if (step >= top.length) return;
    const spin = window.setInterval(() => { setRoll(1 + Math.floor(Math.random() * 9999)); sfx.tick(); }, 70);
    const t = window.setTimeout(() => {
      const next = step + 1;
      setStep(next);
      if (next <= top.length) sfx.prize(next === top.length ? "A" : "B");
      if (next === top.length) confetti(140);
    }, step === 0 ? 1600 : 1400);
    return () => { window.clearInterval(spin); window.clearTimeout(t); };
  }, [step, top.length]);
  const done = step >= top.length;
  const shown = top.slice(Math.max(0, top.length - step));
  return (
    <div className="quiz-stage qz-draw" role="dialog" aria-label="开奖">
      <SoundToggle />
      <button className="quiz-close" onClick={onClose}>‹ 关闭</button>
      {sample && <div className="qz-sample">示例数据 · 仅站长预览，非真实开奖</div>}
      <h2>🎟️ 满分彩票开奖</h2>
      <div className={`qz-roller${done ? " done" : ""}`}>{done ? "开奖完成" : pad4(roll)}</div>
      <div className="qz-winners">
        {shown.map((w) => (
          <div key={w.rank} className={`qz-win r${w.rank}`}>
            <span className="rk">{w.rank === 1 ? "🥇" : w.rank === 2 ? "🥈" : "🥉"}</span>
            <b>{w.name}</b><small>{pad4(w.serial)} 号</small><em>+{w.points}</em>
          </div>
        ))}
      </div>
      {done && <div className="quiz-btns"><button className="btn primary" onClick={onClose}>{sample ? "关闭演示" : "看完整名单"}</button></div>}
    </div>
  );
}

// ── 卡包任选券：选一弹，当场开包 ────────────────────────────────
function PackPickDialog({ ticket, onClose }: { ticket: Ticket; onClose: (done?: string) => void }) {
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [cards, setCards] = useState<PackCard[] | null>(null);
  const [title, setTitle] = useState("");
  const go = async () => {
    if (!pick) return;
    setBusy(true);
    try {
      const r = (await api<{ series_title: string; cards: PackCard[] }>("POST", `/quiz/tickets/${ticket.id}/pack`, { series: pick })).data;
      setCards(r.cards); setTitle(r.series_title);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="sheet-backdrop" onClick={() => onClose(cards ? `${title}票根卡包已开出，可在集卡册查看。` : undefined)}>
      <div className="sheet" role="dialog" aria-label="卡包任选券" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head"><b>{ticket.tier} 赏 · 卡包任选券</b><button className="btn small ghost" onClick={() => onClose(cards ? `${title}票根卡包已开出，可在集卡册查看。` : undefined)}>关闭</button></div>
        {err && <div className="alert error">{err}</div>}
        {cards ? (
          <>
            <p>{title}票根卡包开出：</p>
            <div className="tear-cards">{cards.map((c, i) => <img key={i} src={c.art_url} alt={`${c.rarity} ${c.title}`} title={`${c.rarity} ${c.title}`} />)}</div>
            <Link className="btn primary block" to="/cards/album" onClick={() => onClose()}>去集卡册</Link>
          </>
        ) : (
          <>
            <p className="muted">选一弹，确认后当场开包。有效期到 {fmtBjTime(ticket.expires_at)}。</p>
            <div className="tear-summary" style={{ gridTemplateColumns: "repeat(2, 1fr)", width: "100%" }}>
              {(ticket.pack_choices ?? []).map((sid) => (
                <button key={sid} type="button" className="card" style={{ padding: 8, textAlign: "center", outline: pick === sid ? "2px solid var(--accent)" : "none" }} onClick={() => setPick(sid)}>
                  <img src={`/cards/pack-${sid}.webp`} alt="" style={{ width: "100%", borderRadius: 8 }} />
                  <small>{SERIES_NAME[sid] ?? sid}票根卡包</small>
                </button>
              ))}
            </div>
            <div className="row" style={{ marginTop: 12 }}><button className="btn primary block" disabled={!pick || busy} onClick={() => void go()}>{pick ? `开 ${SERIES_NAME[pick] ?? pick}卡包` : "先选一弹"}</button></div>
          </>
        )}
      </div>
    </div>
  );
}
