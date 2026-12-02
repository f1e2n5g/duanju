import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { api, errorText, fieldErrors } from "../api";
import { useSession } from "../session";
import { SiteMediaGallery, SiteMediaPicker, uploadSiteMedia, type SiteMedia } from "../components/SiteMedia";
import { Medal, UiIcon } from "../components/UiIcon";
import "./polls.css";

/** 投票系统前台（站主 2026-11-28）：投票中心、投票详情、可挂到任何页面的投票卡片 */
export interface Option {
  id: string; label: string; description: string; media: SiteMedia[]; sort_order: number; nominator: string | null;
  content: { id: string; kind: string; title: string; link: string; poster: string; available: boolean } | null;
  votes?: number | null; voters?: number | null; percent?: number; rank?: number;
}
export interface Rules {
  vote_mode: "ballot" | "tickets"; max_choices: number; ballot_daily: boolean; free_votes_per_day: number; allow_repeat: boolean; allow_revoke: boolean;
  results_visibility: "always" | "after_vote" | "after_end"; show_counts: boolean; require_email: boolean; min_account_days: number; min_level: number; exclude_staff: boolean;
  paid_vote_cost: number; paid_votes_per_day: number; vote_reward_points: number; reward_target: "none" | "author" | "nominator"; reward_tiers: { upto: number; points: number }[];
  reward_badge_ranks: number; nominations: boolean; nomination_end_at: string | null; nominations_per_user: number; nomination_media: boolean;
}
export interface Poll {
  id: string; kind: "official" | "post"; post_id: string | null; title: string; description: string; cover: SiteMedia | null;
  phase: "draft" | "hidden" | "upcoming" | "open" | "ended" | "settled"; start_at: string; end_at: string; settled_at: string | null; layout: "grid" | "list";
  rules: Rules; results_visible: boolean; totals: { votes: number | null; voters: number } | null; options: Option[];
  winners: { option_id: string; rank: number; label: string; votes: number; points: number }[];
  nominations: { open: boolean; mine: { id: string; label: string; status: string; review_note: string; created_at: string }[] };
  me: { eligible: boolean; reason: string | null; message: string | null; voted_ever?: boolean; today_free_used?: number; free_left?: number; paid_today?: number; paid_left?: number; ballot_done?: boolean; can_revoke?: boolean; today?: Record<string, number>; points?: number };
  can_manage: boolean;
}
export interface PollSummary {
  id: string; title: string; description: string; cover: string | null; phase: Poll["phase"]; start_at: string; end_at: string; vote_mode: string;
  option_count: number; option_labels: string[]; thumbs: (string | null)[]; voters: number; voted: boolean; nominations_open: boolean; paid_votes: boolean; rewards: boolean;
}

export const POLLS_SEEN_KEY = "wkkw-polls-seen";
const fmt = (iso: string) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));

export function timeLeft(iso: string): string {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return "已结束";
  const d = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return d > 0 ? `还剩 ${d} 天 ${h} 小时` : h > 0 ? `还剩 ${h} 小时 ${m} 分` : `还剩 ${Math.max(1, m)} 分钟`;
}
const PHASE_LABEL: Record<Poll["phase"], string> = { draft: "草稿", hidden: "已隐藏", upcoming: "即将开始", open: "进行中", ended: "已结束", settled: "已公布结果" };

function ruleText(r: Rules): string {
  if (r.vote_mode === "ballot") {
    const pick = r.max_choices > 1 ? `最多选 ${r.max_choices} 项` : "单选";
    return `${pick} · ${r.ballot_daily ? "每天可投一次" : "每人投一次"}`;
  }
  return `每天 ${r.free_votes_per_day} 张免费票${r.allow_repeat ? "，可集中投给同一项" : "，每项每天最多 1 票"}${r.paid_vote_cost > 0 ? ` · 可用积分加票（${r.paid_vote_cost} 积分 / 票）` : ""}`;
}

