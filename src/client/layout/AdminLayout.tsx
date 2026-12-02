import { useEffect, useMemo, useState } from "react";
import { Link, NavLink, Navigate, Outlet, useLocation } from "react-router";
import { can, useSession } from "../session";
import { ReauthProvider } from "../pages/admin/Reauth";

export function AdminLayout() {
  const location = useLocation();
  const { me, loading, site } = useSession();
  const [navOpen, setNavOpen] = useState(false);
  if (loading) return <main className="page"><p className="muted">正在加载…</p></main>;
  if (!me) return <main className="page"><div className="auth-wrap card"><h1>管理后台</h1><p>请先 <Link to="/login">登录</Link>。</p></div></main>;
  if (!me.staff) return <main className="page"><div className="auth-wrap card"><h1>管理后台</h1><div className="alert error">当前账号没有后台权限。</div><Link to="/">返回首页</Link></div></main>;
  // 站主 / 超管必须绑定验证器，且本次登录已输入验证码（D-026）
  if (me.staff.mfa_required && !(me.mfa_confirmed && me.auth_level === "mfa")) {
    return (
      <main className="page">
        <div className="auth-wrap card">
          <h1>管理后台</h1>
          <div className="alert warn">{me.mfa_confirmed ? "进入后台前需要输入验证器上的验证码。" : "站主与超级管理员必须先绑定二次验证，才能进入后台。"}</div>
          <p><Link className="btn primary" to="/mfa">{me.mfa_confirmed ? "去验证" : "去绑定"}</Link></p>
        </div>
      </main>
    );
  }
  const intakeOnly = me.staff.roles.every(r => r.role_key === "intake_reviewer");
  if (intakeOnly && location.pathname !== "/admin/submissions") return <Navigate to="/admin/submissions" replace />;
  const items = [
    { to: "/admin", group: "home", label: "工作台", end: true, show: !intakeOnly },
    { to: "/admin/badges", group: "members", label: "徽章管理", show: can(me, "settings.community") },
    { to: "/admin/members", group: "members", label: "会员管理", show: can(me, "user.read") },
    { to: "/admin/login-events", group: "members", label: "登录记录", show: can(me, "user.read") && me.staff.permissions["user.read"]?.mode === "all" },
    { to: "/admin/guangzhou", group: "system", label: "广州站数据", show: me.staff.roles.some((r) => r.role_key === "owner") },
    { to: "/admin/ip-blocks", group: "system", label: "IP 封锁", show: me.staff.roles.some((r) => r.role_key === "owner") },
    { to: "/admin/invites", group: "members", label: "邀请注册", show: can(me, "user.invite") },
    { to: "/admin/staff", group: "system", label: "工作人员", show: can(me, "staff.invite") || can(me, "staff.roles.manage") },
    { to: "/admin/series", group: "content", label: "作品与集数", show: can(me, "content.read_admin") || can(me, "staff.invite") },
    { to: "/admin/novels", group: "content", label: "小说管理", show: can(me, "content.read_admin") || can(me, "submission.review") || can(me, "community.moderate") || can(me, "novel.manage") },
    { to: "/admin/releases", group: "content", label: "排程发布", show: can(me, "content.draft.write") || can(me, "novel.manage") || can(me, "podcast.moderate") || can(me, "community.moderate") || can(me, "rewards.manage") },
    { to: "/admin/official-stats", group: "content", label: "官方作品数据", show: can(me, "content.read_admin") && ["all", "scope", "readonly"].includes(me.staff.permissions["content.read_admin"]?.mode ?? "") },
    { to: "/admin/reviews", group: "content", label: "审核中心", show: can(me, "content.review") },
    { to: "/admin/media", group: "content", label: "媒体处理", show: can(me, "media.process") || can(me, "media.upload_official") },
    { to: "/admin/submissions", group: "fan", label: "二创审核", show: can(me, "submission.review") || can(me, "fanwork.review_pending") },
    { to: "/admin/fanworks", group: "fan", label: "二创数据", show: can(me, "submission.review") },
    { to: "/admin/weekly", group: "fan", label: "每周必看", show: can(me, "submission.review") || can(me, "weekly.manage") },
    { to: "/admin/community", group: "community", label: "贴吧管理", show: can(me, "community.moderate") || can(me, "community.post_official") },
    { to: "/admin/podcasts", group: "community", label: "播客管理", show: can(me, "community.moderate") || can(me, "podcast.moderate") },
    { to: "/admin/chat", group: "community", label: "私信与群聊", show: can(me, "community.moderate") },
    { to: "/admin/danmaku", group: "community", label: "弹幕管理", show: can(me, "community.moderate") },
    { to: "/admin/ai-continue", group: "community", label: "AI 续写管理", show: can(me, "community.moderate") || can(me, "settings.community") },
    { to: "/admin/douyin", group: "community", label: "抖音/小红书认证", show: can(me, "community.moderate") },
    { to: "/admin/rewards", group: "ops", label: "积分商城", show: can(me, "rewards.manage") },
    { to: "/admin/cards", group: "ops", label: "票根盲盒", show: can(me, "rewards.manage") },
    { to: "/admin/settings", group: "system", label: "站点设置", show: can(me, "settings.site") || can(me, "settings.community") },
    { to: "/admin/polls", group: "community", label: "投票管理", show: can(me, "polls.manage") || can(me, "community.moderate") },
    { to: "/admin/support", group: "members", label: "客服反馈", show: can(me, "support.handle") },
    { to: "/admin/audit", group: "system", label: "操作审计", show: can(me, "audit.read") },
    { to: "/admin/account", group: "home", label: "我的账号", show: true },
  ];
  const visible = items.filter((i) => i.show);
  return (
    <ReauthProvider>
      <div className={`admin${navOpen ? " nav-open" : ""}`}>
        <aside className="admin-side">
          <div className="admin-side-top">
            <Link to="/" className="brand"><img src="/icons/duo-logo.webp" alt="" className="brand-logo" />武凯凯武主群</Link>
            <button type="button" className="admin-nav-toggle" aria-expanded={navOpen} aria-controls="admin-nav" onClick={() => setNavOpen((o) => !o)}>{navOpen ? "收起" : "☰ 菜单"}</button>
          </div>
          <div className="row" style={{ marginBottom: 8 }}>
            <span className="tag">管理后台</span>
            {site?.is_preview && <span className="tag warn">{site.environment === "local" ? "本地环境" : "预览环境"}</span>}
          </div>
          <AdminNav items={visible} pathname={location.pathname} onPick={() => setNavOpen(false)} />
          <p className="muted admin-who">{me.identity?.display_name} · {me.staff.roles.map((r) => r.label).join("、")}</p>
        </aside>
        <main className="admin-main">
          <div style={{display:"flex", justifyContent:"flex-end", marginBottom:12}}><Link className="btn small" to="/">返回前台 ↗</Link></div>
          <Outlet />
        </main>
      </div>
    </ReauthProvider>
  );
}

