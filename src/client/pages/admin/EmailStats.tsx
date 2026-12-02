import { useCallback, useEffect, useState } from "react";
import { api, errorText } from "../../api";

type Cell = { cloudflare: number; resend: number; failed: number };
interface EmailStatsData {
  generated_at: string;
  date: string;
  channels: { cloudflare: boolean; resend: boolean };
  today: { attempts: number; sent: number; cloudflare: number; resend: number; failed: number };
  failed_reasons: Record<string, number>;
  purposes: Array<{ purpose: string; attempts: number; sent: number }>;
  resend_utc_day: { since: string; sent: number };
  last_sent: { cloudflare: string | null; resend: string | null };
  hourly: Array<{ hour: number } & Cell>;
  daily: Array<{ date: string } & Cell>;
}

/** Resend 免费版每日上限（升级 Pro 后无每日上限） */
const RESEND_FREE_DAILY = 100;
const REASON: Record<string, string> = {
  EMAIL_QUOTA_EXCEEDED: "额度用完",
  PROVIDER_UNAVAILABLE: "邮件服务异常",
  VALIDATION_FAILED: "收件地址被拒",
  SERVICE_NOT_CONFIGURED: "邮件服务未配置",
  UNKNOWN: "未知错误",
  UNRECORDED: "原因未记录（统计上线前）",
};
const PURPOSE: Record<string, string> = { register: "注册", reset: "找回密码", bind: "绑定邮箱" };
const COLORS = { cloudflare: "#f38020", resend: "#176c58", failed: "#c0392b" };
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");

function Bar({ c, max }: { c: Cell; max: number }) {
  const h = (n: number) => `${max ? (n / max) * 100 : 0}%`;
  return (
    <div style={{ display: "flex", flexDirection: "column-reverse", height: 80, width: "100%", background: "rgba(127,127,127,.08)", borderRadius: 3 }}>
      <div style={{ height: h(c.cloudflare), background: COLORS.cloudflare }} />
      <div style={{ height: h(c.resend), background: COLORS.resend }} />
      <div style={{ height: h(c.failed), background: COLORS.failed }} />
    </div>
  );
}

export function EmailStats() {
  const [d, setD] = useState<EmailStatsData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    setErr(null);
    api<EmailStatsData>("GET", "/admin/email-stats").then((r) => setD(r.data)).catch((e) => setErr(errorText(e)));
  }, []);
  useEffect(load, [load]);

  if (err) return <section className="card"><h2>今日寄信统计</h2><div className="alert error" role="alert">{err}</div></section>;
  if (!d) return <section className="card"><h2>今日寄信统计</h2><p className="muted">正在加载…</p></section>;
  const t = d.today;
  const nowHour = Number(new Date(d.generated_at).toLocaleString("en-US", { timeZone: "Asia/Shanghai", hour: "numeric", hour12: false })) % 24;
  const hours = d.hourly.slice(0, nowHour + 1);
  const maxHour = Math.max(1, ...hours.map((x) => x.cloudflare + x.resend + x.failed));
  const resendPct = Math.min(100, Math.round((d.resend_utc_day.sent / RESEND_FREE_DAILY) * 100));
  const reasons = Object.entries(d.failed_reasons).sort((a, b) => b[1] - a[1]);

  return (
    <section className="card stack">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>今日寄信统计</h2>
        <small className="muted">
          {d.date}（北京时间）· 更新于 {fmt(d.generated_at)} · <button type="button" className="btn small" onClick={load}>刷新</button>
        </small>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        验证码邮件（注册、找回密码、绑定邮箱）。先用 Cloudflare 寄，额度用完或出错时自动改用 Resend 备援。
        {!d.channels.resend && " 目前未配置 Resend 备援。"}
      </p>

      <div className="grid">
        <div className="card stat"><span className="muted">尝试寄送</span><b>{t.attempts}</b></div>
        <div className="card stat"><span className="muted">成功寄出</span><b>{t.sent}</b></div>
        <div className="card stat"><span className="muted"><i style={{ color: COLORS.cloudflare }}>■</i> Cloudflare</span><b>{t.cloudflare}</b></div>
        <div className="card stat"><span className="muted"><i style={{ color: COLORS.resend }}>■</i> Resend 备援</span><b>{t.resend}</b></div>
        <div className="card stat"><span className="muted"><i style={{ color: COLORS.failed }}>■</i> 寄送失败</span><b>{t.failed}</b></div>
      </div>

      {d.channels.resend && (
        <div>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>Resend 今日已用（免费版每日 {RESEND_FREE_DAILY} 封，北京时间 08:00 重置）</span>
            <b>{d.resend_utc_day.sent} / {RESEND_FREE_DAILY}</b>
          </div>
          <div style={{ height: 8, background: "rgba(127,127,127,.15)", borderRadius: 4, overflow: "hidden", marginTop: 4 }}>
            <div style={{ width: `${resendPct}%`, height: "100%", background: resendPct >= 80 ? COLORS.failed : COLORS.resend }} />
          </div>
          {resendPct >= 80 && <div className="alert warn" style={{ marginTop: 8 }}>Resend 备援额度快用完了。用完后，在 Cloudflare 恢复前验证码会寄不出去。</div>}
        </div>
      )}

      <div className="grid">
        <div>
          <h3>失败原因</h3>
          {reasons.length ? (
            <ul>{reasons.map(([k, n]) => <li key={k}>{REASON[k] ?? k}：{n}</li>)}</ul>
          ) : <p className="muted">今天没有失败</p>}
        </div>
        <div>
          <h3>按用途</h3>
          {d.purposes.length ? (
            <ul>{d.purposes.map((p) => <li key={p.purpose}>{PURPOSE[p.purpose] ?? p.purpose}：寄出 {p.sent} / 尝试 {p.attempts}</li>)}</ul>
          ) : <p className="muted">今天还没有寄信</p>}
        </div>
        <div>
          <h3>最后一次成功</h3>
          <ul>
            <li>Cloudflare：{fmt(d.last_sent.cloudflare)}</li>
            <li>Resend：{fmt(d.last_sent.resend)}</li>
          </ul>
        </div>
      </div>

      <div>
        <h3>今日每小时</h3>
        <div style={{ display: "grid", gridTemplateColumns: `repeat(${hours.length}, minmax(0, 1fr))`, gap: 3, alignItems: "end" }}>
          {hours.map((x) => (
            <div key={x.hour} title={`${x.hour}:00 · Cloudflare ${x.cloudflare} · Resend ${x.resend} · 失败 ${x.failed}`} style={{ textAlign: "center" }}>
              <Bar c={x} max={maxHour} />
              <small className="muted">{x.hour}</small>
            </div>
          ))}
        </div>
      </div>

      <div>
        <h3>近 7 天</h3>
        <div className="table-wrap">
          <table>
            <thead><tr><th>日期</th><th>Cloudflare</th><th>Resend</th><th>失败</th><th>成功率</th></tr></thead>
            <tbody>
              {d.daily.slice().reverse().map((x) => {
                const all = x.cloudflare + x.resend + x.failed;
                return (
                  <tr key={x.date}>
                    <td>{x.date}</td><td>{x.cloudflare}</td><td>{x.resend}</td><td>{x.failed}</td>
                    <td>{all ? `${Math.round(((x.cloudflare + x.resend) / all) * 100)}%` : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