/** 选项封面：第一张图 → 视频首帧 → 作品封面 */
function OptionCover({ o, onOpen }: { o: Option; onOpen?: () => void }) {
  const img = o.media.find((m) => m.kind === "image");
  const vid = o.media.find((m) => m.kind === "video");
  const inner = img ? <img src={img.url} alt="" loading="lazy" decoding="async" />
    : vid ? <video src={`${vid.url}#t=0.1`} muted playsInline preload="metadata" />
    : o.content ? <img src={o.content.poster} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />
    : null;
  if (!inner) return null;
  return (
    <button type="button" className="poll-opt-cover" onClick={onOpen} aria-label={`查看「${o.label}」`}>
      {inner}
      {vid && <span className="poll-play" aria-hidden="true"><UiIcon name="play" size={30} /></span>}
      {o.media.length > 1 && <span className="poll-count">{o.media.length}</span>}
    </button>
  );
}

function OptionDetail({ o, onClose }: { o: Option; onClose: () => void }) {
  return (
    <div className="poll-modal-backdrop" role="dialog" aria-modal="true" aria-label={o.label} onClick={onClose}>
      <div className="card poll-modal" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between" }}><h2 style={{ margin: 0 }}>{o.label}</h2><button className="btn ghost small" onClick={onClose} aria-label="关闭">×</button></div>
        {o.nominator && <small className="muted">由 {o.nominator} 提名</small>}
        {o.description && <p style={{ whiteSpace: "pre-wrap" }}>{o.description}</p>}
        <SiteMediaGallery media={o.media} />
        {o.content && (o.content.available
          ? <Link className="poll-content-link" to={o.content.link}><img src={o.content.poster} alt="" />去看作品《{o.content.title}》 ›</Link>
          : <p className="muted">连结的作品《{o.content.title}》已下架</p>)}
      </div>
    </div>
  );
}

