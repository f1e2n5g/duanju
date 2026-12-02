import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, errorText } from "../../api";
import { ComboChart, Donut, HBars } from "../../components/Charts";

interface Day { day: string; calls: number; users: number; failed: number; stopped: number; prompt_tokens: number; cache_hit_tokens: number; completion_tokens: number; cost_usd_micros: number; points_charged: number; chars: number }
interface Recent { id: string; created_at: string; status: string; length: string; pricing: string; charged: number; output_chars: number; prompt_tokens: number; completion_tokens: number; cost_usd_micros: number; model: string; error: string | null; novel_title: string; chapter_no: number; member: string | null }
interface Part { k: string; calls: number; cost_usd_micros: number; points_charged: number; chars: number }
interface Top { id: string; label: string | null; login_name?: string; calls: number; users?: number; cost_usd_micros: number; points_charged: number; chars?: number }
interface Totals { calls: number; users: number; cost_usd_micros: number; points_charged: number; chars: number; prompt_tokens: number; cache_hit_tokens: number; completion_tokens: number; failed: number; stopped: number; free_calls: number; free_cost: number }
interface Stats {
  configured: boolean; enabled: boolean; model: string; daily_budget_cents: number; today: string; range_days: number;
  days: Day[]; series: Day[]; totals: Totals; today_cost_usd_micros: number;
  hours: Array<{ hour: number; calls: number; cost_usd_micros: number }>;
  breakdown: { length: Part[]; pricing: Part[]; status: Part[]; model: Part[] };
  top_novels: Top[]; top_members: Top[]; recent: Recent[];
}

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(micros >= 1_000_000 ? 2 : 4)}`;
const usdAxis = (micros: number) => (micros >= 10_000 ? `$${(micros / 1_000_000).toFixed(2)}` : `$${Number((micros / 1_000_000).toFixed(4))}`);
const num = (n: number) => (n ?? 0).toLocaleString("zh-CN");
const short = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)}万` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
const STATUS: Record<string, string> = { running: "生成中", done: "完成", stopped: "停止", failed: "失败" };
const LENGTH: Record<string, string> = { short: "短篇", long: "中篇" };
const PRICING: Record<string, string> = { free_first: "首次免费", full: "全价", rewrite_half: "重写半价" };
const MODEL: Record<string, string> = { "deepseek-flash": "DeepSeek Flash", "deepseek-v4-pro": "DeepSeek V4 Pro" };
const PALETTE = ["#8b7cf6", "#ff7aa2", "#4fd1c5", "#f6c453", "#7cb8ff", "#b0b0b8"];
const COL = { ok: "#8b7cf6", stopped: "#f6c453", failed: "#ff6b6b", cost: "#4fd1c5", hit: "#4fd1c5", miss: "#7cb8ff", out: "#ff7aa2", pts: "#f6c453" };
/** DeepSeek 尖峰：北京时间工作日 9–12、14–18 点 */
const PEAK = (h: number) => (h >= 9 && h < 12) || (h >= 14 && h < 18);

