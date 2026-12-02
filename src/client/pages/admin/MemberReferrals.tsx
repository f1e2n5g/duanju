import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import "../../cards.css";

type RefStatus = "pending" | "rewarded" | "capped" | "same_ip" | "inactive";
interface Totals { codes: number; inviters: number; registered: number; today: number; rewarded: number; pending: number; same_ip: number; capped: number; inactive: number; inviter_points: number; invitee_points: number }
interface Day { day: string; registered: number; rewarded: number }
interface Top { inviter_user_id: string; login_name: string; display_name: string | null; registered: number; rewarded: number; same_ip: number; last_at: string; points: number }
interface Item { status: RefStatus; code: string; created_at: string; settled_at: string | null; inviter_login: string; inviter_name: string | null; invitee_login: string; invitee_name: string | null; invitee_status: string; invitee_email_verified: boolean; inviter_points: number; invitee_points: number }
interface Stats { totals: Totals; days: Day[]; top: Top[]; total: number; items: Item[] }

const STATUS: Record<RefStatus, string> = { pending: "等待验证邮箱", rewarded: "已发奖励", capped: "超过每月奖励上限", same_ip: "与邀请人同 IP，不奖励", inactive: "账号已停用" };
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");
const who = (name: string | null, login: string) => <>{name ?? "—"} <small className="muted">@{login}</small></>;

