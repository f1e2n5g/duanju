import { PersonPodcasts } from "./podcasts";
import { DmButton } from "../chat/entry";
import { useEffect, useState } from "react";
import { Avatar } from "../components/Avatar";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, errorText, fieldErrors } from "../api";
import { useSession } from "../session";
import { EmailCodeField, Field } from "./auth";
import { BrandIcon } from "../components/BrandIcons";

// ── 第三方登录 ──────────────────────────────────────────────

const PROVIDER_LABEL: Record<string, string> = { google: "Google", line: "LINE", discord: "Discord" };

function oauthErrorText(code: string, provider: string): string {
  const name = PROVIDER_LABEL[provider] ?? "第三方";
  switch (code) {
    case "state_mismatch":
    case "state_expired":
      return "登录已超时或不是从本站发起的，请重新点一次。";
    case "cancelled":
      return `你取消了 ${name} 授权。`;
    case "register_ip_limit":
      return "当前注册次数过多，无法注册。这个网络近期已经注册过账号，如果你已有账号请直接登录。";
    case "not_linked":
      return `这个 ${name} 账号的邮箱还没有注册本站，目前不开放第三方注册。请先注册或用账号密码登录，再到「账号设置」里绑定 ${name}。`;
    case "provider_conflict":
      return `与这个邮箱相同的会员已经绑定了另一个 ${name} 账号。请用原来绑定的 ${name} 账号登录。`;
    case "email_exists":
      return `这个 ${name} 账号的邮箱已经注册过本站。请先用该邮箱和密码登录（忘记密码可找回），再到「账号设置」绑定 ${name}。`;
    case "staff_password_only":
      return "工作人员账号请使用账号密码登录。";
    case "account_disabled":
      return "该账号已停用。";
    case "linked_to_other":
      return `这个 ${name} 账号已经绑定了其他会员。`;
    case "already_linked":
      return `已经绑定过 ${name}。`;
    case "session_changed":
      return "登录状态已变化，请重新操作。";
    case "rate_limited":
      return "操作太频繁，请稍后再试。";
    default:
      return `${name} 暂时连不上，请稍后再试。`;
  }
}

