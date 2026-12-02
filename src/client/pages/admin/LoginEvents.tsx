import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, errorText } from "../../api";

export interface LoginEventItem {
  id: string;
  user_id: string | null;
  login_name?: string | null;
  login_input: string | null;
  event: string;
  failure_reason: string | null;
  ip: string;
  country: string | null;
  city: string | null;
  asn: number | null;
  as_org: string | null;
  user_agent: string;
  device_summary: string;
  created_at: string;
}
interface Data {
  items: LoginEventItem[];
  total: number;
  page: number;
  page_size: number;
  top_failed_ips_24h: Array<{ ip: string; country: string | null; as_org: string | null; failures: number; targets: number; last_at: string }>;
  ip_accounts: Array<{ user_id: string; login_name: string; status: string; ip: string; first_seen_at: string; last_seen_at: string; hits: number }>;
}

export const EVENT_LABEL: Record<string, string> = { login_success: "登录成功", login_failed: "登录失败", register: "注册", password_reset: "找回密码", ip_change: "使用新 IP" };
export const FAIL_LABEL: Record<string, string> = { bad_password: "密码错误", unknown_account: "账号不存在", account_suspended: "账号已停用", account_deleted: "账号已注销" };
const STATUS: Record<string, string> = { active: "正常", suspended: "已停用", deleted: "已注销" };
export const fmtTime = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "—");
export const place = (r: { country: string | null; city?: string | null; as_org: string | null }) => [r.country, r.city, r.as_org].filter(Boolean).join(" · ") || "—";

export function AdminLoginEvents() {
  const [params, setParams] = useSearchParams();
  const ip = params.get("ip") ?? "";
  const q = params.get("q") ?? "";
  const event = params.get("event") ?? "";
  const page = Number(params.get("page") ?? 1) || 1;
  const [form, setForm] = useState({ ip, q });
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try {
      setErr("");
      setData((await api<Data>("GET", `/admin/login-events?${new URLSearchParams({ ip, q, event, page: String(page) })}`)).data);
    } catch (e) {
      setErr(errorText(e));
    }
  }, [ip, q, event, page]);
  useEffect(() => {
    setForm({ ip, q });
    void load();
  }, [load, ip, q]);

  const go = (next: Partial<Record<"ip" | "q" | "event" | "page", string>>) => {
    const p = new URLSearchParams({ ip, q, event, page: "1", ...next });
    for (const k of [...p.keys()]) if (!p.get(k) || (k === "page" && p.get(k) === "1")) p.delete(k);
    setParams(p);
  };
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  return (
    <div className="stack">
      <h1>登录记录</h1>
      <p className="muted">记录会员登录（成功与失败）、注册、找回密码，以及已登录账号第一次使用新 IP。登录记录保留 180 天；每个账号用过的 IP 汇总长期保留，可在“会员管理”的会员详情查看。</p>
      <form className="row member-filters" onSubmit={(e) => { e.preventDefault(); go({ ip: form.ip.trim(), q: form.q.trim() }); }}>
        <input placeholder="IP 或 IP 开头（如 203.0.113.）" value={form.ip} onChange={(e) => setForm({ ...form, ip: e.target.value })} aria-label="IP" />
        <input placeholder="登录名 / 会员编号" value={form.q} onChange={(e) => setForm({ ...form, q: e.target.value })} aria-label="账号" />
        <select value={event} onChange={(e) => go({ event: e.target.value })} aria-label="类型">
          <option value="">全部类型</option>
          {Object.entries(EVENT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button className="btn primary">查询</button>
        {(ip || q || event) && <button type="button" className="btn ghost" onClick={() => setParams(new URLSearchParams())}>清除</button>}
      </form>
      {err && <div className="alert error" role="status">{err}</div>}
      {!data ? <p className="muted">正在加载…</p> : (
        <>
          {data.top_failed_ips_24h.length > 0 && !ip && (
            <div className="card">
              <h3>最近 24 小时登录失败最多的 IP</h3>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>IP</th><th>来源</th><th>失败次数</th><th>尝试账号数</th><th>最后一次</th></tr></thead>
                  <tbody>
                    {data.top_failed_ips_24h.map((r) => (
                      <tr key={r.ip} className="clickable" onClick={() => go({ ip: r.ip, q: "", event: "" })}>
                        <td className="mono">{r.ip}</td><td>{place(r)}</td><td>{r.failures}</td><td>{r.targets}</td><td>{fmtTime(r.last_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {ip && (
            <div className="card">
              <h3>用过「{ip}」的账号（{data.ip_accounts.length}）</h3>
              {data.ip_accounts.length === 0 ? <p className="muted">没有账号用过这个 IP</p> : (
                <ul className="list">
                  {data.ip_accounts.map((a) => (
                    <li key={`${a.user_id}-${a.ip}`}>
                      <span><Link to={`/admin/members?q=${encodeURIComponent(a.user_id)}`}>{a.login_name}</Link> <span className="tag">{STATUS[a.status] ?? a.status}</span> <small className="muted mono">{a.ip}</small></span>
                      <small className="muted">首次 {fmtTime(a.first_seen_at)} · 最近 {fmtTime(a.last_seen_at)} · {a.hits} 次</small>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <p className="muted">共 {data.total} 条</p>
          <div className="table-wrap card">
            <table>
              <thead><tr><th>时间</th><th>类型</th><th>账号</th><th>IP</th><th>来源</th><th>设备</th></tr></thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={r.id}>
                    <td>{fmtTime(r.created_at)}</td>
                    <td><span className={`tag ${r.event === "login_failed" ? "warn" : ""}`}>{EVENT_LABEL[r.event] ?? r.event}</span>{r.failure_reason && <div className="muted small">{FAIL_LABEL[r.failure_reason] ?? r.failure_reason}</div>}</td>
                    <td>{r.user_id ? <Link to={`/admin/members?q=${encodeURIComponent(r.user_id)}`}>{r.login_name ?? r.user_id}</Link> : <span className="muted">{r.login_input ?? "—"}</span>}</td>
                    <td className="mono"><a href="#" onClick={(e) => { e.preventDefault(); go({ ip: r.ip, q: "", event: "" }); }}>{r.ip}</a></td>
                    <td>{place(r)}</td>
                    <td title={r.user_agent}>{r.device_summary || "—"}</td>
                  </tr>
                ))}
                {data.items.length === 0 && <tr><td colSpan={6} className="muted">没有记录</td></tr>}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <div className="row">
              <button className="btn small" disabled={page <= 1} onClick={() => go({ page: String(page - 1) })}>上一页</button>
              <span className="muted">第 {page} / {pages} 页</span>
              <button className="btn small" disabled={page >= pages} onClick={() => go({ page: String(page + 1) })}>下一页</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
