import { PollStrip } from "./polls";
import { useEffect, useState, type SyntheticEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, ApiError, errorText } from "../api";
import { Feed, type FeedItem } from "../components/Feed";
import { useSession } from "../session";
import { extraLabel } from "../labels";
import { liveText, setSeriesLive, useLiveSeries } from "../live";
import { ExpandableText } from "../components/ExpandableText";

interface Episode { episode_id: string; content_id: string; season_no: number; episode_no: number; title: string; synopsis: string; duration_ms: number | null; width: number | null; height: number | null; access_mode: string }
interface SeriesInfo { id: string; slug: string; title: string; synopsis: string; update_status: string; planned_episode_count: number | null; published_episode_count: number; latest_episode_no: number | null }
const UPDATE: Record<string, string> = { upcoming: "即将开播", ongoing: "连载中", completed: "已完结", paused: "暂停更新" };

export function updateText(s: { update_status: string; planned_episode_count: number | null; latest_episode_no?: number | null }) {
  if (s.update_status === "completed" && s.planned_episode_count) return `已完结 · 共 ${s.planned_episode_count} 集`;
  if (s.latest_episode_no) return `${UPDATE[s.update_status] ?? ""} · 更新至第 ${s.latest_episode_no} 集`;
  return UPDATE[s.update_status] ?? "";
}

function LoginFirst() {
  return (
    <div className="empty">
      <h2>登录后观看</h2>
      <p>当前为邀请制预览。</p>
      <Link className="btn primary" to="/login">登录</Link>
    </div>
  );
}