/** 第三方回调跳回本站时附带的结果（oauth_error / oauth_linked / oauth_welcome） */
export function OAuthNotice() {
  const [sp, setSp] = useSearchParams();
  const err = sp.get("oauth_error");
  const linked = sp.get("oauth_linked");
  const welcome = sp.get("oauth_welcome");
  const merged = sp.get("oauth_merged");
  const provider = sp.get("provider") ?? linked ?? welcome ?? merged ?? "";
  const [text] = useState(() =>
    err ? { kind: "error", t: oauthErrorText(err, provider) } : merged ? { kind: "ok", t: `已用 ${PROVIDER_LABEL[merged] ?? merged} 登录，并与邮箱相同的原有账号合并，以后两种方式都能登录。` } : linked ? { kind: "ok", t: `已绑定 ${PROVIDER_LABEL[linked] ?? linked}，以后可以直接用它登录。` } : welcome ? { kind: "ok", t: `欢迎！已用 ${PROVIDER_LABEL[welcome] ?? welcome} 注册并登录。建议设置一个密码，方便以后换设备登录。` } : null,
  );
  useEffect(() => {
    if (err || linked || welcome || merged) {
      const next = new URLSearchParams(sp);
      for (const k of ["oauth_error", "oauth_linked", "oauth_welcome", "oauth_merged", "provider"]) next.delete(k);
      setSp(next, { replace: true });
    }
    // 只在进入页面时清理一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!text) return null;
  return <div className={`alert ${text.kind}`} role="status">{text.t}</div>;
}

async function startOAuth(provider: string, purpose: "login" | "link", extra: { return_to?: string; password?: string } = {}) {
  const r = await api<{ authorize_url: string }>("POST", `/auth/oauth/${provider}/start`, { purpose, ...extra });
  window.location.assign(r.data.authorize_url);
}

/** 登录 / 注册页的第三方登录按钮 */
export function OAuthButtons({ returnTo, mode = "login" }: { returnTo?: string; mode?: "login" | "register" }) {
  const { site } = useSession();
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const providers = site?.login_providers ?? [];
  if (!providers.length) return null;
  if (mode === "register" && !site?.oauth_signup) return null;
  const verb = mode === "register" ? "注册" : "登录";
  return (
    <div className="oauth-buttons">
      <div className="oauth-divider"><span>{mode === "register" ? "其他注册方式" : "其他登录方式"}</span></div>
      {err && <div className="alert error" role="alert">{err}</div>}
      <div className="oauth-icons">
        {providers.map((p) => (
          <button key={p.provider} type="button" className="oauth-icon" disabled={!!busy} aria-busy={busy === p.provider} aria-label={`使用 ${p.label} ${verb}`} title={`使用 ${p.label} ${verb}`} onClick={async () => {
            setBusy(p.provider); setErr(null);
            try { await startOAuth(p.provider, "login", { return_to: returnTo }); } catch (e) { setErr(errorText(e)); setBusy(null); }
          }}><BrandIcon provider={p.provider} /></button>
        ))}
      </div>
      {busy && <small className="muted oauth-hint" role="status">正在跳转到 {providers.find((p) => p.provider === busy)?.label}…</small>}
      {mode === "login" && !site?.oauth_signup && <small className="muted oauth-hint">第三方账号需先在「账号设置」里绑定本站会员后才能登录</small>}
    </div>
  );
}

interface OAuthState {
  has_password: boolean;
  can_link: boolean;
  available: Array<{ provider: string; label: string }>;
  linked: Array<{ provider: string; label: string; display_name: string; created_at: string; last_login_at: string | null }>;
}

/** 账号设置：补设密码（第三方注册的会员）+ 已绑定的第三方登录 */
export function LoginMethodsCards() {
  const { refresh } = useSession();
  const [s, setS] = useState<OAuthState | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [pw, setPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [fe, setFe] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const load = () => api<OAuthState>("GET", "/me/oauth-accounts").then((r) => setS(r.data)).catch((e) => setMsg({ kind: "error", text: errorText(e) }));
  useEffect(() => { void load(); }, []);
  if (!s) return null;
  const unlinked = s.available.filter((a) => !s.linked.some((l) => l.provider === a.provider));
  if (s.has_password && !s.linked.length && !unlinked.length) return null;

  return (
    <>
      {!s.has_password && (
        <section className="card" id="password">
          <h2>设置密码</h2>
          <p className="muted">你是用第三方账号注册的，目前没有密码。设置密码后可以用登录名或邮箱 + 密码登录，也才能绑定邮箱。</p>
          {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
          <form className="form" noValidate onSubmit={async (e) => {
            e.preventDefault(); setBusy(true); setFe({}); setMsg(null);
            try {
              await api("POST", "/me/password", { new_password: newPw });
              setNewPw(""); await load(); await refresh();
              setMsg({ kind: "ok", text: "密码已设置" });
            } catch (e2) { setFe(fieldErrors(e2)); setMsg({ kind: "error", text: errorText(e2) }); } finally { setBusy(false); }
          }}>
            <div className="field">
              <label htmlFor="set-pw">新密码</label>
              <input id="set-pw" type="password" autoComplete="new-password" value={newPw} onChange={(e) => setNewPw(e.target.value)} aria-invalid={!!fe.new_password} />
              <span className="hint">至少 8 位，需包含英文字母和数字</span>
              {fe.new_password && <span className="err">{fe.new_password}</span>}
            </div>
            <button className="btn primary" disabled={busy}>设置密码</button>
          </form>
        </section>
      )}
      {(s.linked.length > 0 || (s.can_link && unlinked.length > 0)) && (
        <section className="card" id="oauth">
          <h2>第三方登录</h2>
          {s.has_password && msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
          {s.linked.length > 0 && (
            <ul className="list">
              {s.linked.map((l) => (
                <li key={l.provider}>
                  <div>
                    <div>{l.label} <span className="tag accent">已绑定</span></div>
                    <small>{l.display_name || "—"} · 绑定于 {new Date(l.created_at).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>
                  </div>
                  <button className="btn small" disabled={busy} onClick={async () => {
                    if (s.has_password && !pw) return setMsg({ kind: "error", text: "请先在下方输入当前密码" });
                    if (!confirm(`确定解除 ${l.label} 绑定？之后不能再用它登录。`)) return;
                    setBusy(true); setMsg(null);
                    try { await api("POST", `/me/oauth-accounts/${l.provider}/unlink`, s.has_password ? { password: pw } : {}); setPw(""); await load(); setMsg({ kind: "ok", text: `已解除 ${l.label} 绑定` }); }
                    catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
                  }}>解除绑定</button>
                </li>
              ))}
            </ul>
          )}
          {s.can_link && unlinked.length > 0 && (
            <div className="stack" style={{ marginTop: 12 }}>
              <p className="muted" style={{ margin: 0 }}>绑定后可以用这些账号一键登录本站。</p>
              <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                {unlinked.map((a) => (
                  <button key={a.provider} className="btn" disabled={busy} onClick={async () => {
                    if (s.has_password && !pw) return setMsg({ kind: "error", text: "为保护账号，请先在下方输入当前密码" });
                    setBusy(true); setMsg(null);
                    try { await startOAuth(a.provider, "link", { password: s.has_password ? pw : undefined, return_to: "/settings/account#oauth" }); }
                    catch (e) { setMsg({ kind: "error", text: errorText(e) }); setBusy(false); }
                  }}>绑定 {a.label}</button>
                ))}
              </div>
            </div>
          )}
          {s.has_password && (s.linked.length > 0 || (s.can_link && unlinked.length > 0)) && (
            <div className="field" style={{ marginTop: 12 }}>
              <label htmlFor="oauth-pw">当前密码</label>
              <input id="oauth-pw" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
              <span className="hint">绑定或解除第三方登录前需要确认密码</span>
            </div>
          )}
          {!s.can_link && <p className="muted">演示账号不能绑定第三方登录。</p>}
        </section>
      )}
    </>
  );
}

/** 第三方平台没有给邮箱（LINE 等）：验证邮箱后，并入同邮箱会员或注册新会员 */
export function OAuthCompletePage() {
  const nav = useNavigate();
  const { refresh } = useSession();
  const [info, setInfo] = useState<{ provider: string; label: string; display_name: string; signup_allowed: boolean; email_ready: boolean } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [fe, setFe] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<NonNullable<typeof info>>("GET", "/auth/oauth/pending").then((r) => setInfo(r.data)).catch((e) => setLoadErr(errorText(e))); }, []);
  if (loadErr) return <div className="auth-wrap card"><h1>完成登录</h1><div className="alert error">{loadErr}</div><Link className="btn" to="/login">回到登录页</Link></div>;
  if (!info) return <p className="muted">正在加载…</p>;
  return (
    <div className="auth-wrap card">
      <h1>验证邮箱，完成登录</h1>
      <p className="muted">{info.label} 没有提供邮箱。本站以邮箱识别会员：{info.signup_allowed ? "填写已注册的邮箱会并入你的原有账号；填写新邮箱会建立新会员。" : "请填写你在本站注册过的邮箱，验证后会与原有账号合并。"}</p>
      {info.display_name && <p>{info.label} 账号：<b>{info.display_name}</b></p>}
      {!info.email_ready ? <div className="alert warn">邮件服务暂未开通，暂时无法完成验证。</div> : (
        <form className="form" noValidate onSubmit={async (e) => {
          e.preventDefault(); setErr(null); setFe({});
          if (!/^\d{6}$/.test(code.trim())) return setFe({ code: "请输入邮箱收到的 6 位验证码" });
          setBusy(true);
          try {
            const r = await api<{ next: string; merged: boolean }>("POST", "/auth/oauth/pending/complete", { email, code: code.trim() });
            await refresh();
            nav(r.data.next, { replace: true });
          } catch (e2) { setFe(fieldErrors(e2)); setErr(errorText(e2)); } finally { setBusy(false); }
        }}>
          {err && <div className="alert error" role="alert">{err}</div>}
          <EmailCodeField email={email} setEmail={setEmail} error={fe.email} send={() => api("POST", "/auth/oauth/pending/email-codes", { email })} />
          <Field id="oauth-code" label="邮箱验证码" value={code} onChange={setCode} error={fe.code} inputMode="numeric" autoComplete="one-time-code" />
          <button className="btn primary" disabled={busy}>{busy ? "正在验证…" : "验证并登录"}</button>
          <p className="muted"><Link to="/login">取消，回到登录页</Link>（本页 30 分钟内有效）</p>
        </form>
      )}
    </div>
  );
}

// ── 抖音 / 小红书主页 ──────────────────────────────────────────────

type SocialPlatform = "douyin" | "xiaohongshu";
interface DouyinLink { url: string; handle: string; status: "unverified" | "pending" | "verified" | "rejected"; verify_code: string; review_note: string | null }
const DOUYIN_STATUS: Record<DouyinLink["status"], string> = { unverified: "未认证", pending: "认证审核中", verified: "已认证", rejected: "认证未通过" };
const SOCIAL_UI: Record<SocialPlatform, { name: string; where: string; steps: string; placeholder: string; shareHint: string; handle: string }> = {
  douyin: { name: "抖音", where: "简介", steps: "打开抖音 →「我」→「编辑资料」→ 把下面的验证码加到「简介」里", placeholder: "https://v.douyin.com/…", shareHint: "在抖音点「我」→ 右上角「…」→「分享主页」→「复制链接」，整段粘贴过来即可", handle: "抖音号或昵称（选填）" },
  xiaohongshu: { name: "小红书", where: "简介", steps: "打开小红书 →「我」→「编辑资料」→ 把下面的验证码加到「简介」里", placeholder: "https://xhslink.com/…", shareHint: "在小红书点「我」→ 右上角「…」或分享图标 →「复制链接」，整段粘贴过来即可", handle: "小红书号或昵称（选填）" },
};
type SocialState = { enabled: boolean; identity_id: string | null; douyin: DouyinLink | null; xiaohongshu: DouyinLink | null };

export function DouyinCard() {
  const { site } = useSession();
  const [d, setD] = useState<SocialState | null>(null);
  const load = () => api<SocialState>("GET", "/me/social-links").then((r) => setD(r.data));
  useEffect(() => { void load(); }, []);
  useEffect(() => { const h = window.location.hash.slice(1); if (d && (h === "douyin" || h === "xiaohongshu")) document.getElementById(h)?.scrollIntoView({ behavior: "smooth", block: "start" }); }, [!!d]);
  if (!d || (!d.enabled && site?.features.douyin_binding !== "available")) return null;
  return <>
    <SocialLinkCard platform="douyin" link={d.douyin ?? null} identityId={d.identity_id} reload={load} />
    <SocialLinkCard platform="xiaohongshu" link={d.xiaohongshu ?? null} identityId={d.identity_id} reload={load} />
  </>;
}

function SocialLinkCard({ platform, link, identityId, reload }: { platform: SocialPlatform; link: DouyinLink | null; identityId: string | null; reload: () => Promise<unknown> }) {
  const ui = SOCIAL_UI[platform];
  const [f, setF] = useState({ url: link?.url ?? "", handle: link?.handle ?? "" });
  const [editing, setEditing] = useState(false);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setF({ url: link?.url ?? "", handle: link?.handle ?? "" }); }, [link?.url, link?.handle]);
  const open = editing || !link;
  const base = `/me/social-links/${platform}`;
  return (
    <section className="card" id={platform}>
      <h2>{ui.name}主页</h2>
      <p className="muted">绑定并认证后，你的个人页会显示{ui.name}按钮和「已认证」标记，别人点了可以直接打开你的{ui.name}。{identityId && <> <Link to={`/u/${identityId}`}>查看我的个人页 ›</Link></>}</p>
      {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
      {link && !editing && (
        <div className="stack" style={{ gap: 8 }}>
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
            <div>
              <div><a href={link.url} target="_blank" rel="noopener noreferrer nofollow">{link.handle || link.url}</a> <span className={`tag ${link.status === "verified" ? "accent" : link.status === "rejected" ? "warn" : ""}`}>{DOUYIN_STATUS[link.status]}</span></div>
              {link.handle && <small className="muted">{link.url}</small>}
            </div>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn small" onClick={() => { setEditing(true); setMsg(null); }}>修改</button>
              <button className="btn small ghost" onClick={async () => { if (!confirm(`确定解除${ui.name}绑定？`)) return; await api("DELETE", base); await reload(); }}>解除</button>
            </div>
          </div>
          {link.status !== "verified" && (
            <div className="alert warn">
              <b>认证步骤：</b>{ui.steps} → 回来点「我已放好，申请认证」。工作人员核对后，个人页会显示「已认证」，之后可以把验证码删掉。
              <div style={{ margin: "8px 0", fontSize: 20, fontWeight: 700, letterSpacing: 2 }}>{link.verify_code}</div>
              {link.status === "rejected" && link.review_note && <div>未通过原因：{link.review_note}</div>}
              {link.status === "pending" ? <span>已提交，等待工作人员核对。核对完之前请先别删掉{ui.where}里的验证码。</span> : (
                <button className="btn primary small" disabled={busy} onClick={async () => {
                  setBusy(true); setMsg(null);
                  try { await api("POST", `${base}/verification-requests`); await reload(); setMsg({ kind: "ok", text: "已申请认证，核对结果会通过消息通知你" }); }
                  catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
                }}>我已放好，申请认证</button>
              )}
            </div>
          )}
        </div>
      )}
      {open && (
        <form className="form" noValidate style={{ marginTop: 12 }} onSubmit={async (e) => {
          e.preventDefault(); setBusy(true); setFe({}); setMsg(null);
          try {
            await api("PUT", base, { url: f.url, handle: f.handle });
            await reload(); setEditing(false);
            setMsg({ kind: "ok", text: "已保存" });
          } catch (e2) { setFe(fieldErrors(e2)); setMsg({ kind: "error", text: errorText(e2) }); } finally { setBusy(false); }
        }}>
          <div className="field">
            <label htmlFor={`${platform}-url`}>{ui.name}主页链接</label>
            <textarea id={`${platform}-url`} rows={2} value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} aria-invalid={!!fe.url} placeholder={ui.placeholder} />
            <span className="hint">{ui.shareHint}</span>
            {fe.url && <span className="err">{fe.url}</span>}
          </div>
          <div className="field">
            <label htmlFor={`${platform}-handle`}>{ui.handle}</label>
            <input id={`${platform}-handle`} maxLength={40} value={f.handle} onChange={(e) => setF({ ...f, handle: e.target.value })} />
          </div>
          <div className="row">
            <button className="btn primary" disabled={busy}>{busy ? "正在保存…" : "保存"}</button>
            {editing && <button type="button" className="btn ghost" onClick={() => { setEditing(false); setFe({}); }}>取消</button>}
          </div>
        </form>
      )}
    </section>
  );
}

// ── 公开个人页 /u/:id ─────────────────────────────────────────

interface Person {
  badges?: {id:string;name:string;image:string}[];
  growth?: {daily_submissions:number;level:number; points:number; badge:string};
  id: string;
  display_name: string;
  avatar_url?: string | null;
  is_official: boolean;
  joined_at: string;
  douyin: { url: string; handle: string; verified: boolean } | null;
  xiaohongshu?: { url: string; handle: string; verified: boolean } | null;
  fan_works: Array<{ content_id: string; title: string; external_url: string | null; views: number; like_count: number; published_at: string }>;
  novels?: Array<{ id: string; title: string; chapter_count: number }>;
  podcasts?: Array<{ id: string; title: string; duration_ms: number | null; play_count: number; cover_url: string | null; created_at: string }>;
  post_count: number;
  posts?: Array<{ id: string; title: string; published_at: string }>;
}

const personDate = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai" });

export function PersonPage() {
  const { id } = useParams();
  const [p, setP] = useState<Person | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setP(null); setErr(null);
    api<Person>("GET", `/people/${id}`).then((r) => setP(r.data)).catch((e) => setErr(errorText(e)));
  }, [id]);
  useEffect(() => { if (p) document.title = `${p.display_name} 的个人页 · 武凯凯武主群`; }, [p]);
  if (err) return <div className="empty"><p>{err}</p><Link to="/">回首页</Link></div>;
  if (!p) return <p className="muted">正在加载…</p>;
  return (
    <div className="stack">
      <section className="card stack" style={{ gap: 8 }}>
        <div className="person-head">
          <Avatar name={p.display_name} src={p.avatar_url} size={72} />
          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            <h1 data-level={p.growth?.level} style={{ margin: 0 }}>{p.display_name}</h1>{p.growth && <span className="tag accent">Lv.{p.growth.level} · {p.growth.badge}</span>}
            {p.is_official && <span className="tag accent">官方</span>}
            <DmButton profileId={p.id} />
          </div>
        </div>
        {p.badges?.map(b => <span className="tag" key={b.id}><img src={b.image} alt="" width="36" height="36" style={{objectFit:"contain"}}/>{b.name}</span>)}
        {p.growth && <figure className="level-poster" data-level={p.growth.level}><img src={`/icons/rank-${p.growth.level}.webp`} alt="" width="112" height="112"/><figcaption>已解锁 · {p.growth.badge}<br/><small>每日额外发帖 {(p.growth.level-1)*2} 篇 · 每日二创投稿总额 {p.growth.daily_submissions} 件</small></figcaption></figure>}
        <small className="muted">{p.growth && <>成长值 {p.growth.points} · </>}加入于 {personDate.format(new Date(p.joined_at))} · 二创 {p.fan_works.length} 件 · <a href="#person-posts">贴吧帖子 {p.post_count} 篇</a></small>
        {(p.douyin || p.xiaohongshu) && (
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            {([["douyin", "抖音", p.douyin], ["xiaohongshu", "小红书", p.xiaohongshu]] as const).map(([key, name, l]) => l && (
              <a key={key} className="btn primary" href={l.url} target="_blank" rel="noopener noreferrer nofollow">
                {name}{l.handle ? `：${l.handle}` : ""} {l.verified ? "✓ 已认证" : "（未认证）"}
              </a>
            ))}
          </div>
        )}
        {((p.douyin && !p.douyin.verified) || (p.xiaohongshu && !p.xiaohongshu.verified)) && <small className="muted">未认证：本站尚未核对这个账号是否属于本人。</small>}
      </section>
      <section className="stack">
        <h2>二创作品</h2>
        {p.fan_works.length === 0 ? <div className="empty compact"><p>还没有公开的二创作品。</p></div> : (
          <div className="cover-grid">
            {p.fan_works.map((w) => (
              <Link key={w.content_id} to={`/posts/${w.content_id}`} className="cover-card" aria-label={`${w.title}`}>
                <img src={`/api/v1/contents/${w.content_id}/poster`} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />
                <span className="cover-meta"><b>{w.title}</b><small>▶ {w.views} · ♥ {w.like_count}</small></span>
              </Link>
            ))}
          </div>
        )}
      </section>
      {p.novels && p.novels.length > 0 && (
        <section className="stack" aria-labelledby="person-novels-heading">
          <h2 id="person-novels-heading">小说作品</h2>
          {p.novels.map((novel) => (
            <Link key={novel.id} className="post-card" to={`/novels/${novel.id}`}>
              <span className="post-title">{novel.title}</span>
              <small className="muted">{novel.chapter_count} 章</small>
            </Link>
          ))}
        </section>
      )}
      <PersonPodcasts authorId={p.id} />
      <section className="stack" id="person-posts" aria-labelledby="person-posts-heading">
        <h2 id="person-posts-heading">贴吧帖子</h2>
        {p.posts?.length ? (
          <>
            {p.posts.map((post) => (
              <Link key={post.id} className="post-card" to={`/community/p/${post.id}`}>
                <span className="post-title">{post.title}</span>
                <time className="muted" dateTime={post.published_at}>{personDate.format(new Date(post.published_at))}</time>
              </Link>
            ))}
            {p.post_count > p.posts.length && <small className="muted">这里显示最近发布的 {p.posts.length} 篇帖子。</small>}
          </>
        ) : <div className="empty compact"><p>还没有公开的贴吧帖子。</p></div>}
      </section>
    </div>
  );
}

