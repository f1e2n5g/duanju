import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { can, useSession } from "../../session";
import { EmailStats } from "./EmailStats";
import { LiveNow } from "./LiveNow";

interface Dashboard {
  environment: string;
  generated_at: string;
  todos?: Array<{ key: string; label: string; to: string; count: number }>;
  staff: null | { effective_owners: number; active_staff: number; open_invitations: number };
  content: { series_count: number };
  single_operator_mode_suggested: boolean;
  services: Array<{ service: string; label: string; provider: string; configuration_status: string; verification_status: string; missing: string[] }>;
  notes: string[];
}

const CONFIG_LABEL: Record<string, string> = { not_configured: "未接入", configured: "已配置", test_only: "仅测试" };
const VERIFY_LABEL: Record<string, string> = { not_tested: "未验证", connection_failed: "连接失败", available: "可用" };

export function AdminDashboard() {
  const [d, setD] = useState<Dashboard | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const { me } = useSession();
  useEffect(() => { api<Dashboard>("GET", "/admin/dashboard").then((r) => setD(r.data)).catch((e) => setErr(errorText(e))); }, []);
  if (err) return <div className="alert error" role="alert">{err}</div>;
  if (!d) return <p className="muted">正在加载…</p>;
  return (
    <div className="stack">
      <div>
        <h1>工作台</h1>
        <small>统计时间：{new Date(d.generated_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（北京时间）· 环境：{d.environment}</small>
      </div>
      {d.single_operator_mode_suggested && (
        <div className="alert warn">目前只有一位有效站主，没有其他审核人员。需要发布内容时将以“单人运营模式”如实记录；增加独立审核员后可关闭。</div>
      )}
      {d.todos && d.todos.length > 0 && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>待办</h2>
            <small className="muted">{d.todos.reduce((a, t) => a + t.count, 0) === 0 ? "全部处理完了 ✓" : `共 ${d.todos.reduce((a, t) => a + t.count, 0)} 项待处理`}</small>
          </div>
          <div className="todo-grid">
            {[...d.todos].sort((a, b) => Number(b.count > 0) - Number(a.count > 0)).map((t) => (
              <Link key={t.key} to={t.to} className={`todo-tile${t.count > 0 ? " hot" : ""}`}>
                <b>{t.count}</b><span>{t.label}</span>
              </Link>
            ))}
          </div>
        </section>
      )}
      {can(me, "content.read_admin") && <LiveNow />}
      <div className="grid">
        {d.staff && (
          <>
            <div className="card stat"><span className="muted">有效站主</span><b>{d.staff.effective_owners}</b></div>
            <div className="card stat"><span className="muted">在职工作人员</span><b>{d.staff.active_staff}</b></div>
            <div className="card stat"><span className="muted">待接受邀请</span><b>{d.staff.open_invitations}</b></div>
          </>
        )}
        <div className="card stat"><span className="muted">作品</span><b>{d.content.series_count}</b></div>
      </div>
      {can(me, "settings.integrations") && <EmailStats />}
      <details className="card">
        <summary><b>服务接入状态</b> <small className="muted">{d.services.filter((s) => s.configuration_status !== "configured").length ? `${d.services.filter((s) => s.configuration_status !== "configured").length} 项未接入` : "全部已配置"}</small></summary>
        <div className="table-wrap">
          <table>
            <thead><tr><th>服务</th><th>配置</th><th>验证</th><th>缺少</th></tr></thead>
            <tbody>
              {d.services.map((s) => (
                <tr key={s.service}>
                  <td>{s.label}</td>
                  <td><span className={`tag ${s.configuration_status === "configured" ? "accent" : "warn"}`}>{CONFIG_LABEL[s.configuration_status] ?? s.configuration_status}</span></td>
                  <td>{VERIFY_LABEL[s.verification_status] ?? s.verification_status}</td>
                  <td className="muted">{s.missing.length ? s.missing.join("；") : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {d.notes.map((n) => <p key={n} className="muted">{n}</p>)}
    </div>
  );
}