export function SeriesPage() {
  const { slug } = useParams();
  const { me, loading } = useSession();
  const [s, setS] = useState<SeriesInfo | null>(null);
  const [eps, setEps] = useState<Episode[] | null>(null);
  const [extras, setExtras] = useState<FeedItem[]>([]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [desc, setDesc] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (loading) return;
    api<SeriesInfo>("GET", `/series/by-slug/${slug}`)
      .then(async (r) => {
        setS(r.data);
        const [e, f] = await Promise.all([
          api<Episode[]>("GET", `/series/${r.data.id}/episodes`),
          api<{ items: FeedItem[] }>("GET", `/feed?series_id=${r.data.id}`).catch(() => null),
        ]);
        setEps(e.data);
        setFeed(f?.data.items ?? []);
        setExtras((f?.data.items.filter((x) => x.kind === "extra") ?? []).sort((a, b) => (EXTRA_ORDER[a.extra_type ?? "bloopers"] ?? 9) - (EXTRA_ORDER[b.extra_type ?? "bloopers"] ?? 9)));
      })
      .catch((e) => setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "login" : errorText(e)));
  }, [slug, me, loading]);
  // 正在观看人数：打开时取一次，页面可见时每 30 秒更新
  const seriesId = s?.id;
  useEffect(() => {
    if (!seriesId) return;
    const get = () => document.visibilityState === "visible" && void api<{ watching: number; contents: Record<string, number> }>("GET", `/live/series/${seriesId}`).then((r) => setSeriesLive(seriesId, r.data.watching, r.data.contents)).catch(() => undefined);
    get();
    const t = setInterval(get, 30_000);
    return () => clearInterval(t);
  }, [seriesId]);
  const live = useLiveSeries(seriesId);
  if (loading) return <p className="muted">正在加载…</p>;
  if (err === "login") return <LoginFirst />;
  if (err) return <div className="empty"><h2>{err}</h2><Link to="/">返回首页</Link></div>;
  if (!s || !eps) return <p className="muted">正在加载…</p>;
  const list = desc ? [...eps].reverse() : eps;
  const views = new Map(feed.map((x) => [x.episode_id ?? x.content_id, x.views ?? 0]));
  const totalViews = feed.reduce((n, x) => n + (x.views ?? 0), 0);
  const followers = feed[0]?.follower_count ?? 0;
  const cover = eps[0]?.content_id ?? extras[0]?.content_id;
  const start = eps[0] ? { to: `/watch/${eps[0].episode_id}`, label: `开始观看第 ${eps[0].episode_no} 集` } : extras[0] ? { to: `/watch/${extras[0].content_id}`, label: "开始观看" } : null;
  return (
    <div className="stack">
      {seriesId && <PollStrip place={`series:${seriesId}`} />}
      <section className="series-hero">
        {cover && <img className="series-hero-bg" src={posterUrl(cover)} alt="" decoding="async" onError={hideImg} />}
        <div className="series-hero-body">
          {cover && start && (
            <Link className="series-hero-cover" to={start.to} tabIndex={-1} aria-hidden="true">
              <img src={posterUrl(cover)} alt="" decoding="async" onError={hideImg} />
              <span className="play-dot" aria-hidden="true">{PLAY_ICON}</span>
            </Link>
          )}
          <div className="series-hero-info">
            <div className="eyebrow">{updateText(s)}</div>
            <h1>{s.title}</h1>
            <div className="series-stats">
              <span>共 {s.published_episode_count} 集</span>
              {totalViews > 0 && <span>{shortCount(totalViews)} 次播放</span>}
              {followers > 0 && <span>{shortCount(followers)} 人追剧</span>}
              {live && live.series > 0 && <span className="live-pill"><i aria-hidden="true" />{liveText(live.series)}</span>}
            </div>
            {s.synopsis && <ExpandableText as="p" className="series-synopsis" text={s.synopsis} />}
            {start && <div className="row"><Link className="btn primary" to={start.to}>{PLAY_ICON}{start.label}</Link></div>}
          </div>
        </div>
      </section>
      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: "var(--s4)" }}>
          <h2 style={{ margin: 0 }}>选集 <small>· {eps.length} 集</small></h2>
          {eps.length > 1 && <button className="btn small ghost" onClick={() => setDesc(!desc)}>{desc ? "正序" : "倒序"}</button>}
        </div>
        {eps.length === 0 ? <p className="muted">正片尚未上架。</p> : (
          <div className="ep-cards">
            {list.map((e) => (
              <VideoCard key={e.episode_id} to={`/watch/${e.episode_id}`} contentId={e.content_id} badge={`第 ${e.episode_no} 集`} title={e.title}
                durationMs={e.duration_ms} views={views.get(e.episode_id)} member={e.access_mode === "member"} live={live?.contents[e.content_id]} />
            ))}
          </div>
        )}
      </section>
      {extras.length > 0 && (
        <section className="card">
          <h2 style={{ marginBottom: "var(--s4)" }}>{extrasHeading(extras)} <small>· {extras.length} 支</small></h2>
          <div className="ep-cards">
            {extras.map((x) => (
              <VideoCard key={x.content_id} to={`/watch/${x.content_id}`} contentId={x.content_id} badge={extraLabel(x.extra_type)} title={x.title}
                durationMs={x.duration_ms} views={x.views} member={x.access_mode === "member"} live={live?.contents[x.content_id]} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/** 预告在前，其次花絮、幕后；标题只列出实际有的类型 */
const EXTRA_ORDER: Record<string, number> = { trailer: 0, bloopers: 1, behind: 2 };
function extrasHeading(xs: FeedItem[]) {
  const kinds = [...new Set(xs.map((x) => x.extra_type ?? "bloopers"))].sort((a, b) => (EXTRA_ORDER[a] ?? 9) - (EXTRA_ORDER[b] ?? 9));
  return kinds.map((k) => extraLabel(k)).join(" · ");
}

const PLAY_ICON = <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></svg>;
const posterUrl = (contentId: string) => `/api/v1/contents/${contentId}/poster`;
const hideImg = (e: SyntheticEvent<HTMLImageElement>) => { e.currentTarget.style.visibility = "hidden"; };

function shortCount(n: number) {
  if (n >= 100000000) return `${(n / 100000000).toFixed(1).replace(/\.0$/, "")}亿`;
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")}万`;
  return String(n);
}

function durationText(ms: number | null | undefined) {
  if (!ms) return null;
  const t = Math.round(ms / 1000);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  const pad = (x: number) => String(x).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

function VideoCard(p: { to: string; contentId: string; badge: string; title: string; durationMs: number | null | undefined; views?: number; member: boolean; live?: number }) {
  const dur = durationText(p.durationMs);
  return (
    <Link className="ep-card" to={p.to} aria-label={`${p.badge} ${p.title}`}>
      <span className="ep-thumb">
        <img src={posterUrl(p.contentId)} alt="" loading="lazy" decoding="async" onError={hideImg} />
        <span className="ep-badge">{p.badge}</span>
        {p.member && <span className="ep-member">会员</span>}
        {dur && <span className="ep-dur">{dur}</span>}
        {!!p.live && <span className="ep-live"><i aria-hidden="true" />{p.live} 人在看</span>}
        <span className="play-dot" aria-hidden="true">{PLAY_ICON}</span>
      </span>
      <span className="ep-title">{p.title}</span>
      {p.views !== undefined && <span className="ep-meta">{shortCount(p.views)} 次播放</span>}
    </Link>
  );
}

/**
 * 观看页（分享链接落地页）：打开即定位到这一支，上滑接着刷整条推荐流（与首页同一顺序），
 * 在第一支下拉则刷新。/watch/ep_… 是正片；/watch/ct_… 是没有集数的官方影片（花絮等）。
 */
export function WatchPage() {
  const { episodeId } = useParams();
  const nav = useNavigate();
  const { loading, me } = useSession();
  const [items, setItems] = useState<FeedItem[] | null>(null);
  const [start, setStart] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (loading || !episodeId) return;
    const isContent = episodeId.startsWith("ct_");
    const match = (x: FeedItem) => (isContent ? x.content_id === episodeId : x.episode_id === episodeId);
    const load = async () => {
      const all = await api<{ items: FeedItem[] }>("GET", "/feed");
      let list = all.data.items;
      let i = list.findIndex(match);
      if (i < 0) {
        // 不在推荐流里（例如超出数量上限）：退回只看这部作品
        const one = isContent
          ? await api<{ items: FeedItem[] }>("GET", `/feed?content_id=${episodeId}`)
          : await api<{ series: { id: string } }>("GET", `/episodes/${episodeId}`).then((d) => api<{ items: FeedItem[] }>("GET", `/feed?series_id=${d.data.series.id}`));
        list = one.data.items;
        i = list.findIndex(match);
        // 二创作品不在正片流里：旧链接 /watch/ct_… 自动转到二创页 /posts/ct_…
        if (i < 0 && isContent) {
          const fan = await api<{ items: FeedItem[] }>("GET", `/discover?id=${episodeId}`).catch(() => null);
          if (fan?.data.items.some(match)) { nav(`/posts/${episodeId}`, { replace: true }); return; }
        }
        i = Math.max(0, i);
      }
      setStart(i);
      setItems(list);
    };
    load().catch((e) => setErr(e instanceof ApiError && e.code === "AUTH_REQUIRED" ? "login" : errorText(e)));
  }, [episodeId, loading, me, reload]);
  if (err === "login") return <LoginFirst />;
  if (err) return <div className="empty"><h2>{err}</h2><Link to="/">返回首页</Link></div>;
  if (!items) return <div className="feed-wrap" />;
  return <Feed key={reload} items={items} startIndex={start} onRefresh={() => setReload((n) => n + 1)} backToSeries />;
}

interface SeriesCard { id: string; slug: string; title: string; synopsis: string; update_status: string; planned_episode_count: number | null; published_count: number; first_episode_id: string | null; first_content_id: string | null; follower_count: number; extra_count: number; first_extra_id: string | null }

/** 正片卡片（追剧空页、全部剧集页共用）：点封面直接从第 1 集开始，点剧名进剧集页 */
export function SeriesCards({ limit }: { limit?: number }) {
  const [rows, setRows] = useState<SeriesCard[] | null>(null);
  useEffect(() => { void api<{ series: SeriesCard[] }>("GET", "/home").then((r) => setRows(r.data.series)).catch(() => setRows([])); }, []);
  if (!rows) return <p className="muted">正在加载…</p>;
  if (rows.length === 0) return <p className="muted">官方剧集即将上线。</p>;
  return (
    <div className="series-cards">
      {rows.slice(0, limit).map((s) => {
        // 只有花絮、还没有正片的作品：封面与按钮直接播最新一支花絮
        const extrasOnly = s.published_count === 0 && !!s.first_extra_id;
        const play = s.first_episode_id ? `/watch/${s.first_episode_id}` : s.first_extra_id ? `/watch/${s.first_extra_id}` : `/series/${s.slug}`;
        return (
          <div key={s.id} className="series-card">
            <Link className="series-card-cover" to={play} aria-label={extrasOnly ? `${s.title}，开始观看` : `${s.title}，从第 1 集开始看`}>
              {s.first_content_id && <img src={posterUrl(s.first_content_id)} alt="" loading="lazy" decoding="async" onError={hideImg} />}
              <span className="ep-badge">{extrasOnly ? `花絮 · ${s.extra_count} 支` : `正片 · ${s.published_count} 集`}</span>
              <span className="play-dot" aria-hidden="true">{PLAY_ICON}</span>
            </Link>
            <Link className="series-card-title" to={`/series/${s.slug}`}>{s.title}</Link>
            <span className="ep-meta">{extrasOnly ? `${s.extra_count} 支花絮` : updateText({ ...s, latest_episode_no: null }) || `共 ${s.published_count} 集`}{s.follower_count > 0 ? ` · ${shortCount(s.follower_count)} 人追剧` : ""}</span>
            {s.first_episode_id ? <Link className="btn small primary" to={play}>{PLAY_ICON}从第 1 集开始</Link> : extrasOnly && <Link className="btn small primary" to={play}>{PLAY_ICON}开始观看</Link>}
          </div>
        );
      })}
    </div>
  );
}

/** 官方剧集 / 粉丝二创 切换 */
export function KindSwitch({ current }: { current: "official" | "fan" }) {
  return (
    <div className="kind-switch" role="group" aria-label="内容类型">
      <Link to="/series" aria-current={current === "official" ? "page" : undefined}>官方剧集</Link>
      <Link to="/discover" aria-current={current === "fan" ? "page" : undefined}>粉丝二创</Link>
    </div>
  );
}

/** 全部剧集 */
export function SeriesListPage() {
  const { loading } = useSession();
  if (loading) return <p className="muted">正在加载…</p>;
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>官方剧集</h1>
        <KindSwitch current="official" />
      </div>
      <SeriesCards />
    </div>
  );
}
