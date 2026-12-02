import { useEffect, useState } from "react";
import { clock, MODE_LABEL, podcast, usePodcast, type PodcastMode } from "../podcastAudio";
import { IN_APP_HINT, inAppBrowser } from "../bgAudio";
import { PlayIcon, SkipIcon } from "../components/PodcastIcons";
import { Link, useNavigate, useParams } from "react-router";
import { api, CSRF_HEADER, errorText } from "../api";
import { Avatar } from "../components/Avatar";
import { useSession } from "../session";
import { CommentsSheet } from "../components/Comments";
import { ShareToChatButton } from "../chat/entry";

export interface Podcast {
  id: string; title: string; description: string; duration_ms: number | null; play_count: number;
  cover_url: string | null; author: { id: string | null; name: string; avatar_url: string | null; external?: boolean };
  status: string; mine: boolean; created_at: string; can_moderate?: boolean;
  week_plays?: number; week_rank?: number | null;
}
interface Rules { publish_enabled: boolean; publish_reward: number; publish_reward_daily_max: number; weekly: { enabled: boolean; size: number; min_plays: number; rewards: { rank1: number; rank2_3: number; rank4_10: number; rank11_plus: number } } }
function useRules() {
  const [r, setR] = useState<Rules | null>(null);
  useEffect(() => { api<Rules>("GET", "/podcasts/rules").then((x) => setR(x.data)).catch(() => setR(null)); }, []);
  return r;
}
/** 积分说明：发表奖励 + 每周必看播客热播榜 */
function RewardNote({ r }: { r: Rules | null }) {
  if (!r || (!r.publish_reward && !r.weekly.enabled)) return null;
  return (
    <p className="pc-reward-note">
      {r.publish_reward > 0 && <>发表一期播客 +{r.publish_reward} 积分（每天最多 {r.publish_reward_daily_max} 期）。</>}
      {r.weekly.enabled && <>每周必看「播客热播榜」按统计期内收听人次排名，第 1 名 +{r.weekly.rewards.rank1}、第 2–3 名 +{r.weekly.rewards.rank2_3}、第 4–10 名 +{r.weekly.rewards.rank4_10} 积分。<Link to="/weekly?tab=podcasts">看往期榜单 ›</Link></>}
    </p>
  );
}
interface PodcastDetail extends Podcast { audio_url: string; more_from_author: Podcast[] }

const mins = (ms: number | null) => (ms ? `${Math.max(1, Math.round(ms / 60000))} 分钟` : "");
const day = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", timeZone: "Asia/Shanghai" });
const plays = (n: number) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n));

function Cover({ p, size = "s" }: { p: Pick<Podcast, "cover_url">; size?: "s" | "m" | "xl" }) {
  return <span className={`pc-cover pc-cover-${size}`}>{p.cover_url ? <img src={p.cover_url} alt="" loading="lazy" draggable={false} onContextMenu={(e) => e.preventDefault()} /> : <span aria-hidden="true">🎙</span>}</span>;
}

function RankBadge({ rank }: { rank: number }) {
  return <span className={`pc-rank${rank <= 3 ? ` top${rank}` : ""}`}>{rank}</span>;
}

/** 一行节目：封面、标题、作者、日期、时长、播放数；周榜里前面带名次 */
export function PodcastRow({ p, rank, showAuthor = true }: { p: Podcast; rank?: number; showAuthor?: boolean }) {
  return (
    <Link to={`/podcasts/${p.id}`} className="pc-row">
      {rank != null && <RankBadge rank={rank} />}
      <Cover p={p} />
      <span className="pc-row-info">
        <b>{p.title}</b>
        <small className="muted">{showAuthor ? `${p.author.name} · ` : ""}{day.format(new Date(p.created_at))}{p.duration_ms ? ` · ${mins(p.duration_ms)}` : ""}</small>
        <small className="muted">▶ {plays(p.play_count)}{p.week_plays ? ` · 本周 ${plays(p.week_plays)} 人收听` : ""}{p.week_rank && rank == null ? <span className="pc-hot"> 🔥 周榜第 {p.week_rank}</span> : null}</small>
      </span>
      <span className="pc-row-play" aria-hidden="true">▶</span>
    </Link>
  );
}