/** 后台：AI 续写用量与费用图表（费用按 DeepSeek 官方价估算，以 DeepSeek 账单为准） */
function AiUsage() {
  const [days, setDays] = useState(30);
  const [d, setD] = useState<Stats | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setD(null); api<Stats>("GET", `/admin/ai-continuations/stats?days=${days}`).then((r) => setD(r.data)).catch((e) => setErr(errorText(e))); }, [days]);
  if (err) return <div className="alert error">{err}</div>;
  if (!d) return <p className="muted">正在加载…</p>;
  const t = d.totals;
  const active = d.series.filter((x) => x.calls > 0).length;
  const avgDaily = d.range_days > 0 ? t.cost_usd_micros / d.range_days : 0;
  const budget = d.daily_budget_cents * 10_000;
  const okCalls = Math.max(0, t.calls - t.failed - t.stopped);
  const chartDays = d.series.map((x) => ({ ...x, ok: Math.max(0, x.calls - x.failed - x.stopped), miss: Math.max(0, x.prompt_tokens - x.cache_hit_tokens) }));
  const parts = (list: Part[], labels: Record<string, string>, by: "calls" | "cost_usd_micros") => list.map((x, i) => ({ label: labels[x.k] ?? x.k, value: Number(x[by] ?? 0), color: PALETTE[i % PALETTE.length]! }));
  const statusParts = d.breakdown.status.map((x) => ({ label: STATUS[x.k] ?? x.k, value: x.calls, color: x.k === "done" ? COL.ok : x.k === "stopped" ? COL.stopped : x.k === "failed" ? COL.failed : "#b0b0b8" }));
  return (
    <div className="stack">
      {!d.configured && <div className="alert warn">还没有设置 DeepSeek API Key（Cloudflare Worker 密钥 DEEPSEEK_API_KEY），前台不会显示续写按钮。</div>}
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <p className="muted" style={{ margin: 0, flex: "1 1 320px" }}>
          状态：{d.enabled ? "已开放" : "已关闭"} · 模型 {MODEL[d.model] ?? d.model}（在 <Link to="/admin/settings">站点设置 › 小说 AI 续写</Link> 调整）。
          费用按 DeepSeek 官方价估算，北京时间工作日 9–12、14–18 点为尖峰价，其他时间半价；实际以 DeepSeek 后台账单为准。
        </p>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="统计区间">
          {[7, 14, 30, 60, 90].map((n) => <option key={n} value={n}>近 {n} 天</option>)}
        </select>
      </div>

      <div className="kpi-grid">
        <section className="card stat"><span className="muted">调用次数</span><b>{num(t.calls)}</b><small className="muted">{num(t.users)} 人使用 · {active} 天有调用</small></section>
        <section className="card stat"><span className="muted">估算费用</span><b>{usd(t.cost_usd_micros)}</b><small className="muted">平均每次 {t.calls ? usd(t.cost_usd_micros / t.calls) : "—"}</small></section>
        <section className="card stat"><span className="muted">照目前速度，30 天约</span><b>{usd(avgDaily * 30)}</b><small className="muted">近 {d.range_days} 天日均 {usd(avgDaily)}</small></section>
        <section className="card stat">
          <span className="muted">今天费用{budget > 0 ? " / 每日上限" : ""}</span>
          <b>{usd(d.today_cost_usd_micros)}{budget > 0 && <small className="muted"> / {usd(budget)}</small>}</b>
          {budget > 0 ? <span className="meter" aria-label={`已用 ${pct(d.today_cost_usd_micros, budget)}`}><i style={{ width: `${Math.min(100, (d.today_cost_usd_micros / budget) * 100)}%`, background: d.today_cost_usd_micros >= budget * 0.8 ? COL.failed : COL.cost }} /></span> : <small className="muted">没有设每日上限</small>}
        </section>
        <section className="card stat"><span className="muted">扣积分</span><b>{num(t.points_charged)}</b><small className="muted">首次免费 {num(t.free_calls)} 次，花费 {usd(t.free_cost)}</small></section>
        <section className="card stat"><span className="muted">生成字数</span><b>{short(t.chars)}</b><small className="muted">每千字 {t.chars ? usd((t.cost_usd_micros / t.chars) * 1000) : "—"}</small></section>
        <section className="card stat"><span className="muted">缓存命中率</span><b>{pct(t.cache_hit_tokens, t.prompt_tokens)}</b><small className="muted">命中的输入只收约 2% 的价格</small></section>
        <section className="card stat"><span className="muted">成功率</span><b>{pct(okCalls, t.calls)}</b><small className="muted">停止 {t.stopped} · 失败 {t.failed}</small></section>
      </div>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>每日调用与费用</h2>
        <ComboChart label={`近 ${d.range_days} 天每日调用次数与费用`} data={chartDays} xKey="day" xFmt={(s) => s.slice(5)}
          bars={[{ key: "ok", label: "完成", color: COL.ok }, { key: "stopped", label: "停止", color: COL.stopped }, { key: "failed", label: "失败", color: COL.failed }]}
          line={{ key: "cost_usd_micros", label: "费用", color: COL.cost }} fmtBar={short} fmtLine={usdAxis} />
      </section>

      <div className="chart-pair">
        <section className="card">
          <h2 style={{ marginTop: 0 }}>每日 token 用量</h2>
          <ComboChart label="每日 token 用量" data={chartDays} xKey="day" xFmt={(s) => s.slice(5)} fmtBar={short}
            bars={[{ key: "cache_hit_tokens", label: "输入（缓存命中）", color: COL.hit }, { key: "miss", label: "输入（未命中）", color: COL.miss }, { key: "completion_tokens", label: "输出", color: COL.out }]} />
        </section>
        <section className="card">
          <h2 style={{ marginTop: 0 }}>每日扣积分与使用人数</h2>
          <ComboChart label="每日扣积分与使用人数" data={chartDays} xKey="day" xFmt={(s) => s.slice(5)} fmtBar={short}
            bars={[{ key: "points_charged", label: "扣积分", color: COL.pts }]} line={{ key: "users", label: "使用人数", color: COL.out }} fmtLine={(n) => String(Math.round(n))} />
        </section>
      </div>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>一天中的使用时段（北京时间）</h2>
        <ComboChart label="各小时调用次数与费用" data={d.hours.map((h) => ({ ...h, x: String(h.hour) }))} xKey="x" xFmt={(s) => `${s}时`} shade={(x) => PEAK(Number(x))}
          bars={[{ key: "calls", label: "调用次数", color: COL.ok }]} line={{ key: "cost_usd_micros", label: "费用", color: COL.cost }} fmtBar={short} fmtLine={usdAxis} />
        <small className="muted">浅色底的时段是 DeepSeek 工作日尖峰价（全价），其他时段半价。</small>
      </section>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>占比</h2>
        <div className="donut-grid">
          <Donut title="篇幅（短篇约 1,500 字 / 中篇约 3,000 字）" items={parts(d.breakdown.length, LENGTH, "calls")} fmt={num} />
          <Donut title="篇幅（费用）" items={parts(d.breakdown.length, LENGTH, "cost_usd_micros")} fmt={usd} center={usd(t.cost_usd_micros)} />
          <Donut title="计价方式（次数）" items={parts(d.breakdown.pricing, PRICING, "calls")} fmt={num} />
          <Donut title="结果" items={statusParts} fmt={num} />
          {d.breakdown.model.length > 1 && <Donut title="模型（费用）" items={parts(d.breakdown.model, MODEL, "cost_usd_micros")} fmt={usd} center={usd(t.cost_usd_micros)} />}
        </div>
      </section>

      <div className="chart-pair">
        <section className="card">
          <h2 style={{ marginTop: 0 }}>热门作品（按次数）</h2>
          <HBars items={d.top_novels.map((x) => ({ label: `《${x.label ?? "—"}》`, value: x.calls, extra: `${x.users ?? 0} 人 · ${usd(x.cost_usd_micros)} · ${num(x.points_charged)} 积分` }))} fmt={num} color={COL.ok} />
        </section>
        <section className="card">
          <h2 style={{ marginTop: 0 }}>使用最多的会员</h2>
          <HBars items={d.top_members.map((x) => ({ label: x.label ?? "—", sub: x.login_name ? `@${x.login_name}` : undefined, value: x.calls, extra: `${usd(x.cost_usd_micros)} · ${num(x.points_charged)} 积分 · ${short(x.chars ?? 0)} 字` }))} fmt={num} color={COL.out} />
        </section>
      </div>

      <details className="card">
        <summary><b>每日明细表</b></summary>
        {d.days.length === 0 ? <p className="muted">还没有调用记录。</p> : (
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead><tr><th>日期</th><th>调用</th><th>人数</th><th>失败</th><th>停止</th><th>输入 token</th><th>其中缓存</th><th>输出 token</th><th>字数</th><th>扣积分</th><th>估算费用</th></tr></thead>
              <tbody>{d.days.map((x) => (
                <tr key={x.day}><td>{x.day}</td><td>{num(x.calls)}</td><td>{num(x.users)}</td><td>{num(x.failed)}</td><td>{num(x.stopped)}</td><td>{num(x.prompt_tokens)}</td><td>{num(x.cache_hit_tokens)}</td><td>{num(x.completion_tokens)}</td><td>{num(x.chars)}</td><td>{num(x.points_charged)}</td><td>{usd(x.cost_usd_micros ?? 0)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </details>
      <details className="card">
        <summary><b>最近 50 次调用</b></summary>
        <div style={{ overflowX: "auto" }}>
          <table className="table">
            <thead><tr><th>时间</th><th>会员</th><th>作品</th><th>篇幅</th><th>状态</th><th>字数</th><th>扣分</th><th>token（入/出）</th><th>费用</th></tr></thead>
            <tbody>{d.recent.map((r) => (
              <tr key={r.id}>
                <td>{new Date(r.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</td><td>{r.member ?? "—"}</td><td>《{r.novel_title}》第 {r.chapter_no} 章</td>
                <td>{r.length === "short" ? "短篇" : "中篇"}{r.pricing === "free_first" ? "（首次免费）" : r.pricing === "rewrite_half" ? "（重写半价）" : ""}</td>
                <td>{STATUS[r.status] ?? r.status}{r.error ? `（${r.error}）` : ""}</td><td>{num(r.output_chars)}</td><td>{r.charged}</td><td>{num(r.prompt_tokens)} / {num(r.completion_tokens)}</td><td>{usd(r.cost_usd_micros)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

interface AdminThread { id: string; title: string; chapter_no: number; turn_count: number; total_chars: number; last_preview: string; updated_at: string; deleted_at: string | null; novel_id: string; novel_title: string; user_id: string; login_name: string; display_name: string | null; points: number; cost_usd_micros: number }
interface AdminTurn { id: string; parent_id: string | null; length: string; direction: string; status: string; pricing: string; charged: number; output_text: string; output_chars: number; superseded: number; prompt_tokens: number; completion_tokens: number; cost_usd_micros: number; error: string | null; created_at: string }
type OpenThread = { thread: AdminThread & { muted_until: string | null }; turns: AdminTurn[] };

/** 续写内容管理：搜索会员、作品、方向或正文；查看全文；隐藏 / 恢复 */
function AiContent() {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"all" | "active" | "hidden">("all");
  const [offset, setOffset] = useState(0);
  const [d, setD] = useState<{ total: number; items: AdminThread[] } | null>(null);
  const [open, setOpen] = useState<OpenThread | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setD((await api<{ total: number; items: AdminThread[] }>("GET", `/admin/ai-threads?status=${status}&offset=${offset}&q=${encodeURIComponent(query)}`)).data); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [status, query, offset]);
  useEffect(() => { void load(); }, [load]);
  const view = async (id: string) => {
    try { setOpen((await api<OpenThread>("GET", `/admin/ai-threads/${id}`)).data); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  const hide = async (t: AdminThread, hidden: boolean) => {
    const reason = prompt(hidden ? "隐藏原因（会员那边将看不到这段对话，也不能接着写）" : "恢复原因", hidden ? "内容不当" : "误隐藏");
    if (!reason) return;
    try {
      await api("POST", `/admin/ai-threads/${t.id}/hide`, { hidden, reason });
      setMsg({ kind: "ok", text: hidden ? "已隐藏" : "已恢复" });
      setOpen(null);
      await load();
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  };
  return (
    <div className="stack">
      <p className="muted" style={{ margin: 0 }}>可以查看所有会员的续写对话，每次打开全文都会记入「操作日志」。要禁止某位会员使用 AI 续写，到「会员管理」对其禁言即可（禁言期间不能评论、发弹幕和续写）。</p>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      <form className="row" style={{ gap: 8, flexWrap: "wrap" }} onSubmit={(e) => { e.preventDefault(); setOffset(0); setQuery(q.trim()); }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索会员、作品、续写方向或正文" style={{ flex: 1, minWidth: 200 }} />
        <select value={status} onChange={(e) => { setOffset(0); setStatus(e.target.value as "all" | "active" | "hidden"); }}>
          <option value="all">全部</option><option value="active">正常</option><option value="hidden">已隐藏 / 会员已删除</option>
        </select>
        <button className="btn primary">搜索</button>
      </form>
      <section className="card" style={{ overflowX: "auto" }}>
        {!d ? <p className="muted">正在加载…</p> : d.items.length === 0 ? <p className="muted">没有符合条件的对话。</p> : (
          <table className="table">
            <thead><tr><th>最后更新</th><th>会员</th><th>作品</th><th>对话</th><th>段数 / 字数</th><th>扣积分</th><th>费用</th><th>状态</th><th></th></tr></thead>
            <tbody>{d.items.map((t) => (
              <tr key={t.id}>
                <td>{new Date(t.updated_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</td>
                <td>{t.display_name ?? "—"}<br /><small className="muted">@{t.login_name}</small></td>
                <td>《{t.novel_title}》<br /><small className="muted">接第 {t.chapter_no} 章</small></td>
                <td style={{ maxWidth: 320 }}><div className="ellipsis">{t.title}</div><small className="muted ellipsis" style={{ display: "block" }}>{t.last_preview}</small></td>
                <td>{t.turn_count} / {num(t.total_chars)}</td><td>{t.points}</td><td>{usd(t.cost_usd_micros)}</td>
                <td>{t.deleted_at ? <span className="tag warn">已隐藏/删除</span> : <span className="tag">正常</span>}</td>
                <td><button className="btn small" onClick={() => void view(t.id)}>查看</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {d && d.total > 50 && (
          <div className="row" style={{ gap: 8, justifyContent: "flex-end", marginTop: 8 }}>
            <button className="btn small" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>上一页</button>
            <small className="muted">{offset + 1}–{Math.min(offset + 50, d.total)} / {d.total}</small>
            <button className="btn small" disabled={offset + 50 >= d.total} onClick={() => setOffset(offset + 50)}>下一页</button>
          </div>
        )}
      </section>
      {open && (
        <div className="ai-img-backdrop" role="dialog" aria-label="续写对话全文" onClick={() => setOpen(null)}>
          <div className="ai-img-card" style={{ width: "min(760px, 100%)" }} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "nowrap" }}>
              <div style={{ minWidth: 0 }}>
                <b>{open.thread.title}</b>
                <small className="muted" style={{ display: "block" }}>{open.thread.display_name ?? "—"} @{open.thread.login_name} · 《{open.thread.novel_title}》接第 {open.thread.chapter_no} 章{open.thread.muted_until ? ` · 禁言至 ${new Date(open.thread.muted_until).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}` : ""}</small>
              </div>
              <button className="btn small ghost" onClick={() => setOpen(null)}>✕</button>
            </div>
            <div className="ai-img-scroll stack" style={{ padding: 10 }}>
              {open.turns.map((x, i) => (
                <div key={x.id} className="ai-turn" style={{ opacity: x.superseded ? 0.55 : 1 }}>
                  <div className="ai-bubble me">{x.direction || "按剧情往下写"}<small> · 第 {i + 1} 次 · {x.length === "short" ? "短篇" : "中篇"}{x.parent_id ? " · 重写" : ""}{x.superseded ? " · 已被重写替换" : ""}</small></div>
                  <div className={`ai-bubble bot ${x.status === "failed" ? "failed" : ""}`}>
                    {x.output_text ? x.output_text.split(/\n+/).map((p, k) => <p key={k}>{p}</p>) : <p className="muted">（没有内容）</p>}
                    <small className="muted ai-turn-meta">{STATUS[x.status] ?? x.status}{x.error ? `（${x.error}）` : ""} · {x.output_chars} 字 · 扣 {x.charged} 积分 · token {num(x.prompt_tokens)}/{num(x.completion_tokens)} · {usd(x.cost_usd_micros)}</small>
                  </div>
                </div>
              ))}
            </div>
            <div className="row" style={{ gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <Link className="btn" to="/admin/members">会员管理</Link>
              {open.thread.deleted_at ? <button className="btn" onClick={() => void hide(open.thread, false)}>恢复</button> : <button className="btn danger" onClick={() => void hide(open.thread, true)}>隐藏这段对话</button>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 后台：AI 续写管理（内容 / 用量与费用） */
export function AdminAiContinue() {
  const [tab, setTab] = useState<"content" | "usage">("usage");
  return (
    <div className="stack">
      <h1 style={{ margin: 0 }}>AI 续写管理</h1>
      <div className="community-tabs" role="group" aria-label="AI 续写管理">
        <button aria-pressed={tab === "content"} onClick={() => setTab("content")}>续写内容</button>
        <button aria-pressed={tab === "usage"} onClick={() => setTab("usage")}>用量与费用</button>
      </div>
      {tab === "content" ? <AiContent /> : <AiUsage />}
    </div>
  );
}
