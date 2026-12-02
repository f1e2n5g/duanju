import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { useSession } from "../../session";
import { MemberReferrals } from "./MemberReferrals";

interface Invite { id: string; kind: "code" | "link"; code: string; url: string | null; note: string; max_uses: number; used_count: number; remaining: number; status: "active" | "revoked" | "expired" | "used_up"; expires_at: string | null; created_at: string; created_by_login: string }
interface Use { user_id: string; login_name: string; display_name: string | null; status: string; used_at: string }
const STATUS: Record<Invite["status"], string> = { active: "可用", revoked: "已作废", expired: "已过期", used_up: "已用完" };
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");

export function AdminInvites() {
  const { site } = useSession();
  const [kind, setKind] = useState<"code" | "link">("code");
  const [memberTab, setMemberTab] = useState(() => new URLSearchParams(window.location.search).get("tab") === "member");
  const [rows, setRows] = useState<Invite[] | null>(null);
  const [form, setForm] = useState({ max_uses: 10, expires_in_days: 30, count: 1, note: "" });
  const [created, setCreated] = useState<Array<{ code: string; url: string | null }> | null>(null);
  const [uses, setUses] = useState<{ id: string; rows: Use[] } | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    try { setRows((await api<Invite[]>("GET", "/admin/registration-invites")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const mode = site?.registration_mode;
  const modeOk = (kind === "code" && mode === "invite_code") || (kind === "link" && mode === "invite_link");
  const list = (rows ?? []).filter((r) => r.kind === kind);
  const copy = (t: string) => { void navigator.clipboard.writeText(t); setMsg({ kind: "ok", text: "已复制" }); };

  return (
    <div className="stack">
      <h1>邀请注册</h1>
      <p className="muted">生成邀请码或邀请链接，每个都有使用次数上限，用完、到期或作废后不能再注册。只有当“站点设置 → 注册方式”选择对应模式时才能用来注册。</p>
      <div className="row">
        <button className={`btn small ${!memberTab && kind === "code" ? "primary" : ""}`} onClick={() => { setMemberTab(false); setKind("code"); setCreated(null); }}>邀请码</button>
        <button className={`btn small ${!memberTab && kind === "link" ? "primary" : ""}`} onClick={() => { setMemberTab(false); setKind("link"); setCreated(null); }}>邀请链接</button>
        <button className={`btn small ${memberTab ? "primary" : ""}`} onClick={() => setMemberTab(true)}>会员邀请统计</button>
      </div>
      {memberTab ? <MemberReferrals /> : <>
      {!modeOk && <div className="alert warn">当前注册方式不是“{kind === "code" ? "邀请码注册" : "邀请链接注册"}”，这里生成的{kind === "code" ? "邀请码" : "链接"}暂时不能用来注册。到 <Link to="/admin/settings">站点设置</Link> 修改注册方式。</div>}
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}

      <section className="card stack">
        <h2 style={{ margin: 0 }}>生成{kind === "code" ? "邀请码" : "邀请链接"}</h2>
        <div className="row" style={{ alignItems: "flex-end" }}>
          <label className="field" style={{ width: 140 }}>每个可用次数<input type="number" min={1} max={100000} value={form.max_uses} onChange={(e) => setForm({ ...form, max_uses: Number(e.target.value) })} /></label>
          <label className="field" style={{ width: 140 }}>有效天数（0 = 不过期）<input type="number" min={0} max={365} value={form.expires_in_days} onChange={(e) => setForm({ ...form, expires_in_days: Number(e.target.value) })} /></label>
          <label className="field" style={{ width: 120 }}>一次生成几个<input type="number" min={1} max={50} value={form.count} onChange={(e) => setForm({ ...form, count: Number(e.target.value) })} /></label>
          <label className="field" style={{ flex: "1 1 200px" }}>备注（仅后台可见）<input maxLength={100} value={form.note} placeholder="例如：微信粉丝群 11 月" onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
          <button className="btn primary" onClick={async () => {
            try {
              const r = await api<{ items: Array<{ code: string; url: string | null }> }>("POST", "/admin/registration-invites", { kind, ...form });
              setCreated(r.data.items);
              setMsg({ kind: "ok", text: `已生成 ${r.data.items.length} 个` });
              await load();
            } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
          }}>生成</button>
        </div>
        {created && created.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            <pre className="mono card" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: 0 }}>{created.map((x) => x.url ?? x.code).join("\n")}</pre>
            <button className="btn small" onClick={() => copy(created.map((x) => x.url ?? x.code).join("\n"))}>全部复制</button>
          </div>
        )}
      </section>

      <section className="card">
        <h2>已生成的{kind === "code" ? "邀请码" : "邀请链接"}</h2>
        {!rows ? <p className="muted">正在加载…</p> : list.length === 0 ? <p className="muted">还没有</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>{kind === "code" ? "邀请码" : "链接"}</th><th>已用 / 上限</th><th>状态</th><th>到期（北京）</th><th>备注</th><th>建立</th><th /></tr></thead>
              <tbody>{list.map((r) => (
                <tr key={r.id}>
                  <td className="mono" style={{ maxWidth: 260, wordBreak: "break-all" }}>{kind === "code" ? r.code : r.url}</td>
                  <td>{r.used_count} / {r.max_uses}</td>
                  <td>{STATUS[r.status]}</td>
                  <td>{r.expires_at ? fmt(r.expires_at) : "不过期"}</td>
                  <td>{r.note || "—"}</td>
                  <td><small>{fmt(r.created_at)}<br />@{r.created_by_login}</small></td>
                  <td>
                    <div className="row" style={{ flexWrap: "nowrap" }}>
                      <button className="btn small ghost" onClick={() => copy(r.url ?? r.code)}>复制</button>
                      {r.used_count > 0 && <button className="btn small ghost" onClick={async () => { try { setUses({ id: r.id, rows: (await api<Use[]>("GET", `/admin/registration-invites/${r.id}/uses`)).data }); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } }}>谁用了</button>}
                      {r.status === "active" && <button className="btn small danger" onClick={async () => {
                        if (!confirm("作废后不能再用来注册，已注册的账号不受影响。确定作废？")) return;
                        try { await api("POST", `/admin/registration-invites/${r.id}/revoke`); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                      }}>作废</button>}
                    </div>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      {uses && (
        <section className="card">
          <div className="row" style={{ justifyContent: "space-between" }}><h2 style={{ margin: 0 }}>使用记录</h2><button className="btn small ghost" onClick={() => setUses(null)}>关闭</button></div>
          <ul className="list">{uses.rows.map((u) => <li key={u.user_id}>{u.display_name ?? "—"} <small>@{u.login_name}{u.status !== "active" ? `（${u.status === "deleted" ? "已注销" : "已停用"}）` : ""} · {fmt(u.used_at)}</small></li>)}</ul>
        </section>
      )}
      </>}
    </div>
  );
}
