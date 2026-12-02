import { Link, useLocation } from "react-router";
import { podcast, usePodcast } from "../podcastAudio";
import { PlayIcon, SkipIcon } from "./PodcastIcons";

/** 迷你播放条：离开播客详情页后浮在底部导航上方，可继续刷贴吧 */
export function PodcastMini() {
  const s = usePodcast();
  const loc = useLocation();
  const tr = s.track;
  if (!tr || s.dismissed) return null;
  if (loc.pathname === `/podcasts/${tr.id}`) return null;
  // 没开始播过就离开页面，不打扰
  if (!s.playing && s.t < 1) return null;
  const pct = s.dur ? Math.min(100, (s.t / s.dur) * 100) : 0;
  return (
    <div className="pc-mini" role="region" aria-label="正在播放的播客">
      <span className="pc-mini-bar" style={{ width: `${pct}%` }} />
      <Link to={`/podcasts/${tr.id}`} className="pc-mini-info">
        {tr.cover_url ? <img src={tr.cover_url} alt="" draggable={false} /> : <span className="pc-mini-ph" aria-hidden="true" />}
        <span><b>{tr.title}</b><small>{tr.author}</small></span>
      </Link>
      <button type="button" className="pc-mini-btn" onClick={() => podcast.skip(-15)} aria-label="后退 15 秒"><SkipIcon sec={15} back /></button>
      <button type="button" className="pc-mini-btn play" onClick={() => podcast.toggle()} aria-label={s.playing ? "暂停" : "播放"}><PlayIcon playing={s.playing} /></button>
      <button type="button" className="pc-mini-btn close" onClick={() => podcast.close()} aria-label="关闭播放条">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /></svg>
      </button>
    </div>
  );
}
