import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";

interface Block { ip: string; source: "auto" | "manual"; reason: string; failures: number; admin_failures: number; created_at: string; expires_at: string | null; released_at: string | null; release_reason: string | null }
interface Data {
  rules: { window_minutes: number; fail_limit: number; admin_fail_limit: number; auto_days: number };
  active: Block[];
  history: Block[];
  allowlist: { ip: string; note: string; created_at: string }[];
  recent_failures: { ip: string; failures: number; last_at: string }[];
  pending_suspects: number;
  sync: { at: string; ok: boolean; error?: string; added: number; removed: number; active: number } | null;
}

const t = (v: string | null) => v ? new Date(v).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "永久";
const ipLink = (ip: string) => <Link to={`/admin/login-events?ip=${encodeURIComponent(ip)}`}>{ip}</Link>;

export function AdminIpBlocks() {
  const [data, setData] = useState<Data>();
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ ip: "", days: "30", reason: "" });
  const [allow, setAllow] = useState({ ip: "", note: "" });

  const load = useCallback(async () => {
    try { setData((await api<Data>("GET", "/admin/ip-blocks")).data); setErr(""); } catch (e) { setErr(errorText(e)); }
  }, []);
  useEffect(() => { void load(); const id = setInterval(load, 60_000); return () => clearInterval(id); }, [load]);

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true); setMsg("");
    try { await fn(); setMsg(done); await load(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  }
  const release = (ip: string, toAllow: boolean) => {
    if (!confirm(toAllow ? `解封 ${ip} 并加入白名单？之后不会再被自动封锁。` : `解封 ${ip}？若继续猜密码，24 小时后可能再被自动封锁。`)) return;
    void act(() => api("POST", `/admin/ip-blocks/${encodeURIComponent(ip)}/release`, { allow: toAllow, note: toAllow ? "后台解封并加入白名单" : "后台解封" }), `已解封 ${ip}`);
  };

  return <div className="stack">
    <h1>IP 封锁</h1>
    {data && <p className="muted">主站每 5 分钟检查登录记录：{data.rules.window_minutes} 分钟内同一 IP 登录失败 ≥ {data.rules.fail_limit} 次，或猜站主 / 管理员账号失败 ≥ {data.rules.admin_fail_limit} 次，且该 IP 从未登录成功、不在白名单，就自动封锁 {data.rules.auto_days} 天，到期自动解封，并发 Email 通知站主。封锁同时作用于主站（Cloudflare）和广州站。</p>}
    {err && <div className="alert error" role="status">{err}</div>}
    {msg && <div className="alert ok" role="status">{msg}</div>}
    {!data && !err && <p className="muted">正在加载…</p>}
    {data && <>
      <section className="card">
        <h2>同步状态</h2>
        {data.sync
          ? <p className={data.sync.ok ? "" : "error"}>{data.sync.ok ? "Cloudflare 清单同步正常" : `Cloudflare 同步失败：${data.sync.error ?? "未知错误"}`} · 最后同步 {t(data.sync.at)} · 有效封锁 {data.sync.active} 个</p>
          : <p className="muted">尚未同步，等待下一次定时检查。</p>}
        {data.pending_suspects > 0 && <p className="muted">有 {data.pending_suspects} 个 IP 已达门槛，将在下一次检查时封锁。</p>}
      </section>

      <section className="card">
        <h2>封锁中（{data.active.length}）</h2>
        {data.active.length === 0 ? <p className="muted">目前没有封锁的 IP</p> : <div className="table-wrap"><table>
          <thead><tr><th>IP</th><th>方式</th><th>原因</th><th>封锁时间</th><th>到期</th><th></th></tr></thead>
          <tbody>{data.active.map((b) => <tr key={b.ip}>
            <td>{ipLink(b.ip)}</td><td>{b.source === "auto" ? "自动" : "手动"}</td><td>{b.reason}</td><td>{t(b.created_at)}</td><td>{t(b.expires_at)}</td>
            <td className="row"><button className="btn small" disabled={busy} onClick={() => release(b.ip, false)}>解封</button><button className="btn small ghost" disabled={busy} onClick={() => release(b.ip, true)}>解封并加白名单</button></td>
          </tr>)}</tbody>
        </table></div>}
        <form className="row member-filters" onSubmit={(e) => {
          e.preventDefault();
          void act(() => api("POST", "/admin/ip-blocks", { ip: form.ip.trim(), days: form.days === "0" ? null : Number(form.days), reason: form.reason.trim() || "后台手动封锁" }), `已封锁 ${form.ip.trim()}`).then(() => setForm({ ip: "", days: "30", reason: "" }));
        }}>
          <input placeholder="要封锁的 IP" value={form.ip} onChange={(e) => setForm({ ...form, ip: e.target.value })} aria-label="IP" required />
          <select value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })} aria-label="期限">
            <option value="1">1 天</option><option value="7">7 天</option><option value="30">30 天</option><option value="365">1 年</option><option value="0">永久</option>
          </select>
          <input placeholder="原因（选填）" value={form.reason} maxLength={200} onChange={(e) => setForm({ ...form, reason: e.target.value })} aria-label="原因" />
          <button className="btn primary" disabled={busy || !form.ip.trim()}>手动封锁</button>
        </form>
      </section>

      <section className="card">
        <h2>白名单（永不封锁）</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>IP</th><th>备注</th><th>加入时间</th><th></th></tr></thead>
          <tbody>{data.allowlist.map((a) => <tr key={a.ip}><td>{ipLink(a.ip)}</td><td>{a.note}</td><td>{t(a.created_at)}</td>
            <td><button className="btn small ghost" disabled={busy} onClick={() => { if (confirm(`把 ${a.ip} 移出白名单？`)) void act(() => api("DELETE", `/admin/ip-allowlist/${encodeURIComponent(a.ip)}`), `已移出 ${a.ip}`); }}>移出</button></td></tr>)}</tbody>
        </table></div>
        <form className="row member-filters" onSubmit={(e) => {
          e.preventDefault();
          void act(() => api("POST", "/admin/ip-allowlist", { ip: allow.ip.trim(), note: allow.note.trim() }), `已加入白名单 ${allow.ip.trim()}`).then(() => setAllow({ ip: "", note: "" }));
        }}>
          <input placeholder="IP" value={allow.ip} onChange={(e) => setAllow({ ...allow, ip: e.target.value })} aria-label="白名单 IP" required />
          <input placeholder="备注，例如：站主家里" value={allow.note} maxLength={120} onChange={(e) => setAllow({ ...allow, note: e.target.value })} aria-label="备注" />
          <button className="btn" disabled={busy || !allow.ip.trim()}>加入白名单</button>
        </form>
      </section>

      <section className="card">
        <h2>最近 24 小时登录失败较多的 IP（未封锁）</h2>
        {data.recent_failures.length === 0 ? <p className="muted">暂无</p> : <div className="table-wrap"><table>
          <thead><tr><th>IP</th><th>失败次数</th><th>最后一次</th></tr></thead>
          <tbody>{data.recent_failures.map((r) => <tr key={r.ip}><td>{ipLink(r.ip)}</td><td>{r.failures}</td><td>{t(r.last_at)}</td></tr>)}</tbody>
        </table></div>}
      </section>

      <section className="card">
        <h2>已解封 / 已到期（最近 50 笔）</h2>
        {data.history.length === 0 ? <p className="muted">暂无</p> : <div className="table-wrap"><table>
          <thead><tr><th>IP</th><th>方式</th><th>原因</th><th>封锁时间</th><th>解除</th></tr></thead>
          <tbody>{data.history.map((b) => <tr key={b.ip}><td>{ipLink(b.ip)}</td><td>{b.source === "auto" ? "自动" : "手动"}</td><td>{b.reason}</td><td>{t(b.created_at)}</td>
            <td>{b.released_at ? `${t(b.released_at)} ${b.release_reason ?? ""}` : `${t(b.expires_at)} 到期`}</td></tr>)}</tbody>
        </table></div>}
      </section>
    </>}
  </div>;
}