export function PodcastsPage() {
  const { me } = useSession();
  const [list, setList] = useState<Podcast[] | null>(null);
  const [chart, setChart] = useState<Podcast[] | null>(null);
  const [tab, setTab] = useState<"hot" | "new">("hot");
  const [err, setErr] = useState("");
  useEffect(() => {
    api<Podcast[]>("GET", "/podcasts").then((r) => setList(r.data)).catch((e) => setErr(errorText(e)));
    api<{ items: Podcast[] }>("GET", "/podcasts/charts/weekly").then((r) => setChart(r.data.items)).catch(() => setChart([]));
  }, []);
  const hero = chart?.[0] ?? list?.[0] ?? null;
  const rules = useRules();
  return (
    <div className="stack pc-page">
      <header className="row between"><h1 style={{ margin: 0 }}>播客</h1>{me && rules?.publish_enabled !== false && <Link className="btn small primary" to="/podcasts/new">＋ 发表播客</Link>}</header>
      <RewardNote r={rules} />
      {err && <p className="error">{err}</p>}
      {hero && (
        <Link to={`/podcasts/${hero.id}`} className="pc-hero" style={hero.cover_url ? { ["--pc-bg" as string]: `url(${hero.cover_url})` } : undefined}>
          <Cover p={hero} size="m" />
          <span className="pc-hero-info">
            <small>{chart?.[0] ? "本周热播第 1 名" : "最新一期"}</small>
            <b>{hero.title}</b>
            <span>{hero.author.name}{hero.duration_ms ? ` · ${mins(hero.duration_ms)}` : ""}</span>
            <span className="pc-hero-btn">▶ 立即收听</span>
          </span>
        </Link>
      )}
      <div className="pc-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "hot"} className={tab === "hot" ? "on" : ""} onClick={() => setTab("hot")}>🔥 本周热播榜</button>
        <button role="tab" aria-selected={tab === "new"} className={tab === "new" ? "on" : ""} onClick={() => setTab("new")}>最新发布</button>
      </div>
      {tab === "hot" ? (
        !chart ? <p className="muted">正在加载…</p> : chart.length === 0 ? <div className="empty compact"><p>这周还没有人收听，快去听第一期吧。</p></div> : (
          <section className="pc-list">
            <small className="muted">按近 7 天收听人次排序，同一人每天每期只算 1 次。</small>
            {chart.map((p) => <PodcastRow key={p.id} p={p} rank={p.week_rank ?? undefined} />)}
          </section>
        )
      ) : !list ? <p className="muted">正在加载…</p> : list.length === 0 ? <div className="empty"><p>还没有播客，来发表第一期吧。</p></div> : (
        <section className="pc-list">{list.map((p) => <PodcastRow key={p.id} p={p} />)}</section>
      )}
    </div>
  );
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

/** 播放器：自绘控制条（不用浏览器原生控件，所以没有下载 / 另存选项） */

function PodcastPlayer({ p }: { p: PodcastDetail }) {
  const s = usePodcast();
  useEffect(() => {
    podcast.load({ id: p.id, title: p.title, author: p.author.name, cover_url: p.cover_url, audio_url: p.audio_url, duration_ms: p.duration_ms });
  }, [p.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = s.track?.id === p.id;
  const nav = useNavigate();
  // 连播切到下一期：详情页跟着换过去
  useEffect(() => { if (s.track && s.track.id !== p.id && s.playing) nav(`/podcasts/${s.track.id}`, { replace: true }); }, [s.track?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const dur = mine ? s.dur : (p.duration_ms ?? 0) / 1000;
  const [drag, setDrag] = useState<number | null>(null);
  const t = drag ?? (mine ? s.t : 0);
  const pct = dur ? Math.min(100, (t / dur) * 100) : 0;
  const cycleSpeed = () => podcast.setSpeed(SPEEDS[(SPEEDS.indexOf(s.speed) + 1) % SPEEDS.length]!);
  const commit = () => { if (drag != null) { podcast.seek(drag); setDrag(null); } };

  return (
    <div className="pc-player" onContextMenu={(e) => e.preventDefault()}>
      {/* 细进度条：看得到的是 3px 细线；上面盖一层透明的 range 当触控区（约 32px 高），手指好按、键盘可操作 */}
      <div className={`pc-line${drag != null ? " dragging" : ""}${mine && s.playing && drag == null ? " playing" : ""}${mine && s.waiting && s.playing ? " waiting" : ""}`}
        style={{ ["--pc-p" as string]: `${pct}%`, ["--pc-b" as string]: `${dur && mine ? Math.min(100, (s.buf / dur) * 100) : 0}%` }}>
        {drag != null && <span className="pc-line-tip">{clock(drag)}</span>}
        <span className="pc-line-rail" aria-hidden="true"><span className="pc-line-buf" /><span className="pc-line-fill" /></span>
        <span className="pc-line-head" aria-hidden="true" />
        <input type="range" className="pc-line-hit" min={0} max={dur || 0} step={1} value={Math.min(t, dur || 0)} aria-label="播放进度" aria-valuetext={`${clock(t)} / ${clock(dur)}`}
          onChange={(e) => setDrag(Number(e.target.value))} onPointerUp={commit} onTouchEnd={commit} onKeyUp={commit} onBlur={commit} />
      </div>
      <div className="pc-line-times"><span>{clock(t)}</span><span>-{clock(Math.max(0, dur - t))}</span></div>
      <div className="pc-controls">
        <button type="button" className="pc-speed" onClick={cycleSpeed} aria-label={`倍速，当前 ${s.speed} 倍`}>{s.speed}×</button>
        <button type="button" className="pc-skip" onClick={() => podcast.skip(-15)} aria-label="后退 15 秒" disabled={!mine}><SkipIcon sec={15} back /></button>
        <button type="button" className={`pc-play${s.waiting && s.playing && mine ? " busy" : ""}`} onClick={() => podcast.toggle()} aria-label={mine && s.playing ? "暂停" : "播放"}><PlayIcon playing={mine && s.playing} /></button>
        <button type="button" className="pc-skip" onClick={() => podcast.skip(30)} aria-label="前进 30 秒" disabled={!mine}><SkipIcon sec={30} /></button>
        <button type="button" className="pc-speed pc-next" onClick={() => podcast.next()} aria-label="下一期" title="下一期" disabled={!mine}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M16 5h2v14h-2zM4 5.5v13a1 1 0 0 0 1.5.86L15 13.2a1.4 1.4 0 0 0 0-2.4L5.5 4.64A1 1 0 0 0 4 5.5z" /></svg>
        </button>
      </div>
      <div className="pc-modes" role="radiogroup" aria-label="播放模式">
        {(["order", "shuffle", "one"] as PodcastMode[]).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={s.mode === m} className={`pc-mode${s.mode === m ? " on" : ""}`} onClick={() => podcast.setMode(m)}>
            {m === "order" ? "🔁" : m === "shuffle" ? "🔀" : "🔂"} {MODE_LABEL[m]}
          </button>
        ))}
      </div>
      <p className="pc-bg-hint">{s.mode === "one" ? "单曲循环：一直播放这一期" : s.mode === "shuffle" ? "播完随机接下一期" : "播完按发布时间接下一期"}；离开本页会继续播放</p>
      {inAppBrowser() && <p className="pc-bg-hint">{IN_APP_HINT}</p>}
      {mine && s.err && <p className="error" style={{ textAlign: "center" }}>{s.err}</p>}
    </div>
  );
}

export function PodcastDetailPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [p, setP] = useState<PodcastDetail | null>(null);
  const [err, setErr] = useState("");
  const [more, setMore] = useState(false);
  useEffect(() => { setP(null); api<PodcastDetail>("GET", `/podcasts/${id}`).then((r) => { setP(r.data); document.title = `${r.data.title} · 播客`; }).catch((e) => setErr(errorText(e))); }, [id]);
  if (err) return <div className="empty"><p>{err}</p><Link to="/podcasts">返回播客</Link></div>;
  if (!p) return <p className="muted">正在加载…</p>;
  const remove = async () => {
    if (!confirm(p.mine ? "删除后无法恢复，确定删除这期播客？" : "确定下架这期播客？")) return;
    try { await api("DELETE", `/podcasts/${p.id}`); if (p.mine) nav("/podcasts"); else location.reload(); } catch (e) { alert(errorText(e)); }
  };
  const share = async () => {
    const url = `${location.origin}/podcasts/${p.id}`;
    try { if (navigator.share) await navigator.share({ title: p.title, url }); else { await navigator.clipboard.writeText(url); alert("链接已复制"); } } catch { /* 取消分享 */ }
  };
  const longDesc = p.description.length > 120;
  return (
    <article className="stack pc-detail">
      <section className="pc-stage" style={p.cover_url ? { ["--pc-bg" as string]: `url(${p.cover_url})` } : undefined}>
        <Cover p={p} size="xl" />
        <h1>{p.title}</h1>
        {p.author.id ? <Link to={`/u/${p.author.id}`} className="pc-author"><Avatar src={p.author.avatar_url} name={p.author.name} size={24} /><span>{p.author.name}</span></Link> : <span className="pc-author"><Avatar src={null} name={p.author.name} size={24} /><span>{p.author.name}</span></span>}
        <small className="pc-meta">{day.format(new Date(p.created_at))}{p.duration_ms ? ` · ${mins(p.duration_ms)}` : ""} · ▶ {plays(p.play_count)}{p.week_rank ? ` · 🔥 本周热播第 ${p.week_rank}` : ""}{p.status === "hidden" ? " · 已下架" : ""}</small>
        <PodcastPlayer p={p} />
        <div className="pc-actions">
          <button type="button" className="btn small ghost" onClick={() => void share()}>分享</button>
          {p.status !== "hidden" && <ShareToChatButton share={{ type: "podcast", id: p.id, title: p.title }} className="btn small ghost" label="发给好友" />}
          {(p.mine || p.can_moderate) && <button type="button" className="btn small ghost danger" onClick={remove}>{p.mine ? "删除" : "下架"}</button>}
        </div>
      </section>
      {p.description && (
        <section className="card pc-notes">
          <h2>节目简介</h2>
          <p className={longDesc && !more ? "clamp" : ""}>{p.description}</p>
          {longDesc && <button type="button" className="btn small ghost" onClick={() => setMore(!more)}>{more ? "收起" : "展开全部"}</button>}
        </section>
      )}
      <CommentsSheet inline kind="podcast" contentId={p.id} title={p.title} onClose={() => undefined} onNeedLogin={() => nav("/login", { state: { from: `/podcasts/${p.id}` } })} />
      {p.more_from_author.length > 0 && (
        <section className="pc-list">
          <div className="row between"><h2 style={{ margin: 0 }}>{p.author.name} 的更多节目</h2><Link to={`/u/${p.author.id}`} className="muted">主页 ›</Link></div>
          {p.more_from_author.map((m) => <PodcastRow key={m.id} p={m} showAuthor={false} />)}
        </section>
      )}
      <Link to="/podcasts" className="muted">← 全部播客 · 本周热播榜</Link>
    </article>
  );
}

/** 个人主页的播客区：上榜节目标出名次，再列全部节目 */
export function PersonPodcasts({ authorId }: { authorId: string }) {
  const [list, setList] = useState<Podcast[] | null>(null);
  useEffect(() => { api<Podcast[]>("GET", `/podcasts?author=${encodeURIComponent(authorId)}`).then((r) => setList(r.data)).catch(() => setList([])); }, [authorId]);
  if (!list || list.length === 0) return null;
  const ranked = list.filter((x) => x.week_rank).sort((x, y) => x.week_rank! - y.week_rank!);
  const total = list.reduce((s, x) => s + x.play_count, 0);
  return (
    <section className="stack pc-list" aria-labelledby="person-podcasts-heading">
      <div className="row between"><h2 id="person-podcasts-heading" style={{ margin: 0 }}>播客</h2><small className="muted">{list.length} 期 · 共 {plays(total)} 次收听</small></div>
      {ranked.length > 0 && (
        <div className="pc-person-chart">
          <b>🔥 本周热播榜上榜</b>
          {ranked.map((x) => <Link key={x.id} to={`/podcasts/${x.id}`}><RankBadge rank={x.week_rank!} /> {x.title}<small className="muted"> · 本周 {plays(x.week_plays ?? 0)} 人收听</small></Link>)}
          <Link to="/podcasts" className="muted">看完整周榜 ›</Link>
        </div>
      )}
      {list.map((p) => <PodcastRow key={p.id} p={p} showAuthor={false} />)}
    </section>
  );
}
export function PodcastNewPage() {
  const { me } = useSession();
  const nav = useNavigate();
  const [title, setTitle] = useState("");
  const [desc, setDesc] = useState("");
  const [audio, setAudio] = useState<File | null>(null);
  const [cover, setCover] = useState<File | null>(null);
  const [dur, setDur] = useState<number | null>(null);
  const [pct, setPct] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const rules = useRules();
  if (!me) return <div className="empty"><p>登录后才能发表播客。</p><Link className="btn primary" to="/login">登录</Link></div>;

  const pickAudio = (f: File | null) => {
    setAudio(f); setDur(null);
    if (!f) return;
    if (!title) setTitle(f.name.replace(/\.[^.]+$/, "").slice(0, 80));
    const a = new Audio(); a.preload = "metadata"; a.src = URL.createObjectURL(f);
    a.onloadedmetadata = () => { if (Number.isFinite(a.duration)) setDur(Math.round(a.duration * 1000)); URL.revokeObjectURL(a.src); };
  };
  const submit = (e: React.FormEvent) => {
    e.preventDefault(); setErr("");
    if (!audio) return setErr("请选择音频文件");
    if (audio.size > 95 * 1048576) return setErr("音频不能超过 95 MB");
    const fd = new FormData();
    fd.set("title", title); fd.set("description", desc); fd.set("audio", audio);
    if (cover) fd.set("cover", cover);
    if (dur) fd.set("duration_ms", String(dur));
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/v1/podcasts");
    xhr.setRequestHeader(CSRF_HEADER, "1");
    xhr.setRequestHeader("Accept", "application/json");
    xhr.upload.onprogress = (ev) => ev.lengthComputable && setPct(Math.round((ev.loaded / ev.total) * 100));
    xhr.onload = () => {
      setPct(null);
      try {
        const j = JSON.parse(xhr.responseText);
        if (xhr.status < 300) nav(`/podcasts/${j.data.id}`);
        else setErr(j?.error?.details?.user_message ?? j?.error?.details?.[0]?.message ?? j?.error?.message ?? "发表失败");
      } catch { setErr("发表失败，请稍后再试"); }
    };
    xhr.onerror = () => { setPct(null); setErr("网络连接失败，请检查网络后重试"); };
    setPct(0);
    xhr.send(fd);
  };
  return (
    <form className="stack podcast-form card" onSubmit={submit}>
      <h1>发表播客</h1>
      <RewardNote r={rules} />
      <label className="field"><span>音频（MP3、M4A、WAV 等，95 MB 以内）</span><input type="file" accept="audio/*" onChange={(e) => pickAudio(e.target.files?.[0] ?? null)} />{dur && <small className="muted">时长 {mins(dur)}</small>}</label>
      <label className="field"><span>标题</span><input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} required /></label>
      <label className="field"><span>简介（选填）</span><textarea value={desc} maxLength={2000} rows={4} onChange={(e) => setDesc(e.target.value)} /></label>
      <label className="field"><span>封面（选填）</span><input type="file" accept="image/*" onChange={(e) => setCover(e.target.files?.[0] ?? null)} /></label>
      {err && <p className="error">{err}</p>}
      <button className="btn primary" disabled={pct !== null}>{pct !== null ? `上传中 ${pct}%` : "发表"}</button>
    </form>
  );
}