import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, errorText, fieldErrors } from "../../api";
import { SiteMediaPicker, type SiteMedia } from "../../components/SiteMedia";
import { UiIcon } from "../../components/UiIcon";
import "../polls.css";

/** 后台「投票管理」（站主 2026-11-28）：建立 / 设定投票、管理选项与提名、挂载位置、数据与防刷票、结算 */
type Phase = "draft" | "hidden" | "upcoming" | "open" | "ended" | "settled";
const PHASE: Record<Phase, string> = { draft: "草稿", hidden: "已隐藏", upcoming: "未开始", open: "进行中", ended: "已结束（待结算）", settled: "已结算" };
interface Row { id: string; kind: string; title: string; status: string; phase: Phase; start_at: string; end_at: string; vote_mode: string; options: number; pending: number; voters: number; votes: number; places: string[]; post_id: string | null; post_title: string | null }
interface Meta { places: { key: string; label: string }[]; badges: { id: string; name: string }[] }
interface AdminOption {
  id: string; label: string; description: string; status: "active" | "pending" | "rejected"; sort_order: number; media: SiteMedia[];
  content: { id: string; title: string; link: string; poster: string; available: boolean } | null; nominator: string | null; review_note?: string;
  votes?: number | null; voters?: number | null; percent?: number; rank?: number; paid_votes: number;
}
interface Config {
  title: string; description: string; cover_media_id: string | null; start_at: string; end_at: string;
  vote_mode: "ballot" | "tickets"; max_choices: number; ballot_daily: boolean; free_votes_per_day: number; allow_repeat: boolean; allow_revoke: boolean;
  results_visibility: "always" | "after_vote" | "after_end"; show_counts: boolean; require_email: boolean; min_account_days: number; min_level: number; exclude_staff: boolean;
  paid_vote_cost: number; paid_votes_per_day: number; vote_reward_points: number; reward_target: "none" | "author" | "nominator"; reward_tiers: { upto: number; points: number }[];
  reward_badge_id: string | null; reward_badge_ranks: number; nominations: boolean; nomination_end_at: string | null; nominations_per_user: number; nomination_media: boolean;
  layout: "grid" | "list"; shuffle: boolean; places: string[];
}
interface Detail extends Config { id: string; kind: string; post_id: string | null; status: string; phase: Phase; settled_at: string | null; version: number; cover: SiteMedia | null; options: AdminOption[]; totals: { votes: number; voters: number } }

/** 北京时间 datetime-local ↔ ISO */
const toInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(Date.parse(iso) + 8 * 3600_000);
  return d.toISOString().slice(0, 16);
};
const fromInput = (v: string) => (v ? new Date(`${v}:00+08:00`).toISOString() : null);
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—");

const defaults = (): Config => {
  const now = Date.now();
  return {
    title: "", description: "", cover_media_id: null, start_at: new Date(now + 3600_000).toISOString(), end_at: new Date(now + 7 * 86400_000).toISOString(),
    vote_mode: "ballot", max_choices: 1, ballot_daily: false, free_votes_per_day: 3, allow_repeat: true, allow_revoke: false,
    results_visibility: "after_vote", show_counts: true, require_email: true, min_account_days: 3, min_level: 1, exclude_staff: false,
    paid_vote_cost: 0, paid_votes_per_day: 0, vote_reward_points: 0, reward_target: "none", reward_tiers: [], reward_badge_id: null, reward_badge_ranks: 0,
    nominations: false, nomination_end_at: null, nominations_per_user: 1, nomination_media: true, layout: "grid", shuffle: false, places: ["center"],
  };
};