/** 完整投票卡片：详情页、帖子里、挂载位置展开时共用 */
export function PollWidget({ pollId, initial, compactHeader = false }: { pollId: string; initial?: Poll | null; compactHeader?: boolean }) {
  const { me } = useSession();
  const loc = useLocation();
  const [p, setP] = useState<Poll | null>(initial ?? null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [sel, setSel] = useState<Record<string, number>>({});
  const [paid, setPaid] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<Option | null>(null);
  const [showNom, setShowNom] = useState(false);
  const load = () => api<Poll>("GET", `/polls/${pollId}`).then((r) => { setP(r.data); setErr(""); }).catch((e) => setErr(errorText(e)));
  useEffect(() => { if (!initial) void load(); }, [pollId, me?.user_id]);
  if (err && !p) return <div className="alert error">{err}</div>;
  if (!p) return <div className="card"><p className="muted">正在加载投票…</p></div>;

  const r = p.rules;
  const open = p.phase === "open";
  const ballot = r.vote_mode === "ballot";
  const freeLeft = p.me.free_left ?? 0;
  const paidLeft = p.me.paid_left ?? 0;
  const selFree = Object.values(sel).reduce((a, b) => a + b, 0);
  const selPaid = Object.values(paid).reduce((a, b) => a + b, 0);
  const canVote = open && p.me.eligible && (ballot ? !p.me.ballot_done : freeLeft > 0 || paidLeft > 0);
  const today = p.me.today ?? {};
  const maxVotes = Math.max(1, ...p.options.map((o) => o.votes ?? 0));

  const toggle = (o: Option) => {
    if (!canVote) return;
    if (ballot) {
      if (r.max_choices === 1) { setSel(sel[o.id] ? {} : { [o.id]: 1 }); return; }
      if (sel[o.id]) { const n = { ...sel }; delete n[o.id]; setSel(n); return; }
      if (Object.keys(sel).length >= r.max_choices) { setMsg(`最多只能选 ${r.max_choices} 项`); return; }
      setSel({ ...sel, [o.id]: 1 });
      return;
    }
    // 打榜：点一下 +1 张免费票
    if (selFree >= freeLeft) { setMsg(freeLeft ? `今天还剩 ${freeLeft} 张免费票` : "今天的免费票用完了"); return; }
    if (!r.allow_repeat && (sel[o.id] || today[o.id])) { setMsg("每个选项每天只能投 1 张免费票"); return; }
    setSel({ ...sel, [o.id]: (sel[o.id] ?? 0) + 1 });
  };
  const dec = (o: Option, which: "free" | "paid") => {
    const m = which === "free" ? sel : paid;
    const n = { ...m };
    if ((n[o.id] ?? 0) <= 1) delete n[o.id]; else n[o.id]! -= 1;
    (which === "free" ? setSel : setPaid)(n);
  };
  const addPaid = (o: Option) => {
    if (selPaid >= paidLeft) { setMsg(paidLeft ? `今天最多还能加 ${paidLeft} 票` : "今天的加票次数用完了"); return; }
    setPaid({ ...paid, [o.id]: (paid[o.id] ?? 0) + 1 });
  };
  const submit = async () => {
    setMsg(""); setErr("");
    if (!selFree && !selPaid) { setMsg("请先选择要投的选项"); return; }
    const cost = selPaid * r.paid_vote_cost;
    if (cost && !confirm(`用积分加 ${selPaid} 票，共扣 ${cost} 积分（你现在有 ${p.me.points ?? 0} 积分）。确定吗？`)) return;
    setBusy(true);
    try {
      const res = await api<{ voted: number; spent: number; rewarded: number; poll: Poll }>("POST", `/polls/${p.id}/votes`, {
        picks: Object.entries(sel).map(([option_id, count]) => ({ option_id, count })),
        paid: Object.entries(paid).map(([option_id, count]) => ({ option_id, count })),
      });
      setP(res.data.poll); setSel({}); setPaid({});
      setMsg(`投票成功！${res.data.spent ? `扣 ${res.data.spent} 积分。` : ""}${res.data.rewarded ? `参与奖励 +${res.data.rewarded} 积分。` : ""}`);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const revoke = async () => {
    if (!confirm(r.ballot_daily ? "撤回今天的投票，之后可以重新投。确定吗？" : "撤回你的投票，之后可以重新投。确定吗？")) return;
    setBusy(true);
    try { const res = await api<{ poll: Poll }>("DELETE", `/polls/${p.id}/votes/today`); setP(res.data.poll); setMsg("已撤回，可以重新投票"); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };

  const status = !open ? (p.phase === "upcoming" ? `${fmt(p.start_at)} 开始` : p.phase === "settled" ? "结果已公布" : "投票已结束")
    : !me ? null
    : !p.me.eligible ? p.me.message
    : ballot ? (p.me.ballot_done ? (r.ballot_daily ? "今天已投，明天可以再投" : "你已经投过票了") : r.max_choices > 1 ? `已选 ${Object.keys(sel).length} / ${r.max_choices}` : "选一项后点「投票」")
    : `今天剩 ${freeLeft - selFree} 张免费票${r.paid_vote_cost > 0 ? ` · 可再加 ${paidLeft - selPaid} 票` : ""}`;

  return (
    <section className={`card poll-widget layout-${p.layout}`}>
      {!compactHeader && p.cover && <img className="poll-cover" src={p.cover.url} alt="" />}
      <header className="poll-head">
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <span className={`tag ${open ? "accent" : ""}`}>{PHASE_LABEL[p.phase]}</span>
          {open && <span className="muted">{timeLeft(p.end_at)}</span>}
          {p.kind === "post" && <span className="tag">帖子投票</span>}
          {p.can_manage && p.kind === "official" && <Link className="btn small ghost" to={`/admin/polls?id=${p.id}`}>后台管理</Link>}
        </div>
        {compactHeader ? <h3 className="poll-title"><UiIcon name="vote" size={20} className="poll-title-ico" /> {p.title}</h3> : <h1 className="poll-title">{p.title}</h1>}
        {p.description && <p className="poll-desc">{p.description}</p>}
        <small className="muted">{ruleText(r)} · {fmt(p.start_at)} – {fmt(p.end_at)}{p.totals ? ` · ${p.totals.voters} 人参与` : ""}</small>
        {r.reward_target !== "none" && r.reward_tiers.length > 0 && (
          <small className="poll-reward"><UiIcon name="trophy" size={15} /> 结果公布后，{r.reward_target === "author" ? "作品作者" : "提名人"}按名次获得积分：{r.reward_tiers.map((t, i) => `${i === 0 ? (t.upto === 1 ? "第 1 名" : `前 ${t.upto} 名`) : `第 ${r.reward_tiers[i - 1]!.upto + 1}–${t.upto} 名`} ${t.points}`).join("，")}{r.reward_badge_ranks > 0 ? `；前 ${r.reward_badge_ranks} 名另得勋章` : ""}</small>
        )}
        {r.vote_reward_points > 0 && open && <small className="poll-reward"><UiIcon name="gift" size={15} /> 每天参与投票送 {r.vote_reward_points} 积分</small>}
      </header>

      {p.phase === "settled" && p.winners.length > 0 && (
        <div className="poll-podium">{p.winners.map((w) => <div key={w.option_id} className={`podium-${w.rank}`}><b className="podium-name"><Medal rank={w.rank} /> {w.label}</b><small>{p.rules.show_counts ? `${w.votes} 票` : ""}{w.points ? ` · +${w.points} 积分` : ""}</small></div>)}</div>
      )}

      <ol className={`poll-options ${p.layout}`}>
        {p.options.map((o) => {
          const chosen = (sel[o.id] ?? 0) + (paid[o.id] ?? 0);
          const mineToday = today[o.id] ?? 0;
          return (
            <li key={o.id} className={`poll-opt${chosen ? " chosen" : ""}${mineToday ? " voted" : ""}${o.rank && o.rank <= 3 && p.results_visible && (p.phase === "ended" || p.phase === "settled") ? ` top${o.rank}` : ""}`}>
              <OptionCover o={o} onOpen={() => setDetail(o)} />
              <div className="poll-opt-body">
                <button type="button" className="poll-opt-main" onClick={() => toggle(o)} disabled={!canVote} aria-pressed={!!sel[o.id]}>
                  {ballot && canVote && <span className={`poll-check${r.max_choices > 1 ? " multi" : ""}`} aria-hidden="true">{sel[o.id] ? "✓" : ""}</span>}
                  <span className="poll-opt-label">
                    {p.results_visible && o.rank && <span className="poll-rank">#{o.rank}</span>}
                    {o.label}
                  </span>
                </button>
                {(o.description || o.nominator || o.content) && (
                  <button type="button" className="linklike poll-opt-more" onClick={() => setDetail(o)}>
                    {o.description ? [...o.description].slice(0, 40).join("") + ([...o.description].length > 40 ? "…" : "") : o.content ? `《${o.content.title}》` : ""}
                    {o.nominator && <span className="muted"> · {o.nominator} 提名</span>} ›
                  </button>
                )}
                {p.results_visible && (
                  <div className="poll-bar" aria-label={`${o.percent ?? 0}%`}>
                    <span style={{ width: `${r.show_counts ? ((o.votes ?? 0) / maxVotes) * 100 : o.percent ?? 0}%` }} />
                    <em>{o.percent ?? 0}%{o.votes != null ? ` · ${o.votes} 票` : ""}</em>
                  </div>
                )}
                {(mineToday > 0 || chosen > 0) && <small className="poll-mine">{mineToday > 0 ? `今天已投 ${mineToday} 票` : ""}{chosen > 0 ? `${mineToday ? " · " : ""}本次 +${chosen}` : ""}</small>}
                {!ballot && canVote && (sel[o.id] || paid[o.id] || (r.paid_vote_cost > 0 && paidLeft > 0)) ? (
                  <div className="poll-steppers">
                    {(sel[o.id] ?? 0) > 0 && <span className="stepper"><button type="button" onClick={() => dec(o, "free")} aria-label="少投 1 张免费票">−</button>免费 {sel[o.id]}<button type="button" onClick={() => toggle(o)} aria-label="多投 1 张免费票">＋</button></span>}
                    {r.paid_vote_cost > 0 && paidLeft > 0 && <span className="stepper paid">{(paid[o.id] ?? 0) > 0 && <><button type="button" onClick={() => dec(o, "paid")} aria-label="少加 1 票">−</button>加票 {paid[o.id]}</>}<button type="button" onClick={() => addPaid(o)} aria-label="用积分加 1 票">{(paid[o.id] ?? 0) > 0 ? "＋" : `＋积分加票`}</button></span>}
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {!p.results_visible && open && <p className="muted poll-hidden-note">{r.results_visibility === "after_end" ? "投票结束后公布结果" : "投票后就能看到目前的排名"}</p>}
      {msg && <div className="alert ok" role="status">{msg}</div>}
      {err && <div className="alert error" role="alert">{err}</div>}

      <footer className="poll-foot">
        {!me && open ? <Link className="btn primary" to="/login" state={{ from: loc.pathname }}>登录后投票</Link>
          : !p.me.eligible && open && p.me.reason === "email" ? <Link className="btn" to="/settings/account#email">去验证邮箱</Link>
          : canVote ? <button className="btn primary" disabled={busy || (!selFree && !selPaid)} onClick={() => void submit()}>{busy ? "正在投票…" : selPaid ? `投票（加票 ${selPaid} 票，${selPaid * r.paid_vote_cost} 积分）` : selFree > 1 ? `投出 ${selFree} 票` : "投票"}</button>
          : null}
        {status && <span className="muted">{status}</span>}
        {p.me.can_revoke && <button className="btn ghost small" disabled={busy} onClick={() => void revoke()}>撤回投票</button>}
        {p.nominations.open && <button className="btn ghost small" onClick={() => setShowNom(!showNom)}>{showNom ? "收起提名" : "我要提名"}</button>}
      </footer>

      {p.nominations.mine.length > 0 && (
        <div className="poll-noms">
          <small className="muted">我的提名：</small>
          {p.nominations.mine.map((n) => <span key={n.id} className={`tag ${n.status === "active" ? "accent" : n.status === "rejected" ? "" : "warn"}`} title={n.review_note}>{n.label} · {n.status === "active" ? "已上榜" : n.status === "rejected" ? "未通过" : "审核中"}</span>)}
        </div>
      )}
      {showNom && p.nominations.open && <NominationForm poll={p} onDone={() => { setShowNom(false); void load(); setMsg("提名已提交，审核通过后会出现在选项里"); }} />}
      {detail && <OptionDetail o={detail} onClose={() => setDetail(null)} />}
    </section>
  );
}

function NominationForm({ poll, onDone }: { poll: Poll; onDone: () => void }) {
  const { me } = useSession();
  const [f, setF] = useState({ label: "", description: "", content_url: "" });
  const [media, setMedia] = useState<SiteMedia[]>([]);
  const [uploading, setUploading] = useState(false);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  if (!me) return <p className="muted"><Link to="/login">登录</Link>后可以提名</p>;
  return (
    <form className="form poll-nom-form" noValidate onSubmit={async (e) => {
      e.preventDefault(); setFe({}); setErr(""); setBusy(true);
      try { await api("POST", `/polls/${poll.id}/nominations`, { ...f, media_ids: media.map((m) => m.id) }); onDone(); }
      catch (e2) { setFe(fieldErrors(e2)); setErr(errorText(e2)); } finally { setBusy(false); }
    }}>
      <h3 style={{ margin: 0 }}>提名一个选项</h3>
      <small className="muted">每人最多提名 {poll.rules.nominations_per_user} 个，审核通过后上榜{poll.rules.nomination_end_at ? `；${fmt(poll.rules.nomination_end_at)} 截止` : ""}</small>
      <div className="field"><label htmlFor="nom-l">名称</label><input id="nom-l" value={f.label} maxLength={60} onChange={(e) => setF({ ...f, label: e.target.value })} aria-invalid={!!fe.label} />{fe.label && <span className="err">{fe.label}</span>}</div>
      <div className="field"><label htmlFor="nom-d">推荐理由（选填）</label><textarea id="nom-d" rows={3} maxLength={500} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
      <div className="field"><label htmlFor="nom-c">站内作品链接（选填）</label><input id="nom-c" value={f.content_url} placeholder="贴二创、帖子或剧集的链接" onChange={(e) => setF({ ...f, content_url: e.target.value })} aria-invalid={!!fe.content_url} />{fe.content_url && <span className="err">{fe.content_url}</span>}</div>
      {poll.rules.nomination_media && <div className="field"><label>图片 / 短视频（选填）</label><SiteMediaPicker items={media} purpose="poll" max={5} allowVideo onChange={(m, b) => { setMedia(m); setUploading(b); }} /></div>}
      {err && <div className="alert error">{err}</div>}
      <button className="btn primary" disabled={busy || uploading || !f.label.trim()}>{busy ? "正在提交…" : "提交提名"}</button>
    </form>
  );
}

/** 列表里的一张小卡片 */
export function PollCard({ s }: { s: PollSummary }) {
  return (
    <Link to={`/polls/${s.id}`} className={`poll-card phase-${s.phase}`}>
      <div className="poll-card-art">
        {s.cover ? <img src={s.cover} alt="" loading="lazy" decoding="async" /> : (
          <div className="poll-card-thumbs">{s.thumbs.filter(Boolean).slice(0, 4).map((t, i) => <img key={i} src={t!} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />)}</div>
        )}
        <span className={`tag ${s.phase === "open" ? "accent" : ""}`}>{PHASE_LABEL[s.phase]}</span>
      </div>
      <div className="poll-card-body">
        <b>{s.title}</b>
        {s.description && <small className="muted">{s.description}</small>}
        <small className="muted">{s.phase === "open" ? timeLeft(s.end_at) : s.phase === "upcoming" ? `${fmt(s.start_at)} 开始` : `${fmt(s.end_at)} 结束`} · {s.option_count} 个选项 · {s.voters} 人参与</small>
        <span className="row" style={{ gap: 4, flexWrap: "wrap" }}>
          {s.voted && <span className="tag accent">已投</span>}
          {s.nominations_open && <span className="tag warn">开放提名</span>}
          {s.paid_votes && <span className="tag">可积分加票</span>}
          {s.rewards && <span className="tag">有奖励</span>}
        </span>
      </div>
    </Link>
  );
}

interface ListResp { enabled: boolean; active: PollSummary[]; upcoming: PollSummary[]; ended: PollSummary[] }

/** 挂载在各页面的投票条：只显示进行中 / 即将开始 / 刚结束的。没有就不渲染 */
export function PollStrip({ place, title = "正在投票" }: { place: string; title?: string }) {
  const [d, setD] = useState<ListResp | null>(null);
  useEffect(() => { void api<ListResp>("GET", `/polls?place=${encodeURIComponent(place)}`).then((r) => setD(r.data)).catch(() => setD(null)); }, [place]);
  const list = useMemo(() => (d ? [...d.active, ...d.upcoming, ...d.ended.slice(0, 2)] : []), [d]);
  if (!d?.enabled || !list.length) return null;
  // 只有一个进行中的投票：直接展开可投
  if (list.length === 1 && list[0]!.phase === "open") return <PollWidget pollId={list[0]!.id} compactHeader />;
  return (
    <section className="poll-strip">
      <div className="row" style={{ justifyContent: "space-between" }}><h2 className="poll-strip-title"><UiIcon name="vote" size={22} /> {title}</h2><Link to="/polls" className="muted">投票中心 ›</Link></div>
      <div className="poll-strip-row">{list.map((s) => <PollCard key={s.id} s={s} />)}</div>
    </section>
  );
}

/** 沉浸式页面（首页 / 二创页）顶部的小入口：有进行中的投票才出现 */
export function PollTabLink({ place }: { place: string }) {
  const [d, setD] = useState<ListResp | null>(null);
  useEffect(() => { void api<ListResp>("GET", `/polls?place=${encodeURIComponent(place)}`).then((r) => setD(r.data)).catch(() => setD(null)); }, [place]);
  const open = d?.active ?? [];
  if (!d?.enabled || !open.length) return null;
  return <Link className="feed-tab-link" to={open.length === 1 ? `/polls/${open[0]!.id}` : "/polls"} title={open.map((x) => x.title).join("、")} aria-label="投票"><img className="feed-tab-icon" src="/art/stickers/feat-polls.webp" alt="" aria-hidden="true" decoding="async" /><span className="feed-tab-text">投票</span><i className="nav-dot" aria-label="投票进行中" /></Link>;
}

// ── 贴吧发帖附投票 ─────────────────────────────────────────────
export interface PostPollDraft { title: string; options: { key: number; label: string; media: SiteMedia[] }[]; max_choices: number; days: number; results_visibility: "always" | "after_vote" | "after_end"; uploading: boolean }
let draftKey = 0;
export const newPostPoll = (): PostPollDraft => ({ title: "", options: [{ key: ++draftKey, label: "", media: [] }, { key: ++draftKey, label: "", media: [] }], max_choices: 1, days: 7, results_visibility: "after_vote", uploading: false });
export const postPollPayload = (d: PostPollDraft | null) =>
  d ? {
    title: d.title.trim(),
    options: d.options.filter((o) => o.label.trim()).map((o) => ({ label: o.label.trim(), media_id: o.media[0]?.id ?? null })),
    max_choices: Math.min(d.max_choices, Math.max(1, d.options.filter((o) => o.label.trim()).length)),
    days: d.days,
    results_visibility: d.results_visibility,
  } : null;

export function PostPollBuilder({ draft, onChange }: { draft: PostPollDraft; onChange: (d: PostPollDraft | null) => void }) {
  const set = (p: Partial<PostPollDraft>) => onChange({ ...draft, ...p });
  const setOpt = (key: number, p: Partial<PostPollDraft["options"][number]>) => set({ options: draft.options.map((o) => (o.key === key ? { ...o, ...p } : o)) });
  return (
    <div className="post-poll-builder">
      <div className="row" style={{ justifyContent: "space-between" }}><b className="poll-strip-title"><UiIcon name="vote" size={18} /> 投票</b><button type="button" className="btn small ghost" onClick={() => onChange(null)}>移除投票</button></div>
      <input value={draft.title} maxLength={80} placeholder="投票问题（选填，不填就用帖子标题）" onChange={(e) => set({ title: e.target.value })} />
      {draft.options.map((o, i) => (
        <div key={o.key} className="opt-row">
          <input value={o.label} maxLength={60} placeholder={`选项 ${i + 1}`} onChange={(e) => setOpt(o.key, { label: e.target.value })} />
          {o.media[0] ? <img src={o.media[0].url} alt="" /> : (
            <label className="btn small ghost" title="给这个选项配一张图" aria-label="给这个选项配一张图"><UiIcon name="image" size={16} />
              <input type="file" accept="image/*" hidden onChange={async (e) => {
                const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
                set({ uploading: true });
                try { const m = await uploadSiteMedia(f, "poll", "image"); onChange({ ...draft, uploading: false, options: draft.options.map((x) => (x.key === o.key ? { ...x, media: [m] } : x)) }); }
                catch (err) { alert(errorText(err)); set({ uploading: false }); }
              }} />
            </label>
          )}
          <button type="button" className="btn small ghost" disabled={draft.options.length <= 2} onClick={() => set({ options: draft.options.filter((x) => x.key !== o.key) })} aria-label={`删除选项 ${i + 1}`}>×</button>
        </div>
      ))}
      {draft.options.length < 50 && <button type="button" className="btn small ghost" style={{ justifySelf: "start" }} onClick={() => set({ options: [...draft.options, { key: ++draftKey, label: "", media: [] }] })}>＋ 添加选项</button>}
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <label className="check-row">每人可选
          <select value={draft.max_choices} onChange={(e) => set({ max_choices: Number(e.target.value) })}>{draft.options.map((_, i) => <option key={i} value={i + 1}>{i === 0 ? "1 项（单选）" : `最多 ${i + 1} 项`}</option>)}</select>
        </label>
        <label className="check-row">投票时间
          <select value={draft.days} onChange={(e) => set({ days: Number(e.target.value) })}>{[1, 3, 7, 14, 30].map((d) => <option key={d} value={d}>{d} 天</option>)}</select>
        </label>
        <label className="check-row">结果
          <select value={draft.results_visibility} onChange={(e) => set({ results_visibility: e.target.value as PostPollDraft["results_visibility"] })}>
            <option value="after_vote">投票后可见</option><option value="always">随时可见</option><option value="after_end">结束后公布</option>
          </select>
        </label>
      </div>
      <small className="muted">需验证邮箱、注册满 3 天的会员才能投票；每人投一次。{draft.uploading ? " 图片上传中…" : ""}</small>
    </div>
  );
}

export function PollCenterPage() {
  const [d, setD] = useState<ListResp | null>(null);
  const [err, setErr] = useState("");
  const { site } = useSession();
  useEffect(() => { void api<ListResp>("GET", "/polls?place=center").then((r) => setD(r.data)).catch((e) => setErr(errorText(e))); }, []);
  useEffect(() => { try { if (site?.polls?.latest_id) localStorage.setItem(POLLS_SEEN_KEY, site.polls.latest_id); } catch { /* 隐私模式 */ } }, [site?.polls?.latest_id]);
  if (err) return <div className="alert error">{err}</div>;
  if (!d) return <p className="muted">正在加载…</p>;
  if (!d.enabled) return <div className="empty"><p>投票暂未开放。</p></div>;
  const none = !d.active.length && !d.upcoming.length && !d.ended.length;
  return (
    <div className="stack">
      <h1>投票中心</h1>
      <p className="muted">票选你最喜欢的作品、票卡设计、下一期主题……每个投票的规则不同，进去看看就知道。</p>
      {none && <div className="empty"><p>还没有投票活动，敬请期待。</p></div>}
      {d.active.length > 0 && <section><h2>进行中</h2><div className="poll-grid">{d.active.map((s) => <PollCard key={s.id} s={s} />)}</div></section>}
      {d.upcoming.length > 0 && <section><h2>即将开始</h2><div className="poll-grid">{d.upcoming.map((s) => <PollCard key={s.id} s={s} />)}</div></section>}
      {d.ended.length > 0 && <section><h2>已结束</h2><div className="poll-grid">{d.ended.map((s) => <PollCard key={s.id} s={s} />)}</div></section>}
    </div>
  );
}

export function PollDetailPage() {
  const { id } = useParams();
  const [p, setP] = useState<Poll | null>(null);
  const [err, setErr] = useState("");
  const { me } = useSession();
  useEffect(() => { setP(null); void api<Poll>("GET", `/polls/${id}`).then((r) => setP(r.data)).catch((e) => setErr(errorText(e))); }, [id, me?.user_id]);
  if (err) return <div className="empty"><p>{err}</p><Link to="/polls">回投票中心</Link></div>;
  if (!p) return <p className="muted">正在加载…</p>;
  return (
    <div className="stack">
      <Link to={p.kind === "post" && p.post_id ? `/community/p/${p.post_id}` : "/polls"} className="muted">‹ {p.kind === "post" ? "回到帖子" : "投票中心"}</Link>
      <PollWidget key={p.id} pollId={p.id} initial={p} />
    </div>
  );
}
