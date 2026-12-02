import { NavLink, Outlet, useLocation } from "react-router";
import { useEffect, useState } from "react";
import { PodcastMini } from "../components/PodcastMini";
import { useSession } from "../session";
import { Storyboard, sticker, type StickerName } from "../components/Art";
import { usePresence } from "../live";
import { useUnreadCount } from "../components/Mention";
import { useChatUnread } from "../chat/unread";
import { WEEKLY_SEEN_KEY } from "../pages/weekly";
import { POLLS_SEEN_KEY } from "../pages/polls";

/** 导航图标：王武 × 赵凯 Q 版大头贴（public/art/stickers/，由 ChatGPT 生成后切图） */
const NAV: { to: string; label: string; end?: boolean; sticker: StickerName }[] = [
  { to: "/", label: "首页", end: true, sticker: "nav-home" },
  { to: "/discover", label: "二创", sticker: "nav-discover" },
  { to: "/following", label: "追剧", sticker: "nav-following" },
  { to: "/community", label: "贴吧", sticker: "nav-community" },
  { to: "/me", label: "我的", sticker: "nav-me" },
];

/** 每周必看有新一期且本机还没看过（进入 /weekly 最新一期后清除） */
export function useWeeklyNew(): boolean {
  const { site } = useSession();
  const loc = useLocation();
  const latest = site?.weekly?.enabled ? site.weekly.latest_id : null;
  if (!latest || loc.pathname.startsWith("/weekly")) return false;
  try { return localStorage.getItem(WEEKLY_SEEN_KEY) !== latest; } catch { return false; }
}

/** 有新的进行中投票且本机还没进过投票中心 */
export function usePollsNew(): boolean {
  const { site } = useSession();
  const loc = useLocation();
  const latest = site?.polls?.enabled ? site.polls.latest_id : null;
  if (!latest || loc.pathname.startsWith("/polls")) return false;
  try { return localStorage.getItem(POLLS_SEEN_KEY) !== latest; } catch { return false; }
}

const AUTH_PAGES =["/login", "/register", "/forgot-password", "/invite", "/mfa"];
const ANN_KEY = "wkkw-ann-dismissed";

export function PublicLayout() {
  const { site, me } = useSession();
  const loc = useLocation();
  usePresence();
  const unread = useUnreadCount() + useChatUnread();
  const chatUnread = useChatUnread();
  const immersive = loc.pathname === "/" || loc.pathname === "/discover" || loc.pathname.startsWith("/watch/") || loc.pathname.startsWith("/posts/");
  const novelReader = /^\/novels\/[^/]+\/read\//.test(loc.pathname);
  const authPage = AUTH_PAGES.includes(loc.pathname);
  const conversation = /^\/messages\/[^/]+\/?$/.test(loc.pathname);
  const [navHidden, setNavHidden] = useState(false);
  useEffect(() => {
    setNavHidden(false);
    const mobile = window.matchMedia("(max-width: 767px)");
    let lastTop = window.scrollY;
    let lastTarget: EventTarget | null = document;
    const onScroll = (event: Event) => {
      if (!mobile.matches || conversation || novelReader) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[role="dialog"]')) return;
      const top = target instanceof Element ? target.scrollTop : window.scrollY;
      if (target !== lastTarget) {
        lastTarget = target;
        lastTop = top;
        return;
      }
      if (top <= 4) setNavHidden(false);
      else if (Math.abs(top - lastTop) < 12) return;
      else setNavHidden(top > lastTop);
      lastTop = top;
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, true);
  }, [loc.pathname, conversation, novelReader]);
  // 公告可关闭；内容改了会重新显示（Hooks 必须在任何条件 return 之前调用）
  const [annHidden, setAnnHidden] = useState(() => { try { return localStorage.getItem(ANN_KEY); } catch { return null; } });
  const weeklyNew = useWeeklyNew();
  const pollsNew = usePollsNew();
  if (novelReader) {
    return <Outlet />;
  }
  const showAnn = !!site?.announcement && !immersive && !conversation && annHidden !== site.announcement;
  const closeAnn = () => {
    if (!site?.announcement) return;
    try { localStorage.setItem(ANN_KEY, site.announcement); } catch { /* 隐私模式 */ }
    setAnnHidden(site.announcement);
  };
  return (
    <div className={`app ${immersive ? "immersive" : ""}${conversation ? " app-conversation" : ""}${navHidden ? " app-nav-hidden" : ""}`}>
      <a className="skip-link" href="#main">跳转到主要内容</a>
      {authPage && <Storyboard />}
      {showAnn && <div className="announcement">{site!.announcement}<button className="announcement-close" onClick={closeAnn} aria-label="关闭公告">×</button></div>}
      <header className="topbar">
        <NavLink to="/" className="brand" aria-label="武凯凯武主群 首页"><img src="/icons/duo-logo.webp" alt="" className="brand-logo" /><span className="brand-name">武凯凯武主群</span></NavLink>
        <nav className="topnav" aria-label="主导航">
          {NAV.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end}><img className="nav-sticker" src={sticker(n.sticker)} alt="" aria-hidden="true" decoding="async" />{n.label}{n.to === "/me" && unread > 0 && <i className="nav-dot" aria-label={`${unread} 条未读消息`} />}</NavLink>
          ))}
          {site?.weekly?.enabled && <NavLink to="/weekly"><img className="nav-sticker" src={sticker("feat-weekly")} alt="" aria-hidden="true" decoding="async" />每周必看{weeklyNew && <i className="nav-dot" aria-label="新一期已更新" />}</NavLink>}
          {site?.polls?.enabled && <NavLink to="/polls"><img className="nav-sticker" src={sticker("feat-polls")} alt="" aria-hidden="true" decoding="async" />投票{pollsNew && <i className="nav-dot" aria-label="有新投票" />}</NavLink>}
          {site?.features.novels !== "disabled" && <NavLink to="/novels"><img className="nav-sticker" src={sticker("feat-novels")} alt="" aria-hidden="true" decoding="async" />小说</NavLink>}<NavLink to="/podcasts"><img className="nav-sticker" src={sticker("feat-podcasts")} alt="" aria-hidden="true" decoding="async" />播客</NavLink>
        </nav>
        <span className="spacer" />
        {site?.is_preview && !site.public_access && <span className="preview-tag" title="邀请制预览环境">预览</span>}
        {me && <NavLink to="/messages" className="topbar-chat" aria-label={chatUnread ? `私信，${chatUnread} 条未读` : "私信"} title="私信">💬{chatUnread > 0 && <i className="badge-count">{chatUnread > 99 ? "99+" : chatUnread}</i>}</NavLink>}
        {me?.staff?.admin_ready && <NavLink to="/admin" className="btn small ghost">管理后台</NavLink>}
        {!me && <NavLink to="/login" className="btn small">登录</NavLink>}
        {!me && !["invite_only", "invite_link"].includes(site?.registration_mode ?? "") && <NavLink to="/register" className="btn small primary">注册</NavLink>}
      </header>
      <main className="page" id="main" tabIndex={-1}>
        {authPage ? <div className="auth-frame">
          <img className="auth-sticker" src="/art/login-duo.webp" alt="" fetchPriority="high" />
          <Outlet />
        </div> : <Outlet />}
      </main>
      {!conversation && <PodcastMini />}
      <nav className="bottomnav" aria-label="底部导航">
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end}>
            <img className="nav-sticker" src={sticker(n.sticker)} alt="" aria-hidden="true" decoding="async" />
            <span>{n.label}</span>
            {n.to === "/me" && unread > 0 && <i className="nav-dot" aria-label={`${unread} 条未读消息`} />}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
