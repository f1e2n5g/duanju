import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import { api, ApiError, errorText, fieldErrors } from "../api";
import { TurnstileBox, type TurnstileHandle } from "../components/Turnstile";
import { useSession } from "../session";
import { OAuthButtons, OAuthNotice } from "./social";
import { LegalLinks } from "./legal";

export function Field(props: { id: string; label: string; type?: string; value: string; onChange: (v: string) => void; error?: string; hint?: string; autoComplete?: string; inputMode?: "numeric" | "text" }) {
  const errId = `${props.id}-err`;
  const hintId = `${props.id}-hint`;
  return (
    <div className="field">
      <label htmlFor={props.id}>{props.label}</label>
      <input
        id={props.id}
        type={props.type ?? "text"}
        value={props.value}
        autoComplete={props.autoComplete}
        inputMode={props.inputMode}
        onChange={(e) => props.onChange(e.target.value)}
        aria-invalid={!!props.error}
        aria-describedby={[props.error ? errId : "", props.hint ? hintId : ""].filter(Boolean).join(" ") || undefined}
        required
      />
      {props.hint && <span className="hint" id={hintId}>{props.hint}</span>}
      {props.error && <span className="err" id={errId}>{props.error}</span>}
    </div>
  );
}

/** 从 URL 片段读取一次性令牌后立即从地址栏清除 */
function useFragmentToken(): string | null {
  const [token] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("token"));
  useEffect(() => {
    if (window.location.hash) history.replaceState(null, "", window.location.pathname);
  }, []);
  return token;
}

export function LoginPage() {
  const nav = useNavigate();
  // 从「我的」等需登录页跳来时，登录后回到原页面（只接受站内路径）
  const from = (useLocation().state as { from?: string } | null)?.from;
  const back = from && from.startsWith("/") && !from.startsWith("//") ? from : "/";
  const { refresh, site } = useSession();
  const [loginName, setLoginName] = useState(() => localStorage.getItem("login.name") ?? "");
  const [remember, setRemember] = useState(() => localStorage.getItem("login.remember") !== "0");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [tsToken, setTsToken] = useState("");
  const tsRef = useRef<TurnstileHandle>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (site?.turnstile_site_key && !tsToken) {
      setErr("请先完成安全验证");
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ is_staff: boolean; mfa_required: boolean; challenge_id: string | null }>("POST", "/auth/sessions", {
        login_name: loginName,
        password,
        remember,
        ...(tsToken ? { turnstile_token: tsToken } : {}),
      });
      localStorage.setItem("login.remember", remember ? "1" : "0");
      if (remember) localStorage.setItem("login.name", loginName.trim()); else localStorage.removeItem("login.name");
      if (r.data.mfa_required && r.data.challenge_id) {
        setPassword("");
        setShowPassword(false);
        setChallenge(r.data.challenge_id);
        return;
      }
      await refresh();
      nav(r.data.is_staff ? "/admin" : back, { replace: true });
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      tsRef.current?.reset();
      setTsToken("");
      setBusy(false);
    }
  }

  if (challenge) {
    return (
      <div className="auth-wrap card">
        <h1>二次验证</h1>
        <MfaCodeForm challengeId={challenge} onDone={async () => { await refresh(); nav("/admin"); }} />
        <p className="muted"><button type="button" className="btn ghost small" onClick={() => setChallenge(null)}>返回重新登录</button>（验证码页面 5 分钟内有效）</p>
      </div>
    );
  }

  return (
    <div className="auth-wrap card login-card">
      <h1>登录</h1>
      <OAuthNotice />
      <form className="form" onSubmit={submit} noValidate>
        {err && <div className="alert error" role="alert">{err}</div>}
        <Field id="login" label="登录名或邮箱" value={loginName} onChange={setLoginName} autoComplete="username" />
        <div className="login-password">
          <Field id="password" label="密码" type={showPassword ? "text" : "password"} value={password} onChange={setPassword} autoComplete="current-password" />
          <button type="button" className="btn ghost small" aria-controls="password" onClick={() => setShowPassword(!showPassword)}>
            {showPassword ? "隐藏" : "显示"}
          </button>
        </div>
        <label className="login-remember"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> 30 天内保持登录，并记住账号<small className="muted">（公用电脑请勿勾选；密码可交给浏览器保存）</small></label>
        <TurnstileBox ref={tsRef} siteKey={site?.turnstile_site_key} action="login" onToken={setTsToken} />
        <button className="btn primary" disabled={busy}>{busy ? "正在登录…" : "登录"}</button>
        <RegisterLink />
      </form>
      <OAuthButtons returnTo={back === "/" ? "/me" : back} />
      <LegalLinks />
    </div>
  );
}

