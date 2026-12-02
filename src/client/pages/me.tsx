import { PushToggle } from "../push";
import { memberLevels } from "../../shared/member-levels";
import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router";
import { api, errorText, fieldErrors } from "../api";
import { useSession } from "../session";
import { EmailCodeField, Field } from "./auth";
import { SeriesCards } from "./watch";
import { DouyinCard, LoginMethodsCards, OAuthNotice } from "./social";
import { Avatar } from "../components/Avatar";
import { TipMenuItem } from "../components/Tip";
import { AvatarEditor } from "../components/AvatarEditor";
import { MentionText, notificationsChanged, useUnreadCount } from "../components/Mention";
import { useChatUnread } from "../chat/unread";

export function MePage() {
  const { me, site, loading, refresh } = useSession();
  const nav = useNavigate();
  const [editAvatar, setEditAvatar] = useState(false);
  const [ticket,setTicket]=useState<{level:number;badges:{id:string;name:string;image:string;former?:boolean}[]}|null>(null);
  const [ticketError,setTicketError]=useState(""),[attempt,setAttempt]=useState(0);
  useEffect(()=>{
    let live=true;
    setTicket(null);setTicketError("");
    if(me) void api<NonNullable<typeof ticket>>("GET","/me/ticket")
      .then(r=>{if(live)setTicket(r.data);}).catch(e=>{if(live)setTicketError(errorText(e));});
    return ()=>{live=false;};
  },[me?.user_id,attempt]);
  const unread = useUnreadCount();
  const chatUnread = useChatUnread();
  const [showAllBadges, setShowAllBadges] = useState(false);
  if (loading) return <p className="muted">正在加载…</p>;
  // 未登录直接进登录页，登录后回到「我的」
  if (!me) return <Navigate to="/login" replace state={{ from: "/me" }} />;
  const novelsOn = site?.features.novels !== "disabled";
  const badges = ticket ? [
    ...memberLevels.slice(0, ticket.level).map((rank, i) => ({ key: `lv${i}`, img: `/icons/rank-${i + 1}.webp`, label: `Lv.${i + 1}`, title: rank.title, former: false })).reverse().slice(0, 1),
    ...ticket.badges.map((b) => ({ key: b.id, img: b.image, label: b.name, title: b.name, former: !!b.former })),
  ] : [];
  const SHOW = 5;
  // 常用功能宫格（仿抖音 / 小红书「我」页）
  const grid: Array<{ to: string; icon: string; label: string; dot?: number; show?: boolean }> = [
    { to: "/following", icon: "📺", label: "我的追剧" },
    { to: "/novels?tab=shelf", icon: "📚", label: "小说书架", show: novelsOn },
    { to: "/messages", icon: "💬", label: "私信", dot: chatUnread },
    { to: "/notifications", icon: "🔔", label: "通知", dot: unread },
    { to: "/rewards", icon: "🎁", label: "积分商城" },
    { to: "/cards/album", icon: "🎫", label: "集卡册" },
    { to: "/submit", icon: "✂️", label: "投稿二创" },
    { to: "/me/invite", icon: "🤝", label: "邀请好友", show: site?.features.member_invites !== "disabled" && site?.registration_mode !== "invite_only" },
  ];
  return (
    <div className="stack me-page">
      <section className="member-ticket me-card" data-tier={!ticket||ticket.level<5?"paper":ticket.level<10?"copper":ticket.level<17?"silver":"gold"}>
        <div className="me-head">
          <button type="button" className="avatar-btn" onClick={() => setEditAvatar(true)} aria-label="更换头像" title="更换头像">
            <Avatar name={me.identity?.display_name ?? me.login_name} src={me.identity?.avatar_url} size={68} />
            <span className="avatar-edit" aria-hidden="true">✎</span>
          </button>
          <div className="me-id">
            <h1>{me.identity?.display_name}</h1>
            <span className="muted">@{me.login_name}{me.is_demo && <span className="tag warn" style={{ marginLeft: 8 }}>演示账号</span>}</span>
            <span className="me-role">
              <b>{me.staff?.roles.map(r=>r.label).join(" · ") || (ticket?.badges.some(b=>b.former)?"已离任":"会员")}</b>
              {ticket && <small>Lv.{ticket.level} · {memberLevels[ticket.level-1]?.title}</small>}
            </span>
          </div>
          <Link to="/settings/account" className="me-edit" aria-label="编辑资料">编辑资料</Link>
        </div>
        {ticket ? (
          <div className="me-badges" aria-label="已获得的徽章">
            {(showAllBadges ? badges : badges.slice(0, SHOW)).map((b) => (
              <figure key={b.key} title={b.title} className={b.former ? "former" : ""}><img src={b.img} alt="" /><figcaption>{b.label}{b.former ? " · 已离任" : ""}</figcaption></figure>
            ))}
            {badges.length > SHOW && <button type="button" className="me-badges-more" onClick={() => setShowAllBadges((v) => !v)}>{showAllBadges ? "收起" : `全部 ${badges.length} ›`}</button>}
          </div>
        ) : ticketError ? <button className="btn small" onClick={()=>setAttempt(attempt+1)}>重新加载徽章</button> : <small className="muted">正在读取徽章…</small>}
      </section>
      {editAvatar && <AvatarEditor name={me.identity?.display_name ?? me.login_name} onClose={() => setEditAvatar(false)} onSaved={refresh} />}
      {!me.email && !me.is_demo && (
        <div className="alert warn">尚未绑定邮箱，忘记密码时无法自助找回。<Link to="/settings/account#email">去绑定</Link></div>
      )}
      <CheckInCard compact />
      <nav className="card me-grid" aria-label="常用功能">
        {grid.filter((g) => g.show !== false).map((g) => (
          <Link key={g.to} to={g.to}><span className="me-grid-icon" aria-hidden="true">{g.icon}{g.dot ? <i className="badge-count">{g.dot > 99 ? "99+" : g.dot}</i> : null}</span><span>{g.label}</span></Link>
        ))}
      </nav>
      <section className="card menu-list" aria-label="创作">
        <h2 className="menu-group-title">创作</h2>
        <Link to="/me/submissions"><span>我的投稿</span><span className="muted">›</span></Link>
        <Link to="/podcasts/new"><span>发表播客<small className="muted menu-sub">上传音频节目，显示在个人主页</small></span><span className="muted">›</span></Link>
        {novelsOn && (site?.features.novel_fan_publish !== "disabled" || !!me.staff) && <Link to="/me/novels"><span>创作 / 投稿小说<small className="muted menu-sub">官方番外与同人文连载</small></span><span className="muted">›</span></Link>}
        {site?.features.ai_continue === "available" && <Link to="/me/ai"><span>我的 AI 续写</span><span className="muted">›</span></Link>}
      </section>
      <section className="card menu-list" aria-label="我的资产">
        <h2 className="menu-group-title">我的资产</h2>
        <Link to="/me/points"><span>积分明细</span><span className="muted">›</span></Link>
        <Link to="/rewards?tab=mine"><span>我的兑换</span><span className="muted">›</span></Link>
        <Link to="/cards/trade?tab=mine"><span>票根交换</span><span className="muted">›</span></Link>
      </section>
      <section className="card menu-list" aria-label="设置与帮助">
        <h2 className="menu-group-title">设置与帮助</h2>
        <PushToggle />
        <Link to="/settings/account"><span>账号与安全<small className="muted menu-sub">昵称、头像、邮箱、密码、登录设备</small></span><span className="muted">›</span></Link>
        {!me.is_demo && <a href="https://192.0.2.10/"><span>广州站<small className="muted menu-sub">内地加速访问 · 试用至 12 月 24 日</small></span><span className="muted" aria-hidden="true">›</span></a>}
        <TipMenuItem />
        <Link to="/support"><span>联系客服</span><span className="muted">›</span></Link>
        {me.staff && <Link to="/admin"><span>管理后台</span><span className="muted">›</span></Link>}
      </section>
      <button className="btn ghost" onClick={async () => { await api("DELETE", "/auth/sessions/current"); await refresh(); nav("/"); }}>退出登录</button>
    </div>
  );
}

