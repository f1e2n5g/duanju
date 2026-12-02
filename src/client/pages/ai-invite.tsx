import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, errorText } from "../api";
import { useSession } from "../session";
import { TurnShare, type ThreadSummary, type Turn } from "../components/AiContinue";
import { copyText } from "../aiShare";

/** 我的 AI 续写：对话列表 + 单段对话全文（?t=），可复制、生成长图、回到阅读页接着写 */
export function MyAiContinuationsPage() {
  const { me } = useSession();
  const [sp, setSp] = useSearchParams();
  const tid = sp.get("t");
  const [items, setItems] = useState<ThreadSummary[] | null>(null);
  const [one, setOne] = useState<{ thread: ThreadSummary; turns: Turn[]; novel_ai_enabled: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!me) return;
    setErr(null);
    if (tid) {
      setOne(null);
      api<{ thread: ThreadSummary; turns: Turn[]; novel_ai_enabled: boolean }>("GET", `/me/ai-threads/${tid}`).then((r) => setOne(r.data)).catch((e) => setErr(errorText(e)));
    } else api<{ items: ThreadSummary[] }>("GET", "/me/ai-threads").then((r) => setItems(r.data.items)).catch((e) => setErr(errorText(e)));
  }, [me, tid]);
  if (!me) return <div className="empty"><p>请先 <Link to="/login">登录</Link>。</p></div>;
  if (err) return <div className="alert error">{err}</div>;
  if (tid) {
    if (!one) return <p className="muted">正在加载…</p>;
    const t = one.thread;
    const good = one.turns.filter((x) => x.output_text);
    const whole = good.map((x) => x.output_text.trim()).join("\n\n");
    return (
      <div className="stack">
        <button className="btn ghost small" style={{ alignSelf: "flex-start" }} onClick={() => setSp({})}>‹ 我的续写</button>
        <section className="card stack">
          <h1 style={{ margin: 0, fontSize: 20 }}>{t.title}</h1>
          <small className="muted">《{t.novel_title}》接第 {t.chapter_no} 章 · {t.turn_count} 段 · 共 {t.total_chars} 字 · 最后更新 {new Date(t.updated_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            {one.novel_ai_enabled && <Link className="btn primary" to={`/novels/${t.novel_id}/read/${t.chapter_no}?ai=${t.id}`}>继续这段对话</Link>}
            <button className="btn" onClick={async () => setMsg((await copyText(whole)) ? "已复制整段对话的正文" : "复制失败")}>复制全部正文</button>
            {msg && <small className="muted">{msg}</small>}
          </div>
          {good.length > 1 && <TurnShare card={{ novelTitle: t.novel_title ?? "", chapterNo: t.chapter_no, text: whole }} />}
        </section>
        {one.turns.map((x, i) => (
          <section key={x.id} className="card stack ai-turn">
            <div className="ai-bubble me">{x.direction || (i === 0 ? "按剧情自然往下写" : "接着写")}<small> · 第 {i + 1} 段 · {x.length === "short" ? "短篇" : "中篇"}{x.parent_id ? " · 重写" : ""}</small></div>
            {x.output_text ? <div className="ai-cont-out full">{x.output_text.split(/\n+/).map((p, k) => <p key={k}>{p}</p>)}</div> : <p className="muted">这段没有写出来，积分已退还。</p>}
            <small className="muted">{x.output_chars} 字 · {x.charged > 0 ? `扣 ${x.charged} 积分` : "未扣积分"}</small>
            {x.output_text && <TurnShare card={{ novelTitle: t.novel_title ?? "", chapterNo: t.chapter_no, direction: x.direction, text: x.output_text }} />}
          </section>
        ))}
        <p className="muted" style={{ fontSize: 12 }}>续写内容不会公开（管理员可审查）。想公开分享，可以生成长图发给朋友，或到「创作 / 投稿小说」整理后投稿，审核通过才会公开。</p>
      </div>
    );
  }
  return (
    <div className="stack">
      <h1 style={{ margin: 0 }}>我的 AI 续写</h1>
      <p className="muted">在小说阅读页点「续写」，像聊天一样让 AI 接着往下写，每段对话都会保存在这里。第一次免费。</p>
      {!items ? <p className="muted">正在加载…</p> : items.length === 0 ? <div className="empty"><p>还没有续写对话。打开任意一本小说，点「AI 续写」就能开始，第一次免费。</p><Link className="btn primary" to="/novels">去书城挑一本</Link></div> : (
        <div className="card stack" style={{ gap: 0 }}>
          {items.map((it) => (
            <button key={it.id} className="ai-thread-open" style={{ borderBottom: "1px solid var(--line)" }} onClick={() => setSp({ t: it.id })}>
              <b className="ellipsis">{it.title}</b>
              <small className="muted">《{it.novel_title}》接第 {it.chapter_no} 章 · {it.turn_count} 段 · {it.total_chars} 字 · {new Date(it.updated_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>
              {it.last_preview && <small className="muted ellipsis">{it.last_preview}…</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface InviteSummary {
  enabled: boolean; my_email_verified?: boolean; code: string; link: string; inviter_reward: number; invitee_reward: number; monthly_reward_max: number; monthly_register_max: number;
  month_registered: number; month_rewarded: number; items: Array<{ name: string; status: string; created_at: string; settled_at: string | null }>;
}
const REF_STATUS: Record<string, string> = { pending: "已注册，待好友验证邮箱", waiting_invitee_email: "已注册，待好友绑定并验证邮箱", waiting_inviter_email: "好友已验证 · 等你绑定邮箱后发放", rewarded: "已验证，奖励已发放", capped: "已验证（本月奖励名额已满）", same_ip: "已验证（与你同一网络，不计奖励）", inactive: "账号已停用" };

/** 邀请好友 */
export function InviteFriendsPage() {
  const { me, site } = useSession();
  const [d, setD] = useState<InviteSummary | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => { if (me) api<InviteSummary>("GET", "/me/invite").then((r) => setD(r.data)).catch((e) => setErr(errorText(e))); }, [me]);
  if (!me) return <div className="empty"><p>请先 <Link to="/login">登录</Link>。</p></div>;
  if (err) return <div className="alert error">{err}</div>;
  if (!d) return <p className="muted">正在加载…</p>;
  const copy = (t: string, k: string) => void navigator.clipboard.writeText(t).then(() => setCopied(k)).catch(() => setErr("复制失败，请长按手动复制"));
  const closedReg = site?.registration_mode === "invite_only";
  return (
    <div className="stack">
      <h1 style={{ margin: 0 }}>邀请好友</h1>
      <section className="card stack">
        <p style={{ margin: 0 }}>好友用你的邀请链接注册，<b>你和好友都完成邮箱绑定</b>后：你得 <b>{d.inviter_reward}</b> 积分，好友得 <b>{d.invitee_reward}</b> 积分。</p>
        {d.my_email_verified === false && (
          <div className="alert warn">你还没绑定邮箱，邀请奖励会先帮你保留，<b>绑定并验证邮箱后自动补发</b>。<Link to="/settings/account#email">去绑定邮箱</Link></div>
        )}
        <ol className="invite-steps">
          <li><b>分享链接</b>：点下方「复制邀请文案」，发给好友。好友打开链接，注册页会自动带上你的邀请码；也可以让好友在注册页手动填写邀请码 <b>{d.code}</b>。</li>
          <li><b>好友注册</b>：填写登录名、密码和昵称，<b>同时填写邮箱并输入邮箱收到的 6 位验证码</b>。注册时没填邮箱的，之后到「我的 › 账号与安全 › 邮箱」补绑也算。</li>
          <li><b>你也要绑定邮箱</b>：邀请人自己的账号必须已绑定并验证邮箱。{d.my_email_verified ? "✓ 你已绑定。" : "你还没绑定，先去绑定。"}</li>
          <li><b>自动发放</b>：两边的邮箱都验证完成，积分会自动入账，并收到站内通知；不用找客服。</li>
        </ol>
        <small className="muted">不计奖励的情况：好友和你在同一网络（同一 Wi-Fi / IP）下注册；本月奖励名额已满；任一方账号被停用。每个邮箱只能绑定一个账号。</small>
        {!d.enabled || closedReg ? <div className="alert warn">邀请注册暂时关闭，邀请码先帮你保留着。</div> : <>
          <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span className="muted">我的邀请码</span><b style={{ fontSize: 22, letterSpacing: 2 }}>{d.code}</b>
            <button className="btn small" onClick={() => copy(d.code, "code")}>{copied === "code" ? "已复制" : "复制邀请码"}</button>
          </div>
          <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input readOnly value={d.link} style={{ flex: 1, minWidth: 220 }} onFocus={(e) => e.currentTarget.select()} aria-label="邀请链接" />
            <button className="btn small primary" onClick={() => copy(`来「武凯凯武主群」一起追剧看小说！用我的邀请码 ${d.code} 注册：${d.link}`, "link")}>{copied === "link" ? "已复制" : "复制邀请文案"}</button>
          </div>
        </>}
        <small className="muted">本月已有 {d.month_registered} 位好友注册（上限 {d.monthly_register_max}），{d.month_rewarded} 位已发奖励（每月最多奖励 {d.monthly_reward_max} 位）。和你在同一网络下注册的账号不计奖励。</small>
      </section>
      <section className="card stack">
        <b>邀请记录</b>
        {d.items.length === 0 ? <p className="muted">还没有好友通过你的邀请码注册。</p> : d.items.map((it, i) => (
          <div key={i} className="row" style={{ justifyContent: "space-between", borderBottom: "1px solid var(--line)", padding: "6px 0" }}>
            <span>{it.name}<small className="muted" style={{ display: "block" }}>{new Date(it.created_at).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })} 注册</small></span>
            <small className={it.status === "rewarded" ? "" : "muted"}>{REF_STATUS[it.status] ?? it.status}</small>
          </div>
        ))}
      </section>
    </div>
  );
}