// ── 后台：抖音 / 小红书主页认证审核 ─────────────────────────────────────────

interface AdminLink extends DouyinLink { id: string; platform: SocialPlatform; login_name: string; display_name: string; identity_id: string; requested_at: string | null; reviewed_at: string | null; reviewer: string | null }

export function AdminDouyinReviews() {
  const [status, setStatus] = useState("pending");
  const [rows, setRows] = useState<AdminLink[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api<AdminLink[]>("GET", `/admin/social-links?status=${status}`).then((r) => setRows(r.data)).catch((e) => setMsg(errorText(e)));
  useEffect(() => { setRows(null); void load(); }, [status]);
  async function review(r: AdminLink, decision: "verified" | "rejected") {
    const note = decision === "rejected" ? prompt("未通过原因（会通知会员）", `没有在${SOCIAL_UI[r.platform].name}简介里找到验证码`) : "";
    if (note === null) return;
    try { await api("POST", `/admin/social-links/${r.id}/review`, { decision, note: note || undefined }); setMsg(`${r.display_name}：${decision === "verified" ? "已通过" : "已驳回"}`); await load(); }
    catch (e) { setMsg(errorText(e)); }
  }
  return (
    <div className="stack">
      <h1>抖音 / 小红书认证</h1>
      <p className="muted">打开会员的主页链接，确认「简介」里有对应的验证码后点「通过」。两个平台都会拦截程序读取，所以需要人工核对。每笔结果都会记下审核人和时间。</p>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        {[["pending", "待审核"], ["verified", "已认证"], ["rejected", "未通过"], ["unverified", "未申请"], ["all", "全部"]].map(([k, l]) => (
          <button key={k} className={`btn small ${status === k ? "primary" : ""}`} onClick={() => setStatus(k!)}>{l}</button>
        ))}
      </div>
      {msg && <div className="alert ok" role="status">{msg}</div>}
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <div className="empty compact">没有记录</div> : (
        <ul className="list card">
          {rows.map((r) => (
            <li key={r.id}>
              <div>
                <div><Link to={`/u/${r.identity_id}`}>{r.display_name}</Link> <small className="muted">@{r.login_name}</small> <span className="tag accent">{SOCIAL_UI[r.platform].name}</span> <span className="tag">{DOUYIN_STATUS[r.status]}</span></div>
                <small><a href={r.url} target="_blank" rel="noopener noreferrer nofollow">{r.url}</a>{r.handle && ` · ${r.handle}`}</small>
                <div>验证码：<b style={{ letterSpacing: 1 }}>{r.verify_code}</b>{r.requested_at && <small className="muted"> · 申请于 {new Date(r.requested_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>}</div>
                {r.reviewer && r.reviewed_at && <small className="muted">审核人：{r.reviewer} · {new Date(r.reviewed_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>}
              </div>
              <div className="row" style={{ gap: 8 }}>
                {r.status !== "verified" && <button className="btn small primary" onClick={() => review(r, "verified")}>通过</button>}
                {r.status !== "rejected" && <button className="btn small" onClick={() => review(r, "rejected")}>驳回</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