/** 后台：会员个人邀请码（WK…）的邀请统计 */
export function MemberReferrals() {
  const [days, setDays] = useState(30);
  const [status, setStatus] = useState<"all" | RefStatus>("all");
  const [q, setQ] = useState("");
  const [inviter, setInviter] = useState("");
  const [offset, setOffset] = useState(0);
  const [d, setD] = useState<Stats | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setD((await api<Stats>("GET", `/admin/member-referrals/stats?days=${days}&status=${status}&inviter=${encodeURIComponent(inviter)}&offset=${offset}`)).data);
      setErr(null);
    } catch (e) { setErr(errorText(e)); }
  }, [days, status, inviter, offset]);
  useEffect(() => { void load(); }, [load]);

  if (err) return <div className="alert error">{err}</div>;
  if (!d) return <p className="muted">正在加载…</p>;
  const t = d.totals;
  const max = Math.max(1, ...d.days.map((x) => x.registered));
  const sum = d.days.reduce((a, x) => a + x.registered, 0);
  const pickInviter = (login: string) => { setOffset(0); setQ(login); setInviter(login); };

  return (
    <div className="stack">
      <p className="muted" style={{ margin: 0 }}>
        统计会员用自己的个人邀请码（WK 开头）或邀请链接带来的注册。和上面后台生成的邀请码是两套，互不影响。
        被邀请人验证邮箱后才发奖励，奖励数值在 <Link to="/admin/settings">站点设置</Link> 调整。
      </p>
      <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
        <div className="card stat"><span className="muted">邀请注册</span><b>{t.registered}</b><small className="muted">今天 {t.today}</small></div>
        <div className="card stat"><span className="muted">有邀请成绩的会员</span><b>{t.inviters}</b><small className="muted">已生成邀请码 {t.codes} 人</small></div>
        <div className="card stat"><span className="muted">已发奖励</span><b>{t.rewarded}</b><small className="muted">等待验证邮箱 {t.pending}</small></div>
        <div className="card stat"><span className="muted">没发奖励</span><b>{t.same_ip + t.capped + t.inactive}</b><small className="muted">同 IP {t.same_ip} · 超上限 {t.capped} · 停用 {t.inactive}</small></div>
        <div className="card stat"><span className="muted">已发积分</span><b>{t.inviter_points + t.invitee_points}</b><small className="muted">邀请人 {t.inviter_points} · 新人 {t.invitee_points}</small></div>
      </div>

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <h2 style={{ margin: 0 }}>每日邀请注册（近 {days} 天共 {sum} 人）</h2>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="统计天数">
            {[7, 14, 30, 90].map((n) => <option key={n} value={n}>近 {n} 天</option>)}
          </select>
        </div>
        <div className="bar-chart" role="img" aria-label={`近 ${days} 天每日邀请注册数`}>
          {d.days.map((x) => (
            <div key={x.day} className="bar-col" title={`${x.day}：邀请注册 ${x.registered}，已发奖励 ${x.rewarded}`}>
              <span className="bar-n">{x.registered || ""}</span>
              <i style={{ height: `${(x.registered / max) * 100}%` }} />
              <small>{x.day.slice(5)}</small>
            </div>
          ))}
        </div>
      </section>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>邀请排行（前 20）</h2>
        {d.top.length === 0 ? <p className="muted">还没有会员通过邀请带来注册。</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>#</th><th>邀请人</th><th>邀请注册</th><th>已发奖励</th><th>同 IP</th><th>获得积分</th><th>最近一次</th><th /></tr></thead>
              <tbody>{d.top.map((r, i) => (
                <tr key={r.inviter_user_id}>
                  <td>{i + 1}</td><td>{who(r.display_name, r.login_name)}</td><td>{r.registered}</td><td>{r.rewarded}</td>
                  <td>{r.same_ip > 0 ? <span className="tag warn">{r.same_ip}</span> : 0}</td><td>{r.points}</td><td>{fmt(r.last_at)}</td>
                  <td><button className="btn small ghost" onClick={() => pickInviter(r.login_name)}>看明细</button></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 style={{ margin: 0 }}>邀请明细</h2>
        <form className="row" style={{ gap: 8, flexWrap: "wrap" }} onSubmit={(e) => { e.preventDefault(); setOffset(0); setInviter(q.trim()); }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="邀请人账号（例如 wk99）" style={{ flex: 1, minWidth: 180 }} />
          <select value={status} onChange={(e) => { setOffset(0); setStatus(e.target.value as "all" | RefStatus); }} aria-label="状态">
            <option value="all">全部状态</option>
            {(Object.keys(STATUS) as RefStatus[]).map((k) => <option key={k} value={k}>{STATUS[k]}</option>)}
          </select>
          <button className="btn primary">筛选</button>
          {inviter && <button type="button" className="btn ghost" onClick={() => { setQ(""); setInviter(""); setOffset(0); }}>清除</button>}
        </form>
        {d.items.length === 0 ? <p className="muted">没有符合条件的记录。</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>注册时间</th><th>邀请人</th><th>被邀请人</th><th>邮箱</th><th>状态</th><th>积分（邀请人 / 新人）</th><th>结算时间</th></tr></thead>
              <tbody>{d.items.map((r) => (
                <tr key={`${r.invitee_login}-${r.created_at}`}>
                  <td>{fmt(r.created_at)}</td>
                  <td>{who(r.inviter_name, r.inviter_login)}</td>
                  <td>{who(r.invitee_name, r.invitee_login)}{r.invitee_status !== "active" ? <small className="muted">（{r.invitee_status === "deleted" ? "已注销" : "已停用"}）</small> : null}</td>
                  <td>{r.invitee_email_verified ? "已验证" : "未验证"}</td>
                  <td>{r.status === "rewarded" ? <span className="tag">{STATUS[r.status]}</span> : r.status === "pending" ? STATUS[r.status] : <span className="tag warn">{STATUS[r.status]}</span>}</td>
                  <td>{r.inviter_points} / {r.invitee_points}</td>
                  <td>{fmt(r.settled_at)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {d.total > 50 && (
          <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
            <button className="btn small" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>上一页</button>
            <small className="muted">{offset + 1}–{Math.min(offset + 50, d.total)} / {d.total}</small>
            <button className="btn small" disabled={offset + 50 >= d.total} onClick={() => setOffset(offset + 50)}>下一页</button>
          </div>
        )}
      </section>
    </div>
  );
}