export function AdminPolls() {
  const [sp, setSp] = useSearchParams();
  const id = sp.get("id");
  const kind = sp.get("kind") === "post" ? "post" : "official";
  const [rows, setRows] = useState<Row[] | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [err, setErr] = useState("");
  const load = () => api<Row[]>("GET", `/admin/polls?kind=${kind}`).then((r) => setRows(r.data)).catch((e) => setErr(errorText(e)));
  useEffect(() => { void load(); }, [kind]);
  useEffect(() => { void api<Meta>("GET", "/admin/polls/meta").then((r) => setMeta(r.data)).catch(() => setMeta({ places: [{ key: "center", label: "投票中心" }], badges: [] })); }, []);
  if (id) return <PollEditor key={id} id={id === "new" ? null : id} meta={meta} onBack={() => { setSp(kind === "post" ? { kind } : {}); void load(); }} onCreated={(nid) => setSp({ id: nid })} />;
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h1 style={{ margin: 0 }}>投票管理</h1>
        <div className="row" style={{ gap: 6 }}>
          <a className="btn small ghost" href="/admin/polls/photo-review">第 4 彈票卡参与名单</a>
          <Link className="btn small ghost" to="/admin/settings">投票总开关 ›</Link>
          {kind === "official" && <button className="btn primary btn-ico" onClick={() => setSp({ id: "new" })}><UiIcon name="plus" size={16} />新建投票</button>}
        </div>
      </div>
      <div className="row" style={{ gap: 6 }}>
        <button className={`btn small ${kind === "official" ? "primary" : "ghost"}`} onClick={() => setSp({})}>官方投票</button>
        <button className={`btn small ${kind === "post" ? "primary" : "ghost"}`} onClick={() => setSp({ kind: "post" })}>贴吧帖子投票</button>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        {kind === "official"
          ? "官方投票可以挂到投票中心、首页、票根卡包页、贴吧、每周必看、二创页或某部作品页；选项可放图片、短视频或连结站内作品，也可开放会员提名。结束时间一到自动结算、发奖励并通知参与者。"
          : "会员发帖时附的简易投票（只有免费票、不发奖励）。帖子隐藏后投票也会一起隐藏；这里可以单独隐藏投票或查看投票人。"}
      </p>
      {err && <div className="alert error">{err}</div>}
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <div className="empty"><p>还没有投票</p></div> : (
        <div className="table-wrap"><table className="table poll-list-table">
          <thead><tr><th>投票</th><th>状态</th><th>时间（北京）</th><th>选项</th><th>参与</th>{kind === "official" && <th>位置</th>}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} style={{ cursor: "pointer" }} onClick={() => setSp({ id: r.id, ...(kind === "post" ? { kind } : {}) })}>
                <td><b>{r.title}</b>{r.post_title && <small className="muted"><br />帖子《{r.post_title}》</small>}{r.pending > 0 && <span className="tag warn" style={{ marginLeft: 6 }}>待审提名 {r.pending}</span>}</td>
                <td><span className={`tag ${r.phase === "open" ? "accent" : r.phase === "ended" ? "warn" : ""}`}>{PHASE[r.phase]}</span></td>
                <td><small>{fmt(r.start_at)} – {fmt(r.end_at)}</small></td>
                <td>{r.options}</td>
                <td>{r.voters} 人 / {r.votes} 票</td>
                {kind === "official" && <td><small>{r.places.map((p) => meta?.places.find((x) => x.key === p)?.label ?? p).join("、") || "—"}</small></td>}
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

function Num({ label, value, onChange, min = 0, max = 100000, hint, disabled }: { label: string; value: number; onChange: (n: number) => void; min?: number; max?: number; hint?: string; disabled?: boolean }) {
  return (
    <div className="field">
      <label>{label}</label>
      <input type="number" min={min} max={max} value={value} disabled={disabled} onChange={(e) => onChange(Math.max(min, Math.min(max, Math.trunc(Number(e.target.value) || 0))))} />
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}
function Check({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (b: boolean) => void; disabled?: boolean }) {
  return <label className="check-row"><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />{label}</label>;
}

function PollEditor({ id, meta, onBack, onCreated }: { id: string | null; meta: Meta | null; onBack: () => void; onCreated: (id: string) => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [cfg, setCfg] = useState<Config>(defaults);
  const [cover, setCover] = useState<SiteMedia[]>([]);
  const [err, setErr] = useState("");
  const [fe, setFe] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"settings" | "options" | "stats">(id ? "options" : "settings");
  const load = async () => {
    if (!id) return;
    try {
      const r = await api<Detail>("GET", `/admin/polls/${id}`);
      setD(r.data);
      const { id: _i, kind: _k, post_id: _p, status: _s, phase: _ph, settled_at: _st, version: _v, cover: c, options: _o, totals: _t, ...rest } = r.data;
      setCfg({ ...defaults(), ...rest, places: r.data.places });
      setCover(c ? [c] : []);
    } catch (e) { setErr(errorText(e)); }
  };
  useEffect(() => { void load(); }, [id]);
  const set = (p: Partial<Config>) => setCfg((c) => ({ ...c, ...p }));
  const locked = !!d && d.status === "published" && Date.parse(d.start_at) <= Date.now();
  const settled = !!d?.settled_at;
  const isPost = d?.kind === "post";

  const save = async () => {
    setBusy(true); setErr(""); setFe({}); setMsg("");
    const body = { ...cfg, cover_media_id: cover[0]?.id ?? null };
    try {
      if (!id) {
        const r = await api<{ id: string }>("POST", "/admin/polls", { ...body, options: [] });
        onCreated(r.data.id);
      } else {
        await api("PUT", `/admin/polls/${id}`, { ...body, expected_version: d!.version });
        await load();
        setMsg("已保存");
      }
    } catch (e) { setFe(fieldErrors(e)); setErr(errorText(e)); } finally { setBusy(false); }
  };
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setErr(""); setMsg("");
    try { await fn(); await load(); setMsg(ok); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };

  if (id && !d) return <div className="stack"><button className="btn ghost small" onClick={onBack}>‹ 返回列表</button>{err ? <div className="alert error">{err}</div> : <p className="muted">正在加载…</p>}</div>;
  return (
    <div className="stack">
      <button className="btn ghost small" style={{ alignSelf: "flex-start" }} onClick={onBack}>‹ 返回列表</button>
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <h1 style={{ margin: 0 }}>{id ? d!.title : "新建投票"}</h1>
        {d && (
          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
            <span className={`tag ${d.phase === "open" ? "accent" : ""}`}>{PHASE[d.phase]}</span>
            <Link className="btn small ghost btn-ico" to={`/polls/${d.id}`} target="_blank"><UiIcon name="eye" size={16} />前台预览</Link>
            {d.status !== "published" && !settled && <button className="btn small primary" disabled={busy} onClick={() => void act(() => api("POST", `/admin/polls/${d.id}/status`, { status: "published" }), "已发布")}>发布</button>}
            {d.status === "published" && <button className="btn small" disabled={busy} onClick={() => { if (confirm("隐藏后前台看不到这个投票（数据保留，可以再发布）。确定吗？")) void act(() => api("POST", `/admin/polls/${d.id}/status`, { status: "hidden" }), "已隐藏"); }}>隐藏</button>}
            {d.status === "published" && !settled && !isPost && <button className="btn small" disabled={busy} onClick={() => { if (confirm("立即结束投票并结算：按目前票数排名、发奖励、通知参与者。结算后不能再改。确定吗？")) void act(() => api("POST", `/admin/polls/${d.id}/end-now`), "已结束并结算"); }}>{d.phase === "ended" ? "立即结算" : "提前结束并结算"}</button>}
            {d.status === "draft" && d.totals.votes === 0 && !isPost && <button className="btn small ghost" disabled={busy} onClick={() => { if (confirm("删除这个草稿？")) void api("DELETE", `/admin/polls/${d.id}`).then(onBack).catch((e) => setErr(errorText(e))); }}>删除草稿</button>}
            <a className="btn small ghost btn-ico" href={`/api/v1/admin/polls/${d.id}/export`}><UiIcon name="export" size={16} />导出 CSV</a>
          </div>
        )}
      </div>
      {d && <small className="muted">{fmt(d.start_at)} – {fmt(d.end_at)} · {d.totals.voters} 人参与 · {d.totals.votes} 票{settled ? ` · 结算于 ${fmt(d.settled_at)}` : ""}</small>}
      {err && <div className="alert error" role="alert">{err}</div>}
      {msg && <div className="alert ok" role="status">{msg}</div>}
      {id && (
        <div className="poll-tabs" role="tablist">
          {!isPost && <button className={`btn small ${tab === "options" ? "primary" : "ghost"}`} onClick={() => setTab("options")}>选项与提名{d!.options.some((o) => o.status === "pending") ? ` · 待审 ${d!.options.filter((o) => o.status === "pending").length}` : ""}</button>}
          {!isPost && <button className={`btn small ${tab === "settings" ? "primary" : "ghost"}`} onClick={() => setTab("settings")}>规则设定</button>}
          <button className={`btn small ${tab === "stats" || isPost ? "primary" : "ghost"}`} onClick={() => setTab("stats")}>数据与防刷票</button>
        </div>
      )}

      {(!id || (tab === "settings" && !isPost)) && (
        <div className="poll-settings">
          {locked && <div className="alert warn">投票已开始：投票方式、开始时间不能再改，可选数量只能增加。其他规则（结束时间、奖励、挂载位置等）仍可调整。</div>}
          {settled && <div className="alert warn">已结算，设定不能再修改。</div>}
          <section className="card stack poll-sec wide">
            <h2 className="poll-sec-title"><UiIcon name="vote" />基本资料</h2>
            <div className="field"><label>标题</label><input value={cfg.title} maxLength={80} onChange={(e) => set({ title: e.target.value })} placeholder="例如：第四弹票根，你最想要哪一张？" aria-invalid={!!fe.title} />{fe.title && <span className="err">{fe.title}</span>}</div>
            <div className="field"><label>说明</label><textarea rows={4} maxLength={2000} value={cfg.description} onChange={(e) => set({ description: e.target.value })} placeholder="活动说明、规则、奖励……" /></div>
            <div className="field"><label>封面图（选填，显示在列表和投票顶部）</label><SiteMediaPicker items={cover} purpose="poll" max={1} label="上传封面" onChange={(m) => setCover(m)} /></div>
            <div className="poll-form-grid">
              <div className="field"><label>开始时间（北京时间）</label><input type="datetime-local" value={toInput(cfg.start_at)} disabled={locked} onChange={(e) => set({ start_at: fromInput(e.target.value) ?? cfg.start_at })} /></div>
              <div className="field"><label>结束时间（北京时间，到点自动结算）</label><input type="datetime-local" value={toInput(cfg.end_at)} onChange={(e) => set({ end_at: fromInput(e.target.value) ?? cfg.end_at })} aria-invalid={!!fe.end_at} />{fe.end_at && <span className="err">{fe.end_at}</span>}</div>
            </div>
          </section>
          <section className="card stack poll-sec">
            <h2 className="poll-sec-title"><UiIcon name="check" />投票方式</h2>
            <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
              <label className="check-row"><input type="radio" checked={cfg.vote_mode === "ballot"} disabled={locked} onChange={() => set({ vote_mode: "ballot" })} />选票制：单选 / 多选，像问卷</label>
              <label className="check-row"><input type="radio" checked={cfg.vote_mode === "tickets"} disabled={locked} onChange={() => set({ vote_mode: "tickets" })} />打榜制：每天发免费票，可再用积分加票</label>
            </div>
            {cfg.vote_mode === "ballot" ? (
              <div className="poll-form-grid">
                <Num label="每人最多选几项（1 = 单选）" value={cfg.max_choices} min={1} max={50} onChange={(n) => set({ max_choices: n })} />
                <Check label="每天可以再投一次（关闭 = 整场只投一次）" checked={cfg.ballot_daily} disabled={locked} onChange={(b) => set({ ballot_daily: b })} />
                <Check label="允许撤回重投" checked={cfg.allow_revoke} onChange={(b) => set({ allow_revoke: b })} />
              </div>
            ) : (
              <div className="poll-form-grid">
                <Num label="每人每天免费票数" value={cfg.free_votes_per_day} min={1} max={100} onChange={(n) => set({ free_votes_per_day: n })} />
                <Check label="免费票可以集中投给同一项" checked={cfg.allow_repeat} onChange={(b) => set({ allow_repeat: b })} />
                <Num label="积分加票：每票多少积分（0 = 不开放）" value={cfg.paid_vote_cost} onChange={(n) => set({ paid_vote_cost: n })} hint="开放后会招来刷票，建议搭配每日上限" />
                <Num label="积分加票：每人每天最多加几票" value={cfg.paid_votes_per_day} max={1000} disabled={cfg.paid_vote_cost === 0} onChange={(n) => set({ paid_votes_per_day: n })} />
              </div>
            )}
            {fe.paid_votes_per_day && <span className="err">{fe.paid_votes_per_day}</span>}
          </section>
          <section className="card stack poll-sec">
            <h2 className="poll-sec-title"><UiIcon name="shield" />谁可以投</h2>
            <div className="poll-form-grid">
              <Check label="必须验证邮箱" checked={cfg.require_email} onChange={(b) => set({ require_email: b })} />
              <Num label="注册满几天（0 = 不限）" value={cfg.min_account_days} max={3650} onChange={(n) => set({ min_account_days: n })} />
              <Num label="会员等级至少（1 = 不限）" value={cfg.min_level} min={1} max={20} onChange={(n) => set({ min_level: n })} />
              <Check label="结算时不计工作人员的票（员工仍可投，后台会标记）" checked={cfg.exclude_staff} onChange={(b) => set({ exclude_staff: b })} />
            </div>
          </section>
          <section className="card stack poll-sec">
            <h2 className="poll-sec-title"><UiIcon name="eye" />结果显示</h2>
            <div className="poll-form-grid">
              <div className="field"><label>投票期间</label>
                <select value={cfg.results_visibility} onChange={(e) => set({ results_visibility: e.target.value as Config["results_visibility"] })}>
                  <option value="after_vote">投过票才看得到排名</option><option value="always">随时都看得到</option><option value="after_end">结束后才公布</option>
                </select>
              </div>
              <Check label="显示票数（关闭 = 只显示百分比）" checked={cfg.show_counts} onChange={(b) => set({ show_counts: b })} />
              <div className="field"><label>选项排列</label><select value={cfg.layout} onChange={(e) => set({ layout: e.target.value as Config["layout"] })}><option value="grid">大图卡片</option><option value="list">清单</option></select></div>
              <Check label="每位会员看到的选项顺序随机（避免排前面占便宜）" checked={cfg.shuffle} onChange={(b) => set({ shuffle: b })} />
            </div>
          </section>
          <section className="card stack poll-sec">
            <h2 className="poll-sec-title"><UiIcon name="trophy" />积分与奖励</h2>
            <Num label="投票送积分：每天参与送多少（0 = 不送；全站每日上限在站点设置）" value={cfg.vote_reward_points} max={1000} onChange={(n) => set({ vote_reward_points: n })} />
            <div className="field"><label>结算后按名次发积分给</label>
              <select value={cfg.reward_target} onChange={(e) => set({ reward_target: e.target.value as Config["reward_target"] })}>
                <option value="none">不发</option><option value="author">选项连结作品的作者</option><option value="nominator">提名这个选项的会员</option>
              </select>
            </div>
            {cfg.reward_target !== "none" && (
              <div className="stack" style={{ gap: 6 }}>
                {cfg.reward_tiers.map((t, i) => (
                  <div key={i} className="row" style={{ gap: 6, alignItems: "center" }}>
                    <span>{i === 0 ? "第 1" : `第 ${cfg.reward_tiers[i - 1]!.upto + 1}`} 名到第</span>
                    <input type="number" style={{ width: 80 }} min={1} value={t.upto} onChange={(e) => set({ reward_tiers: cfg.reward_tiers.map((x, j) => (j === i ? { ...x, upto: Math.max(1, Number(e.target.value) || 1) } : x)) })} />
                    <span>名，各得</span>
                    <input type="number" style={{ width: 100 }} min={0} value={t.points} onChange={(e) => set({ reward_tiers: cfg.reward_tiers.map((x, j) => (j === i ? { ...x, points: Math.max(0, Number(e.target.value) || 0) } : x)) })} />
                    <span>积分</span>
                    <button className="btn small ghost" onClick={() => set({ reward_tiers: cfg.reward_tiers.filter((_, j) => j !== i) })}>×</button>
                  </div>
                ))}
                {cfg.reward_tiers.length < 10 && <button className="btn small ghost" style={{ alignSelf: "flex-start" }} onClick={() => { const last = cfg.reward_tiers.at(-1)?.upto ?? 0; set({ reward_tiers: [...cfg.reward_tiers, { upto: last ? last * 3 : 1, points: last ? 50 : 200 }] }); }}>＋ 添加名次段</button>}
                {fe.reward_tiers && <span className="err">{fe.reward_tiers}</span>}
                <div className="poll-form-grid">
                  <div className="field"><label>另发勋章（选填）</label>
                    <select value={cfg.reward_badge_id ?? ""} onChange={(e) => set({ reward_badge_id: e.target.value || null })}><option value="">不发</option>{meta?.badges.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
                  </div>
                  <Num label="前几名发勋章" value={cfg.reward_badge_ranks} max={100} disabled={!cfg.reward_badge_id} onChange={(n) => set({ reward_badge_ranks: n })} />
                </div>
              </div>
            )}
          </section>
          <section className="card stack poll-sec">
            <h2 className="poll-sec-title"><UiIcon name="nominate" />会员提名</h2>
            <Check label="开放会员提名选项（提名需要审核才会上榜）" checked={cfg.nominations} onChange={(b) => set({ nominations: b })} />
            {cfg.nominations && (
              <div className="poll-form-grid">
                <div className="field"><label>提名截止（北京时间，留空 = 到投票结束）</label><input type="datetime-local" value={toInput(cfg.nomination_end_at)} onChange={(e) => set({ nomination_end_at: fromInput(e.target.value) })} /></div>
                <Num label="每人最多提名几个" value={cfg.nominations_per_user} min={1} max={20} onChange={(n) => set({ nominations_per_user: n })} />
                <Check label="提名可附图片 / 短视频" checked={cfg.nomination_media} onChange={(b) => set({ nomination_media: b })} />
              </div>
            )}
          </section>
          <section className="card stack poll-sec wide">
            <h2 className="poll-sec-title"><UiIcon name="share" />挂载位置</h2>
            <p className="muted" style={{ margin: 0 }}>勾选的页面会显示这个投票（同一个投票，票数共用）。只挂一个进行中的投票时，页面上会直接展开可投；多个时显示卡片列表。</p>
            <div className="poll-form-grid">
              {(meta?.places ?? [{ key: "center", label: "投票中心" }]).map((p) => (
                <Check key={p.key} label={p.label} checked={cfg.places.includes(p.key)} onChange={(b) => set({ places: b ? [...cfg.places, p.key] : cfg.places.filter((x) => x !== p.key) })} />
              ))}
            </div>
          </section>
          <div className="poll-savebar">
            <span className="muted">{settled ? "已结算，不能再修改" : id ? "修改后记得保存" : "先建立投票，再到「选项与提名」加选项"}</span>
            <button className="btn primary" disabled={busy || settled || !cfg.title.trim()} onClick={() => void save()}>{busy ? "正在保存…" : id ? "保存设定" : "建立投票"}</button>
          </div>
        </div>
      )}

      {id && tab === "options" && !isPost && <OptionsPane poll={d!} onChanged={load} setErr={setErr} setMsg={setMsg} />}
      {id && (tab === "stats" || isPost) && <StatsPane poll={d!} onChanged={load} />}
    </div>
  );
}

function OptionsPane({ poll, onChanged, setErr, setMsg }: { poll: Detail; onChanged: () => Promise<void>; setErr: (s: string) => void; setMsg: (s: string) => void }) {
  const [editing, setEditing] = useState<AdminOption | "new" | null>(poll.options.length === 0 ? "new" : null);
  const pending = poll.options.filter((o) => o.status === "pending");
  const active = poll.options.filter((o) => o.status === "active");
  const rejected = poll.options.filter((o) => o.status === "rejected");
  const review = async (o: AdminOption, approve: boolean) => {
    const note = approve ? "" : prompt("不通过的原因（会通知提名人，可留空）") ?? null;
    if (note === null) return;
    try { await api("POST", `/admin/polls/${poll.id}/options/${o.id}/review`, { approve, note }); await onChanged(); setMsg(approve ? `「${o.label}」已上榜` : "已退回"); } catch (e) { setErr(errorText(e)); }
  };
  const remove = async (o: AdminOption) => {
    if (!confirm(`删除选项「${o.label}」？`)) return;
    try { await api("DELETE", `/admin/polls/${poll.id}/options/${o.id}`); await onChanged(); } catch (e) { setErr(errorText(e)); }
  };
  const row = (o: AdminOption) => {
    const img = o.media.find((m) => m.kind === "image");
    const vid = o.media.find((m) => m.kind === "video");
    return (
      <div key={o.id} className={`poll-admin-opt ${o.status}`}>
        {img ? <img src={img.url} alt="" /> : vid ? <video src={vid.url} muted /> : o.content ? <img src={o.content.poster} alt="" /> : <span />}
        <div style={{ minWidth: 0 }}>
          <b>{o.rank ? `#${o.rank} ` : ""}{o.label}</b>
          <small className="muted" style={{ display: "block" }}>
            {o.votes ?? 0} 票 · {o.voters ?? 0} 人{o.paid_votes ? ` · 其中加票 ${o.paid_votes}` : ""}{o.media.length ? ` · 附件 ${o.media.length}` : ""}{vid ? "（含视频）" : ""}
            {o.content && <> · 作品《{o.content.title}》{!o.content.available && "（已下架）"}</>}
            {o.nominator && ` · ${o.nominator} 提名`}
          </small>
          {o.description && <small className="muted" style={{ display: "block" }}>{[...o.description].slice(0, 80).join("")}</small>}
        </div>
        <div className="row" style={{ gap: 4 }}>
          {o.status === "pending" ? <>
            <button className="btn small primary" onClick={() => void review(o, true)}>通过</button>
            <button className="btn small" onClick={() => void review(o, false)}>退回</button>
          </> : o.status === "active" && !poll.settled_at ? <>
            <button className="btn small ghost" onClick={() => setEditing(o)}>编辑</button>
            {!o.votes && <button className="btn small ghost" onClick={() => void remove(o)}>删除</button>}
          </> : <small className="muted">{o.review_note}</small>}
        </div>
      </div>
    );
  };
  return (
    <div className="stack">
      {pending.length > 0 && <section className="card stack"><h2 style={{ margin: 0 }}>待审核提名（{pending.length}）</h2><div className="poll-admin-opts">{pending.map(row)}</div></section>}
      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 style={{ margin: 0 }}>选项（{active.length}）</h2>
          {!poll.settled_at && <button className="btn small primary" onClick={() => setEditing("new")}>＋ 添加选项</button>}
        </div>
        {active.length < 2 && <div className="alert warn">至少要有 2 个选项才能发布。</div>}
        {editing && <OptionForm poll={poll} option={editing === "new" ? null : editing} onDone={async (m) => { setEditing(null); await onChanged(); if (m) setMsg(m); }} onCancel={() => setEditing(null)} />}
        <div className="poll-admin-opts">{active.map(row)}</div>
        <small className="muted">已有人投票的选项不能删除或改名（说明、图片仍可修改）。排序数字小的排前面。</small>
      </section>
      {rejected.length > 0 && <details className="card"><summary>未通过的提名（{rejected.length}）</summary><div className="poll-admin-opts" style={{ marginTop: 8 }}>{rejected.map(row)}</div></details>}
    </div>
  );
}

function OptionForm({ poll, option, onDone, onCancel }: { poll: Detail; option: AdminOption | null; onDone: (msg?: string) => Promise<void>; onCancel: () => void }) {
  const [f, setF] = useState({ label: option?.label ?? "", description: option?.description ?? "", content_url: option?.content ? option.content.link : "", sort_order: option?.sort_order ?? 0 });
  const [media, setMedia] = useState<SiteMedia[]>(option?.media ?? []);
  const [uploading, setUploading] = useState(false);
  const [preview, setPreview] = useState<{ title: string; poster: string } | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setPreview(null);
    if (!f.content_url.trim()) return;
    try { const r = await api<{ title: string; poster: string }>("GET", `/admin/polls/resolve?url=${encodeURIComponent(f.content_url)}`); setPreview(r.data); if (!f.label) setF((x) => ({ ...x, label: r.data.title.slice(0, 60) })); }
    catch (e) { setFe({ content_url: errorText(e) }); }
  };
  return (
    <form className="form card" style={{ background: "var(--raised)" }} onSubmit={async (e) => {
      e.preventDefault(); setBusy(true); setErr(""); setFe({});
      const body = { label: f.label, description: f.description, media_ids: media.map((m) => m.id), content_url: f.content_url, ...(option ? { sort_order: f.sort_order } : {}) };
      try {
        if (option) await api("PUT", `/admin/polls/${poll.id}/options/${option.id}`, body);
        else await api("POST", `/admin/polls/${poll.id}/options`, body);
        await onDone(option ? "选项已更新" : "已添加选项");
      } catch (e2) { setFe(fieldErrors(e2)); setErr(errorText(e2)); } finally { setBusy(false); }
    }}>
      <h3 style={{ margin: 0 }}>{option ? `编辑「${option.label}」` : "添加选项"}</h3>
      <div className="field"><label>名称</label><input value={f.label} maxLength={60} onChange={(e) => setF({ ...f, label: e.target.value })} aria-invalid={!!fe.label} />{fe.label && <span className="err">{fe.label}</span>}</div>
      <div className="field"><label>说明（选填）</label><textarea rows={2} maxLength={500} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
      <div className="field"><label>图片（可多张，点开轮播）/ 短视频（1 段）</label><SiteMediaPicker items={media} purpose="poll" max={9} allowVideo onChange={(m, b) => { setMedia(m); setUploading(b); }} /></div>
      <div className="field">
        <label>连结站内作品（选填：贴二创 / 帖子 / 剧集链接，作品封面会当选项图）</label>
        <div className="row" style={{ gap: 6 }}><input value={f.content_url} onChange={(e) => setF({ ...f, content_url: e.target.value })} onBlur={() => void check()} placeholder="https://duanju.example.com/posts/ct_…" /><button type="button" className="btn small" onClick={() => void check()}>检查</button></div>
        {preview && <small className="muted">✓ 《{preview.title}》</small>}
        {fe.content_url && <span className="err">{fe.content_url}</span>}
      </div>
      {option && <Num label="排序" value={f.sort_order} onChange={(n) => setF({ ...f, sort_order: n })} />}
      {err && <div className="alert error">{err}</div>}
      <div className="row" style={{ gap: 6 }}>
        <button className="btn primary" disabled={busy || uploading || !f.label.trim()}>{uploading ? "附件上传中…" : busy ? "正在保存…" : "保存"}</button>
        <button type="button" className="btn ghost" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

interface Stats {
  daily: { date: string; votes: number; voters: number; paid: number }[];
  suspicious: { date: string; ip_prefix: string; voters: number; votes: number; users: string[] }[];
  voters: { user_id: string; login_name: string; name: string; registered_at: string; is_staff: boolean; votes: number; paid: number; voided: number; ips: string[]; last_at: string; options: string }[];
}

function StatsPane({ poll, onChanged }: { poll: Detail; onChanged: () => Promise<void> }) {
  const [s, setS] = useState<Stats | null>(null);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const load = () => api<Stats>("GET", `/admin/polls/${poll.id}/stats?q=${encodeURIComponent(q)}`).then((r) => setS(r.data)).catch((e) => setErr(errorText(e)));
  useEffect(() => { void load(); }, [poll.id]);
  const voidVotes = async (ids: string[]) => {
    const reason = prompt(`作废 ${ids.length} 位会员在这个投票里的全部票（积分加票会退回积分）。请填写原因：`);
    if (!reason || reason.trim().length < 2) return;
    try { const r = await api<{ voided: number }>("POST", `/admin/polls/${poll.id}/void`, { user_ids: ids, reason, refund: true }); setMsg(`已作废 ${r.data.voided} 票`); setPicked(new Set()); await load(); await onChanged(); }
    catch (e) { setErr(errorText(e)); }
  };
  const statusBtn = poll.kind === "post" && (
    <div className="row" style={{ gap: 6 }}>
      {poll.status === "published" ? <button className="btn small" onClick={() => void api("POST", `/admin/polls/${poll.id}/status`, { status: "hidden" }).then(onChanged).catch((e) => setErr(errorText(e)))}>隐藏这个投票</button>
        : <button className="btn small" onClick={() => void api("POST", `/admin/polls/${poll.id}/status`, { status: "published" }).then(onChanged).catch((e) => setErr(errorText(e)))}>恢复显示</button>}
      {poll.post_id && <Link className="btn small ghost" to={`/community/p/${poll.post_id}`} target="_blank">查看帖子 ↗</Link>}
    </div>
  );
  if (!s) return <p className="muted">{err || "正在加载…"}</p>;
  return (
    <div className="stack">
      {statusBtn}
      {err && <div className="alert error">{err}</div>}
      {msg && <div className="alert ok">{msg}</div>}
      <section className="card">
        <h2 style={{ marginTop: 0 }}>各选项票数</h2>
        <table className="table"><thead><tr><th>名次</th><th>选项</th><th>票数</th><th>人数</th><th>其中加票</th></tr></thead>
          <tbody>{[...poll.options].filter((o) => o.status === "active").sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0)).map((o) => <tr key={o.id}><td>{o.rank}</td><td>{o.label}</td><td>{o.votes ?? 0}</td><td>{o.voters ?? 0}</td><td>{o.paid_votes}</td></tr>)}</tbody>
        </table>
        <small className="muted">这里的票数含工作人员的票{poll.exclude_staff ? "；结算时会排除工作人员的票" : ""}，不含已作废的票。</small>
      </section>
      <section className="card">
        <h2 style={{ marginTop: 0 }}>每日走势</h2>
        {s.daily.length === 0 ? <p className="muted">还没有人投票</p> : (
          <table className="table"><thead><tr><th>日期</th><th>票数</th><th>投票人数</th><th>积分加票</th></tr></thead>
            <tbody>{s.daily.map((x) => <tr key={x.date}><td>{x.date}</td><td>{x.votes}</td><td>{x.voters}</td><td>{x.paid}</td></tr>)}</tbody></table>
        )}
      </section>
      <section className="card">
        <h2 style={{ marginTop: 0 }}>可疑投票（同一天同一网段 3 位以上会员）</h2>
        {s.suspicious.length === 0 ? <p className="muted">没有发现</p> : (
          <table className="table"><thead><tr><th>日期</th><th>网段</th><th>会员数</th><th>票数</th><th></th></tr></thead>
            <tbody>{s.suspicious.map((x) => <tr key={x.date + x.ip_prefix}><td>{x.date}</td><td><code>{x.ip_prefix}</code></td><td>{x.voters}</td><td>{x.votes}</td><td>{!poll.settled_at && <button className="btn small" onClick={() => void voidVotes(x.users)}>全部作废</button>}</td></tr>)}</tbody></table>
        )}
        <small className="muted">同一网段可能只是同一个学校、公司或电信运营商，作废前请先看下方投票人的注册时间与投票内容。</small>
      </section>
      <section className="card">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <h2 style={{ margin: 0 }}>投票人</h2>
          <form className="row" style={{ gap: 4 }} onSubmit={(e) => { e.preventDefault(); void load(); }}><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索会员" /><button className="btn small">搜索</button></form>
        </div>
        {picked.size > 0 && !poll.settled_at && <button className="btn small" style={{ marginTop: 8 }} onClick={() => void voidVotes([...picked])}>作废所选 {picked.size} 位的票</button>}
        <table className="table">
          <thead><tr><th></th><th>会员</th><th>注册</th><th>票数</th><th>投给</th><th>网段</th><th>最后投票</th></tr></thead>
          <tbody>{s.voters.map((v) => (
            <tr key={v.user_id} style={v.voided ? { opacity: .5 } : undefined}>
              <td><input type="checkbox" checked={picked.has(v.user_id)} disabled={!!poll.settled_at} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(v.user_id); else n.delete(v.user_id); setPicked(n); }} /></td>
              <td>{v.name} <small className="muted">@{v.login_name}</small>{v.is_staff && <span className="tag" style={{ marginLeft: 4 }}>员工</span>}</td>
              <td><small>{fmt(v.registered_at)}</small></td>
              <td>{v.votes}{v.paid ? `（加票 ${v.paid}）` : ""}{v.voided ? ` · 已作废 ${v.voided}` : ""}</td>
              <td><small>{v.options}</small></td>
              <td><small><code>{v.ips.join(" ")}</code></small></td>
              <td><small>{fmt(v.last_at)}</small></td>
            </tr>
          ))}</tbody>
        </table>
      </section>
    </div>
  );
}