function RegisterLink() {
  const { site } = useSession();
  return (
    <p className="muted">
      {!["invite_only", "invite_link"].includes(site?.registration_mode ?? "") && <>还没有账号？<Link to="/register">注册</Link> · </>}
      <Link to="/forgot-password">忘记密码</Link>
    </p>
  );
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** 邮箱 + 发送验证码按钮；send 默认走公开的 /auth/email-codes */
export function EmailCodeField({ email, setEmail, purpose, error, label = "邮箱", required = true, send, extraBody, beforeSend, onAfterAttempt }: {
  email: string;
  setEmail: (v: string) => void;
  purpose?: "register" | "reset";
  error?: string;
  label?: string;
  required?: boolean;
  send?: () => Promise<unknown>;
  extraBody?: Record<string, unknown>;
  beforeSend?: () => string | null;
  onAfterAttempt?: () => void;
}) {
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  return (
    <div className="field">
      <label htmlFor="email">{label}</label>
      <div className="row" style={{ flexWrap: "nowrap" }}>
        <input id="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required={required} aria-invalid={!!error} />
        <button type="button" className="btn small" style={{ whiteSpace: "nowrap" }} disabled={busy || wait > 0 || !EMAIL_RE.test(email.trim())} onClick={async () => {
          setMsg(null);
          const preErr = beforeSend?.();
          if (preErr) {
            setMsg({ ok: false, text: preErr });
            return;
          }
          setBusy(true);
          try {
            await (send ? send() : api("POST", "/auth/email-codes", { email, purpose, ...(extraBody ?? {}) }));
            setWait(60);
            setMsg({ ok: true, text: "验证码已发送，请查看邮箱（10 分钟内有效；没收到请检查垃圾邮件）" });
          } catch (e) {
            const f = fieldErrors(e);
            setMsg({ ok: false, text: f.invite ?? f.email ?? f.password ?? (e instanceof ApiError || !(e instanceof Error) ? errorText(e) : e.message) });
          } finally {
            onAfterAttempt?.();
            setBusy(false);
          }
        }}>{busy ? "发送中…" : wait > 0 ? `${wait} 秒后重发` : "发送验证码"}</button>
      </div>
      {msg && <span className={msg.ok ? "hint" : "err"} role="status">{msg.text}</span>}
      {error && <span className="err">{error}</span>}
    </div>
  );
}

function EmailRegisterForm({ emailRequired }: { emailRequired: boolean }) {
  const nav = useNavigate();
  const { refresh, site } = useSession();
  const [f, setF] = useState({ email: "", code: "", login_name: "", display_name: "", password: "", password2: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tsToken, setTsToken] = useState("");
  const tsRef = useRef<TurnstileHandle>(null);
  const withEmail = emailRequired || f.email.trim() !== "";
  const resetTurnstile = () => {
    tsRef.current?.reset();
    setTsToken("");
  };
  return (
    <div className="auth-wrap card">
      <h1>注册</h1>
      <p className="muted">
        {emailRequired
          ? "注册需要验证邮箱。之后可用登录名或邮箱登录，忘记密码时可通过邮箱找回。"
          : "邮箱选填：绑定后可用邮箱登录，忘记密码时可自助找回；也可以注册后在账号设置中绑定。"}
      </p>
      <form className="form" noValidate onSubmit={async (e) => {
        e.preventDefault(); setErr(null); setFe({});
        if (emailRequired && !f.email.trim()) return setFe({ email: "请填写邮箱" });
        if (withEmail && !/^\d{6}$/.test(f.code.trim())) return setFe({ code: "请输入邮箱收到的 6 位验证码" });
        if (f.password !== f.password2) return setFe({ password2: "两次输入的密码不一致" });
        if (site?.turnstile_site_key && !tsToken) return setErr("请先完成安全验证");
        setBusy(true);
        try {
          const ref = new URLSearchParams(window.location.search).get("invite");
          await api("POST", "/auth/registrations", { ...(ref ? { invite: ref } : {}), ...(withEmail ? { email: f.email, code: f.code.trim() } : {}), login_name: f.login_name, display_name: f.display_name, password: f.password, ...(tsToken ? { turnstile_token: tsToken } : {}) });
          await refresh(); nav("/");
        } catch (e2) { setFe(fieldErrors(e2)); setErr(errorText(e2)); }
        finally { resetTurnstile(); setBusy(false); }
      }}>
        {err && <div className="alert error" role="alert">{err}</div>}
        <EmailCodeField
          email={f.email}
          setEmail={(v) => setF({ ...f, email: v })}
          purpose="register"
          error={fe.email}
          label={emailRequired ? "邮箱" : "邮箱（选填）"}
          required={emailRequired}
          beforeSend={() => (site?.turnstile_site_key && !tsToken ? "请先完成下方安全验证后再发送验证码" : null)}
          extraBody={tsToken ? { turnstile_token: tsToken } : undefined}
          onAfterAttempt={resetTurnstile}
        />
        {withEmail && <Field id="code" label="邮箱验证码" value={f.code} onChange={(v) => setF({ ...f, code: v })} error={fe.code} inputMode="numeric" autoComplete="one-time-code" />}
        <Field id="login" label="登录名" value={f.login_name} onChange={(v) => setF({ ...f, login_name: v })} error={fe.login_name} hint="3–32 位字母、数字、下划线、点或连字符" autoComplete="username" />
        <Field id="display" label="昵称" value={f.display_name} onChange={(v) => setF({ ...f, display_name: v })} error={fe.display_name} hint="对外显示，最多 30 字" />
        <Field id="password" label="密码" type="password" value={f.password} onChange={(v) => setF({ ...f, password: v })} error={fe.password} hint="至少 8 位，需同时包含英文字母和数字" autoComplete="new-password" />
        <Field id="password2" label="再次输入密码" type="password" value={f.password2} onChange={(v) => setF({ ...f, password2: v })} error={fe.password2} autoComplete="new-password" />
        <TurnstileBox ref={tsRef} siteKey={site?.turnstile_site_key} action="register" onToken={setTsToken} />
        <button className="btn primary" disabled={busy}>{busy ? "正在提交…" : "注册并登录"}</button>
        <p className="muted">已有账号？<Link to="/login">登录</Link></p>
      </form>
    </div>
  );
}

export function ForgotPasswordPage() {
  const nav = useNavigate();
  const { site } = useSession();
  const [f, setF] = useState({ email: "", code: "", password: "", password2: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [tsToken, setTsToken] = useState("");
  const tsRef = useRef<TurnstileHandle>(null);
  const resetTurnstile = () => {
    tsRef.current?.reset();
    setTsToken("");
  };
  if (site && site.features.email_registration !== "available") {
    return (
      <div className="auth-wrap card">
        <h1>找回密码</h1>
        <div className="alert warn">邮件服务暂未开通，暂时无法自助找回密码。请联系站点管理员协助重设。</div>
        <Link to="/login">返回登录</Link>
      </div>
    );
  }
  return (
    <div className="auth-wrap card">
      <h1>找回密码</h1>
      <p className="muted">向账号绑定的邮箱发送验证码后设置新密码。重设后所有设备需要重新登录。</p>
      <div className="alert warn">只有已绑定邮箱的账号可以自助找回。若从未绑定邮箱，请联系站点管理员；能登录时请到「我的 › 账号设置」绑定邮箱。</div>
      <form className="form" noValidate onSubmit={async (e) => {
        e.preventDefault(); setMsg(null); setFe({});
        if (f.password !== f.password2) return setFe({ password2: "两次输入的密码不一致" });
        if (site?.turnstile_site_key && !tsToken) return setMsg({ kind: "error", text: "请先完成安全验证" });
        setBusy(true);
        try { await api("POST", "/auth/password-resets", { email: f.email, code: f.code.trim(), new_password: f.password, ...(tsToken ? { turnstile_token: tsToken } : {}) }); setMsg({ kind: "ok", text: "密码已重设，请重新登录" }); setTimeout(() => nav("/login"), 1200); }
        catch (e2) { setFe(fieldErrors(e2)); setMsg({ kind: "error", text: errorText(e2) }); }
        finally { resetTurnstile(); setBusy(false); }
      }}>
        {msg && <div className={`alert ${msg.kind}`} role="status">{msg.text}</div>}
        <EmailCodeField
          email={f.email}
          setEmail={(v) => setF({ ...f, email: v })}
          purpose="reset"
          label="绑定的邮箱"
          error={fe.email}
          beforeSend={() => (site?.turnstile_site_key && !tsToken ? "请先完成下方安全验证后再发送验证码" : null)}
          extraBody={tsToken ? { turnstile_token: tsToken } : undefined}
          onAfterAttempt={resetTurnstile}
        />
        <Field id="code" label="邮箱验证码" value={f.code} onChange={(v) => setF({ ...f, code: v })} error={fe.code} inputMode="numeric" autoComplete="one-time-code" />
        <Field id="password" label="新密码" type="password" value={f.password} onChange={(v) => setF({ ...f, password: v })} error={fe.new_password} hint="至少 8 位，需同时包含英文字母和数字" autoComplete="new-password" />
        <Field id="password2" label="再次输入新密码" type="password" value={f.password2} onChange={(v) => setF({ ...f, password2: v })} error={fe.password2} autoComplete="new-password" />
        <TurnstileBox ref={tsRef} siteKey={site?.turnstile_site_key} action="reset" onToken={setTsToken} />
        <button className="btn primary" disabled={busy}>{busy ? "正在提交…" : "重设密码"}</button>
      </form>
    </div>
  );
}

/** 注册前检测当前网络（IP）：同一 IP 注册太多次时直接提示，不显示表单 */
function useRegisterIpCheck() {
  const [st, setSt] = useState<{ allowed: boolean; ip_masked: string; message: string | null } | null>(null);
  useEffect(() => {
    api<{ allowed: boolean; ip_masked: string; message: string | null }>("GET", "/auth/registration-ip-check").then((r) => setSt(r.data)).catch(() => setSt(null));
  }, []);
  return st;
}

function RegisterIpLine({ st }: { st: { allowed: boolean; ip_masked: string } | null }) {
  if (!st) return null;
  return <p className="reg-ip-line muted" role="status"><i className="ok" aria-hidden="true" />网络检测：当前网络 {st.ip_masked} 可以注册</p>;
}

export function RegisterPage() {
  const ipCheck = useRegisterIpCheck();
  if (ipCheck && !ipCheck.allowed) {
    return (
      <div className="auth-wrap card">
        <h1>注册</h1>
        <p className="reg-ip-line muted"><i className="bad" aria-hidden="true" />网络检测：当前网络 {ipCheck.ip_masked}</p>
        <div className="alert error" role="alert">{ipCheck.message ?? "当前注册次数过多，无法注册"}</div>
        <p className="muted">这个网络近期已经注册过账号。如果你已有账号，请直接登录；忘记密码可以用邮箱找回。</p>
        <div className="row"><Link className="btn primary" to="/login">去登录</Link><Link className="btn" to="/forgot-password">找回密码</Link></div>
      </div>
    );
  }
  return <>{ipCheck && <div className="reg-ip-wrap"><RegisterIpLine st={ipCheck} /></div>}<RegisterPageInner /></>;
}

function RegisterPageInner() {
  const nav = useNavigate();
  const { site, refresh } = useSession();
  const emailReady = site?.features.email_registration === "available";
  if (site?.registration_mode === "email_verified") return <EmailRegisterForm emailRequired />;
  if (site?.registration_mode === "invite_code") return <InviteRegisterForm kind="code" />;
  if (site?.registration_mode === "invite_link") return <InviteRegisterForm kind="link" />;
  // 开放注册：不在注册时要求邮箱（避免发信额度不足时卡住注册），注册后可在“账号设置”绑定邮箱
  void emailReady;
  if (site && site.registration_mode !== "open") {
    return <div className="auth-wrap card"><h1>注册</h1><div className="alert warn">目前仅限受邀用户注册。</div><Link to="/login">已有账号？登录</Link></div>;
  }
  return (
    <AccountForm
      title="注册"
      intro="注册后可以点赞、追剧、评论和每日签到。注册后建议到“我的 › 账号设置”绑定邮箱，方便找回密码。"
      submitLabel="注册并登录"
      turnstileAction="register"
      onSubmit={async (b) => {
        const ref = new URLSearchParams(window.location.search).get("invite");
        await api("POST", "/auth/registrations", ref ? { ...b, invite: ref } : b);
        await refresh();
        nav("/");
      }}
    />
  );
}

/** 邀请注册：邀请码（手动填写）或邀请链接（从 ?invite= 读取）。邮箱选填，填写则需验证。 */
function InviteRegisterForm({ kind }: { kind: "code" | "link" }) {
  const nav = useNavigate();
  const { refresh, site } = useSession();
  const [fromUrl] = useState(() => new URLSearchParams(window.location.search).get("invite") ?? "");
  const [f, setF] = useState({ invite: fromUrl, email: "", code: "", login_name: "", display_name: "", password: "", password2: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [tsToken, setTsToken] = useState("");
  const tsRef = useRef<TurnstileHandle>(null);
  const withEmail = f.email.trim() !== "";
  const emailReady = site?.features.email_registration === "available";
  const resetTurnstile = () => {
    tsRef.current?.reset();
    setTsToken("");
  };

  // 邀请链接：打开页面时先检查链接是否还能用
  useEffect(() => {
    if (kind !== "link" || !fromUrl) return;
    api<{ remaining: number | null; expires_at: string | null; member?: boolean }>("GET", `/auth/registration-invites/check?invite=${encodeURIComponent(fromUrl)}`)
      .then((r) => setCheck(r.data.member ? { ok: true, text: "好友邀请有效。想拿新人积分：注册时填写邮箱并输入验证码（或注册后到「我的 › 账号与安全」补绑邮箱）；邀请你的好友也绑定邮箱后，你们俩的积分会自动入账。" } : { ok: true, text: `邀请有效，还可注册 ${r.data.remaining} 人${r.data.expires_at ? `，${new Date(r.data.expires_at).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })} 前有效` : ""}` }))
      .catch((e) => setCheck({ ok: false, text: errorText(e) }));
  }, [kind, fromUrl]);

  if (kind === "link" && !fromUrl) {
    return <div className="auth-wrap card"><h1>注册</h1><div className="alert warn">目前只能通过邀请链接注册。请向邀请人索取链接后直接打开。</div><Link to="/login">已有账号？登录</Link></div>;
  }
  return (
    <div className="auth-wrap card">
      <h1>注册</h1>
      <p className="muted">{kind === "code" ? "目前凭邀请码注册。邀请码有使用次数限制，用完即失效。" : "你正在通过邀请链接注册。"}邮箱选填，绑定后可用邮箱登录和找回密码；通过好友邀请注册的，<b>要绑定邮箱才能领邀请积分</b>。</p>
      {check && <div className={`alert ${check.ok ? "ok" : "error"}`} role="status">{check.text}</div>}
      <form className="form" noValidate onSubmit={async (e) => {
        e.preventDefault(); setErr(null); setFe({});
        if (kind === "code" && !f.invite.trim()) return setFe({ invite: "请填写邀请码" });
        if (withEmail && !/^\d{6}$/.test(f.code.trim())) return setFe({ code: "请输入邮箱收到的 6 位验证码" });
        if (f.password !== f.password2) return setFe({ password2: "两次输入的密码不一致" });
        if (site?.turnstile_site_key && !tsToken) return setErr("请先完成安全验证");
        setBusy(true);
        try {
          await api("POST", "/auth/registrations", { invite: f.invite.trim(), ...(withEmail ? { email: f.email, code: f.code.trim() } : {}), login_name: f.login_name, display_name: f.display_name, password: f.password, ...(tsToken ? { turnstile_token: tsToken } : {}) });
          await refresh(); nav("/");
        } catch (e2) { setFe(fieldErrors(e2)); setErr(errorText(e2)); }
        finally { resetTurnstile(); setBusy(false); }
      }}>
        {err && <div className="alert error" role="alert">{err}</div>}
        {kind === "code" && <Field id="invite" label="邀请码" value={f.invite} onChange={(v) => setF({ ...f, invite: v })} error={fe.invite} hint="例如 ABCD-EFGH-JKMN 或好友的 WK 开头邀请码，不区分大小写" autoComplete="off" />}
        {kind === "link" && fe.invite && <span className="err">{fe.invite}</span>}
        <Field id="login" label="登录名" value={f.login_name} onChange={(v) => setF({ ...f, login_name: v })} error={fe.login_name} hint="3–32 位字母、数字、下划线、点或连字符" autoComplete="username" />
        <Field id="display" label="昵称" value={f.display_name} onChange={(v) => setF({ ...f, display_name: v })} error={fe.display_name} hint="对外显示，最多 30 字" />
        <Field id="password" label="密码" type="password" value={f.password} onChange={(v) => setF({ ...f, password: v })} error={fe.password} hint="至少 8 位，需同时包含英文字母和数字" autoComplete="new-password" />
        <Field id="password2" label="再次输入密码" type="password" value={f.password2} onChange={(v) => setF({ ...f, password2: v })} error={fe.password2} autoComplete="new-password" />
        {emailReady && <>
          <EmailCodeField
            email={f.email}
            setEmail={(v) => setF({ ...f, email: v })}
            purpose="register"
            error={fe.email}
            label="邮箱（选填）"
            required={false}
            beforeSend={() => {
              if (kind === "code" && !f.invite.trim()) return "请先填写邀请码再获取验证码";
              if (check !== null && !check.ok) return check.text;
              if (site?.turnstile_site_key && !tsToken) return "请先完成下方安全验证后再发送验证码";
              return null;
            }}
            extraBody={{ invite: f.invite.trim(), ...(tsToken ? { turnstile_token: tsToken } : {}) }}
            onAfterAttempt={resetTurnstile}
          />
          {withEmail && <Field id="code" label="邮箱验证码" value={f.code} onChange={(v) => setF({ ...f, code: v })} error={fe.code} inputMode="numeric" autoComplete="one-time-code" />}
        </>}
        <TurnstileBox ref={tsRef} siteKey={site?.turnstile_site_key} action="register" onToken={setTsToken} />
        <button className="btn primary" disabled={busy || (check !== null && !check.ok)}>{busy ? "正在提交…" : "注册并登录"}</button>
        <p className="muted">已有账号？<Link to="/login">登录</Link></p>
      </form>
      <OAuthButtons mode="register" />
      <LegalLinks />
    </div>
  );
}

function AccountForm(props: { title: string; intro: string; submitLabel: string; turnstileAction?: "register"; onSubmit: (b: { login_name: string; password: string; display_name: string; turnstile_token?: string }) => Promise<void> }) {
  const { site } = useSession();
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [tsToken, setTsToken] = useState("");
  const tsRef = useRef<TurnstileHandle>(null);
  const needTurnstile = Boolean(props.turnstileAction && site?.turnstile_site_key);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setFe({});
    if (password !== password2) {
      setFe({ password2: "两次输入的密码不一致" });
      return;
    }
    if (needTurnstile && !tsToken) {
      setErr("请先完成安全验证");
      return;
    }
    setBusy(true);
    try {
      await props.onSubmit({ login_name: loginName, password, display_name: displayName, ...(needTurnstile && tsToken ? { turnstile_token: tsToken } : {}) });
    } catch (e2) {
      setFe(fieldErrors(e2));
      setErr(errorText(e2));
    } finally {
      if (props.turnstileAction) {
        tsRef.current?.reset();
        setTsToken("");
      }
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap card">
      <h1>{props.title}</h1>
      <p className="muted">{props.intro}</p>
      <form className="form" onSubmit={submit} noValidate>
        {err && <div className="alert error" role="alert">{err}</div>}
        <Field id="login" label="登录名" value={loginName} onChange={setLoginName} error={fe.login_name} hint="3–32 位字母、数字、下划线、点或连字符" autoComplete="username" />
        <Field id="display" label="昵称" value={displayName} onChange={setDisplayName} error={fe.display_name} hint="对外显示，最多 30 字" />
        <Field id="password" label="密码" type="password" value={password} onChange={setPassword} error={fe.password} hint="至少 8 位，需同时包含英文字母和数字" autoComplete="new-password" />
        <Field id="password2" label="再次输入密码" type="password" value={password2} onChange={setPassword2} error={fe.password2} autoComplete="new-password" />
        {props.turnstileAction && <TurnstileBox ref={tsRef} siteKey={site?.turnstile_site_key} action={props.turnstileAction} onToken={setTsToken} />}
        <button className="btn primary" disabled={busy}>{busy ? "正在提交…" : props.submitLabel}</button>
      </form>
    </div>
  );
}

export function OwnerSetupPage() {
  const token = useFragmentToken();
  const nav = useNavigate();
  const { refresh } = useSession();
  if (!token) {
    return (
      <div className="auth-wrap card">
        <h1>站主初始化</h1>
        <div className="alert warn">初始化链接无效。请由运维人员运行 <code>pnpm bootstrap-owner</code> 生成新的一次性链接（15 分钟内有效）。</div>
      </div>
    );
  }
  return (
    <AccountForm
      title="创建站主账号"
      intro="这是一次性初始化链接，只能使用一次，15 分钟内有效。"
      submitLabel="创建站主账号"
      onSubmit={async (b) => {
        await api("POST", "/auth/owner-bootstrap/accept", { token, ...b });
        await refresh();
        nav("/admin");
      }}
    />
  );
}

export function InvitePage() {
  const token = useFragmentToken();
  const nav = useNavigate();
  const { me, refresh } = useSession();
  const [err, setErr] = useState<string | null>(null);
  if (!token) {
    return (
      <div className="auth-wrap card">
        <h1>接受邀请</h1>
        <div className="alert warn">邀请链接无效或已被打开过。请联系邀请人重新发送。</div>
      </div>
    );
  }
  const after = async (r: { data: { kind?: string } }) => {
    await refresh();
    nav(r.data.kind === "staff" ? "/admin" : "/");
  };
  return (
    <div className="stack">
      {me && (
        <div className="auth-wrap card">
          <h2>以当前账号接受</h2>
          <p className="muted">你已登录为 {me.identity?.display_name}（{me.login_name}）。工作人员邀请可以直接加入当前账号。</p>
          {err && <div className="alert error" role="alert">{err}</div>}
          <button
            className="btn"
            onClick={async () => {
              try {
                await after(await api<{ kind?: string }>("POST", "/auth/invitations/accept", { token }));
              } catch (e) {
                setErr(e instanceof ApiError && e.code === "VALIDATION_FAILED" ? "此邀请需要创建新账号" : errorText(e));
              }
            }}
          >
            用当前账号接受
          </button>
        </div>
      )}
      <AccountForm
        title="创建账号"
        intro="你收到了武凯凯武主群的邀请。邀请链接只能使用一次。"
        submitLabel="创建账号并接受邀请"
        onSubmit={async (b) => after(await api<{ kind?: string }>("POST", "/auth/invitations/accept", { token, ...b }))}
      />
    </div>
  );
}

/** 规范化恢复码输入：允许小写、空格、漏写连字符 */
function normalizeMfaCode(raw: string): string {
  const v = raw.trim().toUpperCase();
  if (/^\d{6}$/.test(v)) return v;
  const plain = v.replace(/[^A-Z0-9]/g, "");
  return plain.length === 12 ? `${plain.slice(0, 4)}-${plain.slice(4, 8)}-${plain.slice(8)}` : v;
}

/** 输入验证器上的 6 位验证码（或恢复码）完成登录 */
function MfaCodeForm({ challengeId, onDone }: { challengeId: string; onDone: () => Promise<void> }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <form
      className="form"
      noValidate
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        try {
          await api("POST", "/auth/mfa/verify", { challenge_id: challengeId, code: normalizeMfaCode(code) });
          await onDone();
        } catch (e2) {
          setErr(errorText(e2));
          setCode("");
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="muted">请打开手机上的验证器 App，输入「武凯凯武主群」当前显示的 6 位数字。手机不在身边时，可输入一组恢复码（每组只能用一次）。</p>
      {err && <div className="alert error" role="alert">{err}</div>}
      <Field id="mfa-code" label="验证码" value={code} onChange={setCode} autoComplete="one-time-code" hint="6 位数字，或 XXXX-XXXX-XXXX 格式的恢复码" />
      <button className="btn primary" disabled={busy || code.trim().length < 6}>{busy ? "正在验证…" : "验证并进入"}</button>
    </form>
  );
}

/**
 * 二次验证（D-026）：站主 / 超管必须绑定验证器。
 * - 未绑定：输入密码 → 显示密钥 → 输入验证码确认 → 保存恢复码
 * - 已绑定但本次登录未验证（例如旧会话）：直接输入验证码
 */
export function MfaPage() {
  const { me, loading, refresh } = useSession();
  const nav = useNavigate();
  const [password, setPassword] = useState("");
  const [enroll, setEnroll] = useState<{ enrollment_id: string; secret: string; otpauth_uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) return <Navigate to="/login" replace />;
  if (!me.staff) return <Navigate to="/" replace />;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // 刚绑定完成：恢复码只显示这一次
  if (codes) {
    return (
      <div className="auth-wrap card">
        <h1>保存恢复码</h1>
        <div className="alert warn" role="alert">这 10 组恢复码只显示这一次。手机丢失或换机时，用其中一组即可登录（每组只能用一次）。请抄写或打印后放在安全的地方，不要截图发到聊天软件里。</div>
        <pre style={{ userSelect: "all", fontSize: "1.1em", lineHeight: 1.8 }}>{codes.join("\n")}</pre>
        <label className="row"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> 我已妥善保存恢复码</label>
        <button className="btn primary" disabled={!saved} onClick={async () => { await refresh(); nav("/admin"); }}>完成，进入后台</button>
      </div>
    );
  }

  if (me.mfa_confirmed) {
    // 已验证，或后台未开启二次验证：直接进后台
    if (me.auth_level === "mfa" || !me.staff.mfa_enforced) return <Navigate to="/admin" replace />;
    return (
      <div className="auth-wrap card">
        <h1>二次验证</h1>
        {err && <div className="alert error" role="alert">{err}</div>}
        {challenge ? (
          <MfaCodeForm challengeId={challenge} onDone={async () => { await refresh(); nav("/admin"); }} />
        ) : (
          <>
            <p className="muted">进入后台前需要输入验证器上的验证码。</p>
            <button className="btn primary" disabled={busy} onClick={() => run(async () => {
              const r = await api<{ challenge_id: string }>("POST", "/auth/mfa/challenges", {});
              setChallenge(r.data.challenge_id);
            })}>开始验证</button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="auth-wrap card">
      <h1>绑定二次验证</h1>
      <p className="muted">
        {me.staff.mfa_enforced
          ? "站主与超级管理员必须绑定二次验证：即使密码泄露，没有你的手机也无法进入后台。"
          : "后台目前没有开启强制二次验证，绑定是可选的。绑定后，站主可在「站点设置 › 后台安全」开启，开启后登录后台需要输入验证码。"}
      </p>
      {err && <div className="alert error" role="alert">{err}</div>}
      {!enroll ? (
        <form className="form" noValidate onSubmit={(e) => { e.preventDefault(); void run(async () => {
          const r = await api<{ enrollment_id: string; secret: string; otpauth_uri: string }>("POST", "/auth/mfa/enrollment", { password });
          setEnroll(r.data);
          setPassword("");
        }); }}>
          <p>第 1 步：在手机上安装任意验证器 App（iPhone 可直接用系统自带的「密码」App；也可用阿里云 App 的「虚拟 MFA」、腾讯身份验证器、Microsoft Authenticator 等），然后输入当前密码继续。</p>
          <Field id="mfa-pw" label="当前密码" type="password" value={password} onChange={setPassword} autoComplete="current-password" />
          <button className="btn primary" disabled={busy || !password}>{busy ? "请稍候…" : "下一步"}</button>
        </form>
      ) : (
        <form className="form" noValidate onSubmit={(e) => { e.preventDefault(); void run(async () => {
          const r = await api<{ recovery_codes: string[] }>("POST", "/auth/mfa/confirm", { enrollment_id: enroll.enrollment_id, code: code.trim() });
          setCodes(r.data.recovery_codes);
        }); }}>
          <p>第 2 步：在验证器 App 中选择「添加账号 › 输入设置密钥」，账号名填「武凯凯武主群」，类型选「基于时间」，密钥填下面这串：</p>
          <pre style={{ userSelect: "all", fontSize: "1.1em", letterSpacing: "0.1em", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{enroll.secret.replace(/(.{4})/g, "$1 ").trim()}</pre>
          <p className="muted">如果是在手机上打开本页，也可以直接<a href={enroll.otpauth_uri}>点此添加到验证器</a>。密钥 15 分钟内有效，不要发给任何人。</p>
          <p>第 3 步：输入验证器显示的 6 位数字：</p>
          <Field id="mfa-confirm" label="验证码" value={code} onChange={setCode} autoComplete="one-time-code" inputMode="numeric" />
          <button className="btn primary" disabled={busy || !/^\d{6}$/.test(code.trim())}>{busy ? "正在确认…" : "确认绑定"}</button>
        </form>
      )}
    </div>
  );
}