interface SessionItem { id: string; current: boolean; auth_level: string; device_summary: string; last_seen_at: string; created_at: string }

export function AccountSettingsPage() {
  const { me, refresh } = useSession();
  const [sessions, setSessions] = useState<SessionItem[] | null>(null);
  const [name, setName] = useState(me?.identity?.display_name ?? "");
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [editAvatar, setEditAvatar] = useState(false);

  const load = () => api<SessionItem[]>("GET", "/me/sessions").then((r) => setSessions(r.data)).catch((e) => setMsg({ kind: "error", text: errorText(e) }));
  useEffect(() => { if (me) void load(); }, [me]);
  // 从“去验证邮箱”提示跳转过来时，滚到邮箱卡片
  const hasMe = !!me;
  useEffect(() => {
    const h = window.location.hash;
    if (hasMe && (h === "#email" || h === "#password")) setTimeout(() => document.getElementById(h.slice(1))?.scrollIntoView({ behavior: "smooth", block: "start" }), 200);
  }, [hasMe]);
  if (!me) return <div className="empty"><p>请先 <Link to="/login">登录</Link>。</p></div>;

  return (
    <div className="stack">
      <h1>账号设置</h1>
      <OAuthNotice />
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      <section className="card" id="avatar">
        <h2>头像</h2>
        <div className="row" style={{ gap: 14, alignItems: "center" }}>
          <Avatar name={me.identity?.display_name ?? me.login_name} src={me.identity?.avatar_url} size={64} />
          <div className="stack" style={{ gap: 6 }}>
            <button type="button" className="btn" onClick={() => setEditAvatar(true)}>更换头像</button>
            <small className="muted">可以选用官方表情头像，或上传图片自己裁剪</small>
          </div>
        </div>
        {editAvatar && <AvatarEditor name={me.identity?.display_name ?? me.login_name} onClose={() => setEditAvatar(false)} onSaved={async () => { await refresh(); setMsg({ kind: "ok", text: "头像已更新" }); }} />}
      </section>
      <section className="card">
        <h2>昵称</h2>
        <form className="form" onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api("PATCH", "/me/profile", { display_name: name, expected_version: me.identity!.version });
            await refresh();
            setMsg({ kind: "ok", text: "昵称已保存" });
          } catch (e2) { setMsg({ kind: "error", text: errorText(e2) }); }
        }}>
          <div className="field"><label htmlFor="dn">昵称</label><input id="dn" value={name} maxLength={30} onChange={(e) => setName(e.target.value)} /></div>
          <button className="btn">保存</button>
        </form>
      </section>
      <DouyinCard />
      <LoginMethodsCards />
      {me.has_password !== false && !me.is_demo && <ChangePasswordCard />}
      <EmailBindingCard />
      <section className="card">
        <h2>登录设备</h2>
        {!sessions ? <p className="muted">正在加载…</p> : (
          <ul className="list">
            {sessions.map((s) => (
              <li key={s.id}>
                <div>
                  <div>{s.device_summary} {s.current && <span className="tag accent">当前设备</span>}</div>
                  <small>最近活动 {new Date(s.last_seen_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（北京时间）</small>
                </div>
                {!s.current && <button className="btn small" onClick={async () => { await api("DELETE", `/me/sessions/${s.id}`); await load(); }}>退出该设备</button>}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card">
        <h2>手机号与身份核验</h2>
        <p className="muted">预览阶段未接入短信和身份核验服务。</p>
      </section>
    </div>
  );
}

/** 修改密码：输入当前密码 + 新密码（两次）。成功后其他设备退出登录，当前设备保持登录 */
export function ChangePasswordCard() {
  const { me } = useSession();
  const [f, setF] = useState({ current: "", next: "", confirm: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="card" id="password">
      <h2>修改密码</h2>
      <p className="muted">修改后，其他设备上的登录会全部退出，当前设备保持登录。{me?.email ? "绑定邮箱会收到一封提醒。" : ""}忘记当前密码请用<Link to="/forgot-password">找回密码</Link>。</p>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      <form className="form" noValidate onSubmit={async (e) => {
        e.preventDefault();
        setFe({}); setMsg(null);
        if (f.next !== f.confirm) { setFe({ confirm: "两次输入的新密码不一致" }); return; }
        setBusy(true);
        try {
          const r = await api<{ other_sessions_signed_out: number }>("PUT", "/me/password", { current_password: f.current, new_password: f.next });
          setF({ current: "", next: "", confirm: "" });
          setMsg({ kind: "ok", text: r.data.other_sessions_signed_out > 0 ? `密码已修改，另外 ${r.data.other_sessions_signed_out} 台设备已退出登录` : "密码已修改" });
        } catch (e2) { setFe(fieldErrors(e2)); setMsg({ kind: "error", text: errorText(e2) }); } finally { setBusy(false); }
      }}>
        <div className="field">
          <label htmlFor="pw-cur">当前密码</label>
          <input id="pw-cur" type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} aria-invalid={!!fe.current_password} />
          {fe.current_password && <span className="err">{fe.current_password}</span>}
        </div>
        <div className="field">
          <label htmlFor="pw-new">新密码</label>
          <input id="pw-new" type="password" autoComplete="new-password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} aria-invalid={!!fe.new_password} />
          <span className="hint">至少 8 位，需包含英文字母和数字</span>
          {fe.new_password && <span className="err">{fe.new_password}</span>}
        </div>
        <div className="field">
          <label htmlFor="pw-cfm">再次输入新密码</label>
          <input id="pw-cfm" type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} aria-invalid={!!fe.confirm} />
          {fe.confirm && <span className="err">{fe.confirm}</span>}
        </div>
        <button className="btn primary" disabled={busy || !f.current || !f.next}>{busy ? "正在保存…" : "修改密码"}</button>
      </form>
    </section>
  );
}

/** 绑定 / 更换邮箱：验证当前密码 → 新邮箱收验证码 → 确认生效 */
function EmailBindingCard() {
  const { me, site, refresh } = useSession();
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ email: "", password: "", code: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!me) return null;
  const ready = site?.features.email_registration === "available";
  const open = editing || !me.email;
  return (
    <section className="card" id="email">
      <h2>邮箱</h2>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      {me.email ? (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <div>{me.email} <span className="tag accent">已验证</span></div>
            <small className="muted">可用于邮箱登录和找回密码</small>
          </div>
          {!editing && ready && !me.is_demo && <button className="btn small" onClick={() => { setEditing(true); setMsg(null); }}>更换邮箱</button>}
        </div>
      ) : (
        <div className="alert warn">
          尚未绑定邮箱。忘记密码时将无法自助找回，建议立即绑定。
          {!me.staff && (site?.features.comment_email_required === "on" || site?.features.submission_email_required === "on") && (
            <> 完成邮箱验证后才能{[site?.features.comment_email_required === "on" && "发表评论", site?.features.submission_email_required === "on" && "投稿二创"].filter(Boolean).join("和")}。</>
          )}
        </div>
      )}
      {me.is_demo ? (
        <p className="muted">演示账号不能绑定邮箱。</p>
      ) : !ready ? (
        <p className="muted">邮件服务暂未开通，暂时无法绑定邮箱。</p>
      ) : open && (
        <form className="form" noValidate style={{ marginTop: 12 }} onSubmit={async (e) => {
          e.preventDefault(); setMsg(null); setFe({});
          if (!/^\d{6}$/.test(f.code.trim())) return setFe({ code: "请输入邮箱收到的 6 位验证码" });
          setBusy(true);
          try {
            await api("PUT", "/me/email", { email: f.email, code: f.code.trim() });
            await refresh();
            setEditing(false);
            setF({ email: "", password: "", code: "" });
            setMsg({ kind: "ok", text: me.email ? "邮箱已更换，原邮箱会收到一封提醒" : "邮箱已绑定" });
          } catch (e2) { setFe(fieldErrors(e2)); setMsg({ kind: "error", text: errorText(e2) }); }
          finally { setBusy(false); }
        }}>
          <div className="field">
            <label htmlFor="bind-pw">当前密码</label>
            <input id="bind-pw" type="password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} aria-invalid={!!fe.password} />
            <span className="hint">为保护账号，发送验证码前需要确认当前密码</span>
            {fe.password && <span className="err">{fe.password}</span>}
          </div>
          <EmailCodeField
            email={f.email}
            setEmail={(v) => setF({ ...f, email: v })}
            label={me.email ? "新邮箱" : "邮箱"}
            error={fe.email}
            send={() => {
              if (!f.password) {
                setFe({ password: "请先输入当前密码" });
                return Promise.reject(new Error("请先输入当前密码"));
              }
              setFe({});
              return api("POST", "/me/email-codes", { email: f.email, password: f.password });
            }}
          />
          <Field id="bind-code" label="邮箱验证码" value={f.code} onChange={(v) => setF({ ...f, code: v })} error={fe.code} inputMode="numeric" autoComplete="one-time-code" />
          <div className="row">
            <button className="btn primary" disabled={busy}>{busy ? "正在提交…" : me.email ? "确认更换" : "确认绑定"}</button>
            {editing && <button type="button" className="btn ghost" onClick={() => { setEditing(false); setFe({}); setMsg(null); }}>取消</button>}
          </div>
        </form>
      )}
    </section>
  );
}

interface Boost { title: string; start_date: string; end_date: string; multiplier: number; label: string }
interface CheckInState { today: string; claimed_today: boolean; streak_days: number; next_milestone_day: number; days_to_milestone: number; policy: { base_points: number; streak_cycle_days: number; streak_bonus: number }; days: Array<{ business_date: string }>; boost?: Boost | null; upcoming_boost?: Boost | null }
const md = (d: string) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;

function CheckInCard({ compact = false }: { compact?: boolean }) {
  const [s, setS] = useState<CheckInState | null>(null);
  const [points, setPoints] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async () => {
    try {
      setS((await api<CheckInState>("GET", "/me/check-ins")).data);
      setPoints((await api<{ available_points: number }>("GET", "/me/points")).data.available_points);
    } catch (e) { setMsg(errorText(e)); }
  };
  useEffect(() => { void load(); }, []);
  if (!s) return <section className="card"><h2>今日签到</h2><p className="muted">{msg ?? "正在加载…"}</p></section>;
  if (compact) return <CheckInCompact s={s} points={points} msg={msg} busy={busy} onClaim={async () => {
    setBusy(true);
    try {
      const r = await api<{ credited_now: number; streak_days: number; awarded_now: boolean }>("POST", "/check-ins", undefined, { idempotent: true });
      setMsg(r.data.awarded_now ? `签到成功 +${r.data.credited_now}` : "今日已签到");
      await load();
    } catch (e) { setMsg(errorText(e)); } finally { setBusy(false); }
  }} />;
  // 本周（周一起）七天
  // s.today 已是北京业务日期；按 UTC 午夜解析，星期几与日期才不会错开一天
  const today = new Date(`${s.today}T00:00:00Z`);
  const dow = (today.getUTCDay() + 6) % 7;
  const week = Array.from({ length: 7 }, (_, i) => new Date(today.getTime() + (i - dow) * 86400000).toISOString().slice(0, 10));
  const done = new Set(s.days.map((d) => d.business_date));
  const m = s.boost?.multiplier ?? 1;
  return (
    <section className="card stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>今日签到</h2>
        <Link to="/rewards" className="muted">积分 <b style={{ color: "var(--text)" }}>{points ?? 0}</b> · 去兑换 ›</Link>
      </div>
      <div className="checkin-days">{week.map((d, i) => <span key={d} className={`${done.has(d) ? "done" : ""} ${d === s.today ? "today" : ""}`}>{"一二三四五六日"[i]}{done.has(d) ? " ✓" : ""}</span>)}</div>
      {s.boost ? (
        <div className="checkin-boost live">🔥 <b>{s.boost.title}</b>：签到积分 ×{m}，连续奖励也 ×{m}（到 {md(s.boost.end_date)}）</div>
      ) : s.upcoming_boost ? (
        <div className="checkin-boost">📣 <b>{s.upcoming_boost.title}</b>：{md(s.upcoming_boost.start_date)}–{md(s.upcoming_boost.end_date)} 签到积分 ×{s.upcoming_boost.multiplier}，记得每天来签到</div>
      ) : null}
      <p className="muted" style={{ margin: 0 }}>已连续签到 {s.streak_days} 天，再签 {s.days_to_milestone} 天可额外获得 {s.policy.streak_bonus * m} 积分。按北京时间计日。</p>
      {msg && <div className="alert ok" role="status">{msg}</div>}
      <button className="btn primary" disabled={busy || s.claimed_today} onClick={async () => {
        setBusy(true);
        try {
          const r = await api<{ credited_now: number; streak_days: number; awarded_now: boolean }>("POST", "/check-ins", undefined, { idempotent: true });
          setMsg(r.data.awarded_now ? `签到成功，+${r.data.credited_now} 积分，已连续 ${r.data.streak_days} 天` : "今日已签到");
          await load();
        } catch (e) { setMsg(errorText(e)); } finally { setBusy(false); }
      }}>{s.claimed_today ? "今日已签到" : `签到 +${s.policy.base_points * m}${m > 1 ? `（×${m}）` : ""}`}</button>
    </section>
  );
}

const EVENT: Record<string, string> = { checkin_base: "每日签到", checkin_streak_bonus: "连续签到奖励", redemption: "兑换", adjustment: "人工调整", reversal: "冲正", kpi_reward: "二创数据奖励", fanwork_reward: "发布二创", activity_reward: "活动奖励" };

export function PointsPage() {
  const { me } = useSession();
  const [rules, setRules] = useState<string>("");
  const [bal, setBal] = useState(0);
  const [rows, setRows] = useState<Array<{ id: string; delta: number; event_type: string; reason: string | null; created_at: string }>>([]);
  useEffect(() => {
    if (!me) return;
    void api<{ available_points: number; rules: string }>("GET", "/me/points").then((r) => { setBal(r.data.available_points); setRules(r.data.rules); });
    void api<typeof rows>("GET", "/me/points/ledger").then((r) => setRows(r.data));
  }, [me]);
  if (!me) return <div className="empty"><p>请先 <Link to="/login">登录</Link>。</p></div>;
  return (
    <div className="stack">
      <h1>积分</h1>
      <section className="card"><div className="stat"><span className="muted">当前可用积分</span><b>{bal}</b></div><p className="muted" style={{ marginTop: 8 }}>{rules}</p><Link className="btn primary" to="/rewards">去积分商城兑换</Link></section>
      <section className="card">
        <h2>积分明细</h2>
        {rows.length === 0 ? <p className="muted">暂无记录</p> : (
          <ul className="list">{rows.map((r) => <li key={r.id}><div><div>{r.reason ?? EVENT[r.event_type]}</div><small>{new Date(r.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small></div><b style={{ color: r.delta > 0 ? "var(--accent)" : "var(--danger)" }}>{r.delta > 0 ? `+${r.delta}` : r.delta}</b></li>)}</ul>
        )}
      </section>
    </div>
  );
}

interface FollowRow { id: string; slug: string; title: string; published_count: number; latest_episode_no: number | null; last_episode_id: string | null; last_episode_no: number | null; update_status: string; planned_episode_count: number | null; cover_content_id: string | null }

/** 追剧：类似短视频平台的竖版封面宫格（3 列），封面上叠加进度与更新状态 */
export function FollowingPage() {
  const { me, site, loading } = useSession();
  const [rows, setRows] = useState<FollowRow[] | null>(null);
  useEffect(() => { if (me) void api<FollowRow[]>("GET", "/me/following").then((r) => setRows(r.data)); }, [me]);
  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) return <div className="empty"><h2>追剧</h2><p>登录后，追的剧和观看进度会集中显示在这里。</p><Link className="btn primary" to="/login">登录</Link></div>;
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>我的追剧</h1>
        <div className="kind-switch" role="group" aria-label="追剧与小说书架">
          <Link to="/following" aria-current="page">追剧</Link>
          {site?.features.novels !== "disabled" && <Link to="/novels?tab=shelf">小说书架</Link>}
        </div>
      </div>
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <div className="stack"><div className="empty compact"><p>还没有追剧。先从这些正片看起，看的时候点“追剧”就会出现在这里。</p></div><SeriesCards limit={3} /><div className="row"><Link className="btn" to="/series">看全部剧集 ›</Link><Link className="btn ghost" to="/discover">看粉丝二创</Link></div></div> : (
        <div className="cover-grid">
          {rows.map((s) => {
            const to = s.last_episode_id ? `/watch/${s.last_episode_id}` : s.published_count === 0 && s.cover_content_id ? `/watch/${s.cover_content_id}` : `/series/${s.slug}`;
            const status = s.update_status === "completed" && s.planned_episode_count ? `全 ${s.planned_episode_count} 集` : s.published_count === 0 ? "幕后花絮" : `更新至第 ${s.latest_episode_no ?? 0} 集`;
            return (
              <Link key={s.id} to={to} className="cover-card" aria-label={`${s.title}，${status}`}>
                {s.cover_content_id ? <img src={`/api/v1/contents/${s.cover_content_id}/poster`} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} /> : null}
                <span className="cover-badge">{s.last_episode_no ? `看到第 ${s.last_episode_no} 集` : "未开始"}</span>
                <span className="cover-meta"><b>{s.title}</b><small>{status}</small></span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function NotificationsPage() {
  const { me } = useSession();
  const [rows, setRows] = useState<Array<{ id: string; title: string; body: string; link_path: string | null; read_at: string | null; created_at: string }> | null>(null);
  const load = () => api<NonNullable<typeof rows>>("GET", "/notifications").then((r) => setRows(r.data));
  useEffect(() => { if (me) void load(); }, [me]);
  if (!me) return <div className="empty"><p>请先 <Link to="/login">登录</Link>。</p></div>;
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}><h1 style={{ margin: 0 }}>消息</h1>{rows?.some((r) => !r.read_at) && <button className="btn small" onClick={async () => { await api("POST", "/notifications/read-all"); notificationsChanged(); await load(); }}>全部已读</button>}</div>
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <div className="empty">暂无消息</div> : (
        <ul className="list card">{rows.map((n) => (
          <li key={n.id}>
            <div>
              <div>{!n.read_at && <span className="tag accent">新</span>} {n.link_path ? <Link to={n.link_path} onClick={() => { if (!n.read_at) void api("PUT", `/notifications/${n.id}/read`).then(notificationsChanged).catch(() => undefined); }}>{n.title}</Link> : n.title}</div>
              {n.body && <small><MentionText text={n.body} /></small>}
            </div>
            <small>{new Date(n.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>
          </li>
        ))}</ul>
      )}
    </div>
  );
}

/** 「我的」页的签到条：积分 + 本周七天 + 签到按钮，一行放下 */
function CheckInCompact({ s, points, msg, busy, onClaim }: { s: CheckInState; points: number | null; msg: string | null; busy: boolean; onClaim: () => void }) {
  const today = new Date(`${s.today}T00:00:00Z`);
  const dow = (today.getUTCDay() + 6) % 7;
  const week = Array.from({ length: 7 }, (_, i) => new Date(today.getTime() + (i - dow) * 86400000).toISOString().slice(0, 10));
  const done = new Set(s.days.map((d) => d.business_date));
  const m = s.boost?.multiplier ?? 1;
  return (
    <section className="card me-checkin">
      <Link to="/me/points" className="me-points"><small className="muted">积分</small><b>{points ?? 0}</b></Link>
      <div className="me-checkin-mid">
        <div className="me-week">{week.map((d, i) => <i key={d} className={`${done.has(d) ? "done" : ""} ${d === s.today ? "today" : ""}`} title={d}>{"一二三四五六日"[i]}</i>)}</div>
        <small className="muted">{msg ?? (s.boost ? `🔥 ${s.boost.title} 签到 ×${m}` : `已连续 ${s.streak_days} 天 · 再签 ${s.days_to_milestone} 天额外 +${s.policy.streak_bonus * m}`)}</small>
      </div>
      <button className="btn primary small" disabled={busy || s.claimed_today} onClick={onClaim}>{s.claimed_today ? "已签到" : `签到 +${s.policy.base_points * m}`}</button>
    </section>
  );
}