type NavItem = { to: string; label: string; group?: string; end?: boolean; show: boolean };
const GROUPS: { key: string; label: string; icon: string }[] = [
  { key: "home", label: "常用", icon: "🏠" },
  { key: "content", label: "官方内容", icon: "🎬" },
  { key: "fan", label: "二创", icon: "✂️" },
  { key: "community", label: "社区互动", icon: "💬" },
  { key: "members", label: "会员与客服", icon: "👥" },
  { key: "ops", label: "积分与活动", icon: "🎁" },
  { key: "system", label: "系统与安全", icon: "⚙️" },
];
const OPEN_KEY = "wkkw_admin_nav_open";

/** 后台菜单：按用途分组、可折叠（记住展开状态），顶部可搜索 */
function AdminNav({ items, pathname, onPick }: { items: NavItem[]; pathname: string; onPick: () => void }) {
  const [q, setQ] = useState("");
  const activeGroup = useMemo(() => {
    const hit = [...items].sort((a, b) => b.to.length - a.to.length).find((i) => (i.end ? pathname === i.to : pathname === i.to || pathname.startsWith(`${i.to}/`)));
    return hit?.group ?? "home";
  }, [items, pathname]);
  const [open, setOpen] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? "{}") as Record<string, boolean>; } catch { return {}; }
  });
  useEffect(() => { setOpen((o) => (o[activeGroup] ? o : { ...o, [activeGroup]: true })); }, [activeGroup]);
  useEffect(() => { try { localStorage.setItem(OPEN_KEY, JSON.stringify(open)); } catch { /* 隐私模式 */ } }, [open]);
  const kw = q.trim().toLowerCase();
  const groups = GROUPS.map((g) => ({ ...g, items: items.filter((i) => (i.group ?? "home") === g.key && (!kw || i.label.toLowerCase().includes(kw))) })).filter((g) => g.items.length > 0);
  return (
    <nav aria-label="后台导航" id="admin-nav" className="admin-nav">
      <input className="admin-nav-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索功能，如：会员、审核" aria-label="搜索后台功能" />
      {groups.length === 0 && <small className="muted">没有找到「{q}」</small>}
      {groups.map((g) => {
        const isOpen = !!kw || g.key === "home" || !!open[g.key];
        return (
          <div key={g.key} className={`admin-nav-group${isOpen ? " open" : ""}${g.key === activeGroup ? " has-active" : ""}`}>
            {g.key !== "home" && (
              <button type="button" className="admin-nav-head" aria-expanded={isOpen} onClick={() => setOpen((o) => ({ ...o, [g.key]: !isOpen }))}>
                <span aria-hidden="true">{g.icon}</span>{g.label}<small>{g.items.length}</small><i aria-hidden="true">›</i>
              </button>
            )}
            {isOpen && g.items.map((i) => <NavLink key={i.to} to={i.to} end={i.end} onClick={onPick}>{i.label}</NavLink>)}
          </div>
        );
      })}
    </nav>
  );
}
