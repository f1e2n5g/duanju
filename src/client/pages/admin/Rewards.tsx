import { useCallback, useEffect, useState } from "react";
import { ApiError, CSRF_HEADER, api, errorText, fieldErrors } from "../../api";
import { fmtSize, REDEEM_STATUS, type Reward } from "../rewards";
import { AuthorPicker, emptyAuthor, ReleasePanel, type AuthorValue } from "./ReleaseTools";

interface AdminReward extends Reward {
  status: "draft" | "on_sale" | "off_sale";
  sort_order: number;
  has_pack: boolean;
  has_cover: boolean;
  redeemed_count: number;
  counts: { issued: number; fulfilled: number; revoked: number } | null;
}
interface AdminRedemption {
  id: string;
  reward_id: string;
  title: string;
  cost: number;
  code: string;
  status: "issued" | "fulfilled" | "revoked";
  user: { id: string; login_name: string; display_name: string | null };
  fulfilled_at: string | null;
  fulfill_method: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  refunded: boolean;
  download_count: number;
  created_at: string;
}
interface Campaign { id: string; title: string; description: string; points: number; code: string | null; starts_at: string; ends_at: string | null; max_claims: number | null; claim_count: number; status: "active" | "ended"; live: boolean; created_at: string }

const STATUS: Record<AdminReward["status"], string> = { draft: "草稿", on_sale: "在售", off_sale: "已下架" };
const CATS: Array<[string, string]> = [["gif", "GIF 动图"], ["wechat", "微信表情"], ["wallpaper", "壁纸"], ["other", "其他"]];
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "—");
/** datetime-local（按北京时间填写） ↔ ISO */
const toLocal = (iso: string | null) => (iso ? new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 16) : "");
const fromLocal = (v: string) => (v ? `${v}:00+08:00` : null);

/** 直接把文件作为请求体上传（显示进度） */
function uploadFile<T>(path: string, file: File, onProgress?: (p: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", `/api/v1${path}`);
    x.withCredentials = true;
    x.setRequestHeader("Content-Type", "application/octet-stream");
    x.setRequestHeader("Accept", "application/json");
    x.setRequestHeader(CSRF_HEADER, "1");
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onerror = () => reject(new ApiError("NETWORK_ERROR", "网络中断，上传失败", 0));
    x.onload = () => {
      let j: any = null;
      try { j = JSON.parse(x.responseText); } catch { /* 非 JSON */ }
      if (x.status >= 200 && x.status < 300 && j) resolve(j.data as T);
      else reject(new ApiError(j?.error?.code ?? "INTERNAL_ERROR", j?.error?.message ?? (x.status === 413 ? "文件超过大小上限" : "上传失败"), x.status, j?.error?.details));
    };
    x.send(file);
  });
}

export function AdminRewards() {
  const [tab, setTab] = useState<"items" | "redemptions" | "campaigns">("items");
  return (
    <div className="stack">
      <h1>积分商城</h1>
      <p className="muted">会员通过签到、发布二创（上架即奖励）、参与活动累积积分，兑换官方制作的 GIF 动图、微信表情等压缩包。兑换即扣分并生成核销码；会员第一次下载自动核销，也可在这里按核销码人工核销或作废退分。赚积分的数值在 <a href="/admin/settings">站点设置 › 积分商城</a> 调整。</p>
      <div className="row">
        <button className={`btn small ${tab === "items" ? "primary" : ""}`} onClick={() => setTab("items")}>商品</button>
        <button className={`btn small ${tab === "redemptions" ? "primary" : ""}`} onClick={() => setTab("redemptions")}>兑换与核销</button>
        <button className={`btn small ${tab === "campaigns" ? "primary" : ""}`} onClick={() => setTab("campaigns")}>活动发积分</button>
      </div>
      {tab === "items" ? <Items /> : tab === "redemptions" ? <Redemptions /> : <Campaigns />}
    </div>
  );
}

// ── 商品 ──────────────────────────────────────────────────────
type Form = { title: string; description: string; category: string; cost: number; stock: string; per_user_limit: number; sale_ends_at: string; sort_order: number };
const emptyForm: Form = { title: "", description: "", category: "gif", cost: 50, stock: "", per_user_limit: 1, sale_ends_at: "", sort_order: 0 };
const formOf = (r: AdminReward): Form => ({ title: r.title, description: r.description, category: r.category, cost: r.cost, stock: r.stock_total == null ? "" : String(r.stock_total), per_user_limit: r.per_user_limit, sale_ends_at: toLocal(r.sale_ends_at), sort_order: r.sort_order });
const bodyOf = (f: Form) => ({ title: f.title, description: f.description, category: f.category, cost: Number(f.cost), stock_total: f.stock.trim() === "" ? null : Number(f.stock), per_user_limit: Number(f.per_user_limit), sale_ends_at: fromLocal(f.sale_ends_at), sort_order: Number(f.sort_order) });

function RewardForm({ f, setF, fe }: { f: Form; setF: (f: Form) => void; fe: Record<string, string> }) {
  return (
    <div className="form">
      <div className="row" style={{ alignItems: "flex-start" }}>
        <label className="field" style={{ flex: "2 1 220px" }}>名称<input maxLength={60} value={f.title} placeholder="例如：武凯凯武 GIF 动图 第一弹" onChange={(e) => setF({ ...f, title: e.target.value })} />{fe.title && <span className="err">{fe.title}</span>}</label>
        <label className="field" style={{ flex: "1 1 120px" }}>类型<select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{CATS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      </div>
      <label className="field">介绍（会员可见，最多 500 字）<textarea rows={3} maxLength={500} value={f.description} placeholder="包含几张、尺寸、适用场景（如微信表情 240×240）等" onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <label className="field" style={{ width: 120 }}>所需积分<input type="number" min={1} value={f.cost} onChange={(e) => setF({ ...f, cost: Number(e.target.value) })} />{fe.cost && <span className="err">{fe.cost}</span>}</label>
        <label className="field" style={{ width: 140 }}>库存（留空 = 不限量）<input type="number" min={0} value={f.stock} onChange={(e) => setF({ ...f, stock: e.target.value })} />{fe.stock_total && <span className="err">{fe.stock_total}</span>}</label>
        <label className="field" style={{ width: 120 }}>每人限兑<input type="number" min={1} max={100} value={f.per_user_limit} onChange={(e) => setF({ ...f, per_user_limit: Number(e.target.value) })} /></label>
        <label className="field" style={{ width: 210 }}>兑换截止（北京时间，可留空）<input type="datetime-local" value={f.sale_ends_at} onChange={(e) => setF({ ...f, sale_ends_at: e.target.value })} /></label>
        <label className="field" style={{ width: 110 }}>排序（小在前）<input type="number" value={f.sort_order} onChange={(e) => setF({ ...f, sort_order: Number(e.target.value) })} /></label>
      </div>
    </div>
  );
}

function Items() {
  const [rows, setRows] = useState<AdminReward[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [f, setF] = useState<Form>(emptyForm);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setRows((await api<AdminReward[]>("GET", "/admin/rewards")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const replace = (r: AdminReward) => setRows((xs) => (xs ?? []).map((x) => (x.id === r.id ? r : x)));
  return (
    <>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      {creating ? (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>新建商品</h2>
          <RewardForm f={f} setF={setF} fe={fe} />
          <div className="row">
            <button className="btn primary" onClick={async () => {
              setFe({});
              try {
                const r = await api<AdminReward>("POST", "/admin/rewards", bodyOf(f));
                setCreating(false);
                setF(emptyForm);
                await load();
                setOpen(r.data.id);
                setMsg({ kind: "ok", text: "已建立草稿。请上传压缩包、封面和预览图，然后上架。" });
              } catch (e) { setFe(fieldErrors(e)); setMsg({ kind: "error", text: errorText(e) }); }
            }}>建立草稿</button>
            <button className="btn ghost" onClick={() => setCreating(false)}>取消</button>
          </div>
        </section>
      ) : (
        <div><button className="btn primary" onClick={() => setCreating(true)}>+ 新建商品</button></div>
      )}
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <p className="muted">还没有商品。</p> : (
        <div className="stack">
          {rows.map((r) => (
            <section key={r.id} className="card admin-reward">
              <div className="admin-reward-head" onClick={() => setOpen(open === r.id ? null : r.id)} role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && setOpen(open === r.id ? null : r.id)}>
                <span className="admin-reward-cover">{r.cover_url ? <img src={r.cover_url} alt="" /> : <small className="muted">无封面</small>}</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row" style={{ gap: 6 }}><b>{r.title}</b><span className={`tag ${r.status === "on_sale" ? "accent" : r.status === "off_sale" ? "warn" : ""}`}>{STATUS[r.status]}</span><span className="tag">{r.category_label}</span></div>
                  <small className="muted">
                    {r.cost} 积分 · {r.stock_total == null ? "不限量" : `库存 ${r.stock_left}/${r.stock_total}`} · 每人限 {r.per_user_limit} · 已兑 {r.redeemed_count}
                    {r.counts && `（待核销 ${r.counts.issued}，已核销 ${r.counts.fulfilled}，作废 ${r.counts.revoked}）`}
                    {" · "}{r.has_pack ? `压缩包 ${fmtSize(r.pack_size)}` : "未上传压缩包"}{r.sticker_count > 0 && ` · 表情 ${r.sticker_count} 张`} · 预览 {r.preview_urls.length} 张
                  </small>
                </div>
                {r.status === "on_sale" && (
                  <button type="button" className="btn small ghost" title="复制前台商品链接，打开即显示这个商品" onClick={(e) => {
                    e.stopPropagation();
                    const link = `${window.location.origin}/rewards?item=${r.id}`;
                    navigator.clipboard.writeText(link).then(() => alert(`已复制：${link}`), () => window.prompt("复制这个链接", link));
                  }}>复制链接</button>
                )}
                <span className="muted">{open === r.id ? "收起" : "编辑"}</span>
              </div>
              {open === r.id && <RewardEditor r={r} onChange={replace} onDeleted={() => { setOpen(null); void load(); }} say={setMsg} />}
            </section>
          ))}
        </div>
      )}
    </>
  );
}

function RewardEditor({ r, onChange, onDeleted, say }: { r: AdminReward; onChange: (r: AdminReward) => void; onDeleted: () => void; say: (m: { kind: "ok" | "error"; text: string }) => void }) {
  const [f, setF] = useState<Form>(formOf(r));
  const [fe, setFe] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<string | null>(null);
  const [creator, setCreator] = useState<AuthorValue>(r.creator ? (r.creator.profile_id ? { ...emptyAuthor, mode: "member" } : { ...emptyAuthor, mode: "name", name: r.creator.name }) : emptyAuthor);
  const run = async (label: string, fn: () => Promise<AdminReward>) => {
    try {
      const x = await fn();
      onChange(x);
      say({ kind: "ok", text: label });
    } catch (e) { say({ kind: "error", text: errorText(e) }); } finally { setProgress(null); }
  };
  const pick = (accept: string, multiple: boolean, fn: (files: File[]) => void) => {
    const i = document.createElement("input");
    i.type = "file";
    i.accept = accept;
    i.multiple = multiple;
    i.onchange = () => i.files && fn([...i.files]);
    i.click();
  };
  return (
    <div className="stack" style={{ marginTop: 12 }}>
      <RewardForm f={f} setF={setF} fe={fe} />
      <div className="row">
        <button className="btn primary" onClick={async () => {
          setFe({});
          try {
            const x = await api<AdminReward>("PATCH", `/admin/rewards/${r.id}`, bodyOf(f));
            onChange(x.data);
            say({ kind: "ok", text: x.data.version !== r.version ? "已保存（价格或限兑已变，新版本立即生效）" : "已保存" });
          } catch (e) { setFe(fieldErrors(e)); say({ kind: "error", text: errorText(e) }); }
        }}>保存修改</button>
        {r.status !== "on_sale" ? (
          <button className="btn" disabled={!r.has_pack} title={r.has_pack ? "" : "请先上传压缩包"} onClick={() => run("已上架，会员现在可以兑换", async () => (await api<AdminReward>("POST", `/admin/rewards/${r.id}/status`, { status: "on_sale" })).data)}>上架</button>
        ) : (
          <button className="btn" onClick={() => run("已下架（已兑换的会员仍可下载）", async () => (await api<AdminReward>("POST", `/admin/rewards/${r.id}/status`, { status: "off_sale" })).data)}>下架</button>
        )}
        {(r.counts?.issued ?? 0) + (r.counts?.fulfilled ?? 0) + (r.counts?.revoked ?? 0) === 0 && (
          <button className="btn ghost danger" onClick={async () => {
            if (!confirm(`删除「${r.title}」？文件会一起删除。`)) return;
            try { await api("DELETE", `/admin/rewards/${r.id}`); say({ kind: "ok", text: "已删除" }); onDeleted(); } catch (e) { say({ kind: "error", text: errorText(e) }); }
          }}>删除</button>
        )}
      </div>

      <div className="admin-reward-files">
        <div>
          <b>压缩包</b>
          <p className="muted" style={{ margin: "4px 0" }}>{r.has_pack ? `${r.pack_name}（${fmtSize(r.pack_size)}）` : "未上传。支持 zip / 7z / rar，最大 95 MB。"}</p>
          {r.sticker_count > 0 ? (
            <p className="muted" style={{ margin: "4px 0", fontSize: 13 }}>已识别为微信表情素材包：{r.sticker_count} 张表情，会员兑换后可在表情页长按保存；下载的压缩包只含表情原图和安装说明。</p>
          ) : (
            <p className="muted" style={{ margin: "4px 0", fontSize: 13 }}>微信表情：直接上传含 main-640 / banner / thumb-50 目录的 zip，系统会自动拆出表情，并用横幅、小图标补上封面和预览。</p>
          )}
          <button className="btn small" disabled={!!progress} onClick={() => pick(".zip,.7z,.rar,application/zip", false, ([file]) => {
            if (!file) return;
            setProgress("压缩包 0%");
            void run("压缩包已上传", () => uploadFile<AdminReward>(`/admin/rewards/${r.id}/pack?name=${encodeURIComponent(file.name)}`, file, (p) => setProgress(`压缩包 ${Math.round(p * 100)}%`)));
          })}>{r.has_pack ? "更换压缩包" : "上传压缩包"}</button>
        </div>
        <div>
          <b>封面</b>
          <p className="muted" style={{ margin: "4px 0" }}>商城列表显示的图（GIF/PNG/JPG/WEBP，最大 8 MB）；不传则用第一张预览图。</p>
          {r.has_cover && r.cover_url && <img className="admin-thumb" src={r.cover_url} alt="封面" />}
          <button className="btn small" disabled={!!progress} onClick={() => pick("image/gif,image/png,image/jpeg,image/webp", false, ([file]) => {
            if (!file) return;
            setProgress("封面上传中");
            void run("封面已更新", () => uploadFile<AdminReward>(`/admin/rewards/${r.id}/cover`, file));
          })}>{r.has_cover ? "更换封面" : "上传封面"}</button>
        </div>
        <div style={{ gridColumn: "1 / -1" }}>
          <b>预览图（{r.preview_urls.length}/12）</b>
          <p className="muted" style={{ margin: "4px 0" }}>会员兑换前可以看的样张，建议放 3–6 张代表性的动图。可以一次选多张。</p>
          <div className="admin-previews">
            {r.preview_urls.map((u, i) => (
              <span key={u}>
                <img src={u} alt={`预览 ${i + 1}`} />
                <button className="btn small ghost" onClick={() => run("已删除预览图", async () => (await api<AdminReward>("DELETE", `/admin/rewards/${r.id}/previews/${i}`)).data)} aria-label={`删除预览 ${i + 1}`}>✕</button>
              </span>
            ))}
          </div>
          <button className="btn small" disabled={!!progress || r.preview_urls.length >= 12} onClick={() => pick("image/gif,image/png,image/jpeg,image/webp", true, async (files) => {
            let last: AdminReward | null = null;
            try {
              for (const [i, file] of files.slice(0, 12 - r.preview_urls.length).entries()) {
                setProgress(`预览图 ${i + 1}/${files.length}`);
                last = await uploadFile<AdminReward>(`/admin/rewards/${r.id}/previews`, file);
                onChange(last);
              }
              say({ kind: "ok", text: "预览图已上传" });
            } catch (e) { say({ kind: "error", text: errorText(e) }); } finally { setProgress(null); }
          })}>添加预览图</button>
        </div>
      </div>
      {progress && <div className="alert" role="status">{progress}</div>}

      <div className="admin-reward-files">
        <div className="stack" style={{ gap: 8 }}>
          <b>作者署名</b>
          <p className="muted" style={{ margin: 0 }}>现在：{r.creator ? `${r.creator.name}${r.creator.profile_id ? "（站内会员）" : "（外部作者）"}` : "官方（不显示作者）"}</p>
          <AuthorPicker value={creator} onChange={setCreator} selfLabel="官方（清除署名）" />
          <div><button className="btn small" onClick={() => run("已修改作者署名", async () => (await api<AdminReward>("PATCH", `/admin/rewards/${r.id}/creator`, creator.mode === "member" ? { member: creator.member.trim() } : creator.mode === "name" ? { name: creator.name.trim() } : {})).data)}>保存署名</button></div>
        </div>
        <div className="stack" style={{ gap: 8 }}>
          <b>排程上架</b>
          {r.has_pack ? <ReleasePanel type="reward" id={r.id} live={r.status === "on_sale"} onDone={() => void api<AdminReward[]>("GET", "/admin/rewards").then((x) => { const n = x.data.find((y) => y.id === r.id); if (n) onChange(n); })} /> : <p className="muted" style={{ margin: 0 }}>请先上传压缩包。</p>}
        </div>
      </div>
    </div>
  );
}

// ── 兑换与核销 ───────────────────────────────────────────────
function Redemptions() {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState<AdminRedemption[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = useCallback(async (query = q, st = status) => {
    try { setRows((await api<AdminRedemption[]>("GET", `/admin/redemptions?q=${encodeURIComponent(query.trim())}&status=${st}`)).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, [q, status]);
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const patch = (x: AdminRedemption) => setRows((rs) => (rs ?? []).map((r) => (r.id === x.id ? x : r)));
  return (
    <>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      <form className="row card" style={{ alignItems: "flex-end" }} onSubmit={(e) => { e.preventDefault(); void load(); }}>
        <label className="field" style={{ flex: "1 1 220px" }}>核销码 / 登录名 / 昵称<input value={q} placeholder="例如 WKAB-CD12-EF34（不分大小写、可不带横线）" onChange={(e) => setQ(e.target.value)} /></label>
        <label className="field" style={{ width: 130 }}>状态<select value={status} onChange={(e) => { setStatus(e.target.value); void load(q, e.target.value); }}><option value="">全部</option><option value="issued">待核销</option><option value="fulfilled">已核销</option><option value="revoked">已作废</option></select></label>
        <button className="btn primary">查询</button>
      </form>
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <p className="muted">没有找到兑换记录。</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>核销码</th><th>商品</th><th>会员</th><th>积分</th><th>状态</th><th>兑换时间</th><th>下载</th><th /></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td className="mono">{r.code}</td>
                <td>{r.title}</td>
                <td>{r.user.display_name ?? "—"}<br /><small className="muted">@{r.user.login_name}</small></td>
                <td>{r.cost}</td>
                <td>
                  {REDEEM_STATUS[r.status]}
                  {r.status === "fulfilled" && <><br /><small className="muted">{r.fulfill_method === "download" ? "下载核销" : "人工核销"} {fmt(r.fulfilled_at)}</small></>}
                  {r.status === "revoked" && <><br /><small className="muted">{r.refunded ? "已退分" : "未退分"} · {r.revoke_reason}</small></>}
                </td>
                <td><small>{fmt(r.created_at)}</small></td>
                <td>{r.download_count} 次</td>
                <td>
                  <div className="row" style={{ flexWrap: "nowrap" }}>
                    {r.status === "issued" && <button className="btn small primary" onClick={async () => {
                      try { patch((await api<AdminRedemption>("POST", `/admin/redemptions/${r.id}/fulfill`, {})).data); setMsg({ kind: "ok", text: `${r.code} 已核销` }); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                    }}>核销</button>}
                    {r.status !== "revoked" && <button className="btn small ghost" onClick={async () => {
                      const reason = prompt(`作废 ${r.code}（${r.user.login_name}）的原因：`);
                      if (!reason?.trim()) return;
                      const refund = confirm(`是否退回 ${r.cost} 积分给 @${r.user.login_name}？\n确定 = 退回积分并返还库存；取消 = 只作废不退分`);
                      try { patch((await api<AdminRedemption>("POST", `/admin/redemptions/${r.id}/revoke`, { reason: reason.trim(), refund })).data); setMsg({ kind: "ok", text: refund ? "已作废并退分" : "已作废" }); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                    }}>作废</button>}
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </>
  );
}

// ── 签到规则 ─────────────────────────────────────────────────
interface PolicyV { version: number; effective_date: string; base_points: number; streak_cycle_days: number; streak_bonus: number; daily_cap: number; created_by_name: string | null; created_at: string | null }

/** 签到规则：每日签到积分、连续几天、连续奖励；新增一版规则，最早明天生效 */
function CheckinPolicy({ say }: { say: (m: { kind: "ok" | "error"; text: string }) => void }) {
  const [d, setD] = useState<{ today: string; current: PolicyV | null; scheduled: PolicyV[]; history: PolicyV[] } | null>(null);
  const [f, setF] = useState({ base_points: 5, streak_cycle_days: 7, streak_bonus: 10, effective_date: "", reason: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [showHistory, setShowHistory] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = (await api<{ today: string; current: PolicyV | null; scheduled: PolicyV[]; history: PolicyV[] }>("GET", "/admin/checkin-policy")).data;
      setD(r);
      const cur = r.current;
      const t = new Date(`${r.today}T00:00:00+08:00`);
      t.setUTCDate(t.getUTCDate() + 1);
      const tomorrow = new Date(t.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
      if (cur) setF((x) => ({ ...x, base_points: cur.base_points, streak_cycle_days: cur.streak_cycle_days, streak_bonus: cur.streak_bonus, effective_date: x.effective_date || tomorrow }));
    } catch (e) { say({ kind: "error", text: errorText(e) }); }
  }, [say]);
  useEffect(() => { void load(); }, [load]);
  const rule = (p: { base_points: number; streak_cycle_days: number; streak_bonus: number }) => `每天 ${p.base_points} 分，连续每满 ${p.streak_cycle_days} 天再 +${p.streak_bonus}`;
  const weekly = Math.round((f.base_points * 7 + (f.streak_bonus * 7) / f.streak_cycle_days) * 10) / 10;
  return (
    <section className="card stack">
      <h2 style={{ margin: 0 }}>签到规则</h2>
      {d?.current && (
        <div className="policy-now">
          <span className="muted">目前生效（第 {d.current.version} 版，{d.current.effective_date === "2000-01-01" ? "上线起" : `${d.current.effective_date} 起`}）</span>
          <b>{rule(d.current)}</b>
        </div>
      )}
      {d && d.scheduled.length > 0 && d.scheduled.map((p) => (
        <div key={p.version} className="alert warn row" style={{ justifyContent: "space-between", gap: 8 }}>
          <span>已排定：<b>{p.effective_date}</b> 起改为「{rule(p)}」</span>
          <button className="btn small ghost danger" onClick={async () => {
            if (!confirm(`取消 ${p.effective_date} 起生效的新规则？`)) return;
            try { await api("POST", `/admin/checkin-policy/${p.version}/cancel`); say({ kind: "ok", text: "已取消排定的签到规则" }); await load(); }
            catch (e) { say({ kind: "error", text: errorText(e) }); }
          }}>取消</button>
        </div>
      ))}
      <div className="policy-grid">
        <label className="field">每日签到积分<input type="number" min={0} max={100} value={f.base_points} onChange={(e) => setF({ ...f, base_points: Number(e.target.value) })} />{fe.base_points && <span className="err">{fe.base_points}</span>}</label>
        <label className="field">连续签到每满（天）<input type="number" min={2} max={60} value={f.streak_cycle_days} onChange={(e) => setF({ ...f, streak_cycle_days: Number(e.target.value) })} />{fe.streak_cycle_days && <span className="err">{fe.streak_cycle_days}</span>}</label>
        <label className="field">连续奖励积分<input type="number" min={0} max={1000} value={f.streak_bonus} onChange={(e) => setF({ ...f, streak_bonus: Number(e.target.value) })} />{fe.streak_bonus && <span className="err">{fe.streak_bonus}</span>}</label>
        <label className="field">从哪天起生效<input type="date" min={d ? undefined : undefined} value={f.effective_date} onChange={(e) => setF({ ...f, effective_date: e.target.value })} />{fe.effective_date && <span className="err">{fe.effective_date}</span>}</label>
      </div>
      <label className="field">调整原因（记入操作日志）<input maxLength={200} value={f.reason} placeholder="例如：年底活动期间提高签到奖励" onChange={(e) => setF({ ...f, reason: e.target.value })} />{fe.reason && <span className="err">{fe.reason}</span>}</label>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        预览：{rule(f)}，每天签到最多 {f.base_points + f.streak_bonus} 分；天天签到平均每周约 {weekly} 分。
        最早明天生效（北京时间），今天已签到的不受影响；签到加倍活动会在新规则上再乘倍数。
      </p>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn primary" disabled={!f.effective_date || !f.reason.trim()} onClick={async () => {
          setFe({});
          try {
            await api("POST", "/admin/checkin-policy", f);
            say({ kind: "ok", text: `新签到规则已排定，${f.effective_date} 起生效` });
            setF((x) => ({ ...x, reason: "" }));
            await load();
          } catch (e) { setFe(fieldErrors(e)); say({ kind: "error", text: errorText(e) }); }
        }}>保存新规则</button>
        {d && d.history.length > 1 && <button className="btn ghost" onClick={() => setShowHistory(!showHistory)}>{showHistory ? "收起历史" : `历史版本（${d.history.length}）`}</button>}
      </div>
      {showHistory && d && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>版本</th><th>生效日</th><th>规则</th><th>设定人</th></tr></thead>
            <tbody>{d.history.map((p) => <tr key={p.version}><td>{p.version}</td><td>{p.effective_date === "2000-01-01" ? "上线起" : p.effective_date}</td><td>{rule(p)}</td><td>{p.created_by_name ?? "系统"}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ── 活动发积分 ───────────────────────────────────────────────
interface Boost { id: string; title: string; start_date: string; end_date: string; multiplier: number; status: string; live: boolean; ended: boolean }

/** 签到加倍：活动期间（北京时间，起止日都含）签到积分与连续奖励乘以倍数 */
function CheckinBoosts({ say }: { say: (m: { kind: "ok" | "error"; text: string }) => void }) {
  const [rows, setRows] = useState<Boost[] | null>(null);
  const [f, setF] = useState({ title: "签到双倍", start_date: "", end_date: "", multiplier: 2 });
  const [fe, setFe] = useState<Record<string, string>>({});
  const load = useCallback(async () => {
    try { setRows((await api<Boost[]>("GET", "/admin/checkin-boosts")).data); } catch (e) { say({ kind: "error", text: errorText(e) }); }
  }, [say]);
  useEffect(() => { void load(); }, [load]);
  return (
    <section className="card stack">
      <h2 style={{ margin: 0 }}>签到加倍</h2>
      <p className="muted" style={{ margin: 0 }}>活动期间每日签到积分和连续签到奖励都乘以倍数（按北京时间，开始、结束当天都算）。会员的签到卡和积分商城会显示活动；开始前 7 天会提前预告。</p>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <label className="field" style={{ flex: "2 1 180px" }}>活动名称<input maxLength={40} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />{fe.title && <span className="err">{fe.title}</span>}</label>
        <label className="field" style={{ width: 160 }}>开始日期<input type="date" value={f.start_date} onChange={(e) => setF({ ...f, start_date: e.target.value })} />{fe.start_date && <span className="err">{fe.start_date}</span>}</label>
        <label className="field" style={{ width: 160 }}>结束日期<input type="date" value={f.end_date} onChange={(e) => setF({ ...f, end_date: e.target.value })} />{fe.end_date && <span className="err">{fe.end_date}</span>}</label>
        <label className="field" style={{ width: 100 }}>倍数<select value={f.multiplier} onChange={(e) => setF({ ...f, multiplier: Number(e.target.value) })}>{[2, 3, 4, 5].map((n) => <option key={n} value={n}>×{n}</option>)}</select></label>
      </div>
      <div className="row">
        <button className="btn primary" disabled={!f.title.trim() || !f.start_date || !f.end_date} onClick={async () => {
          setFe({});
          try {
            await api("POST", "/admin/checkin-boosts", f);
            say({ kind: "ok", text: "签到加倍活动已建立" });
            await load();
          } catch (e) { setFe(fieldErrors(e)); say({ kind: "error", text: errorText(e) }); }
        }}>建立签到加倍</button>
      </div>
      {rows && rows.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>活动</th><th>日期（北京）</th><th>倍数</th><th>状态</th><th /></tr></thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.id}>
                  <td>{b.title}</td>
                  <td>{b.start_date} ～ {b.end_date}</td>
                  <td>×{b.multiplier}</td>
                  <td>{b.status === "cancelled" ? "已取消" : b.live ? "进行中" : b.ended ? "已结束" : "未开始"}</td>
                  <td>{b.status === "active" && !b.ended && (
                    <button className="btn small ghost danger" onClick={async () => {
                      if (!confirm(`取消「${b.title}」？已签到发放的积分不会收回。`)) return;
                      try { await api("POST", `/admin/checkin-boosts/${b.id}/cancel`, {}); say({ kind: "ok", text: "已取消" }); await load(); } catch (e) { say({ kind: "error", text: errorText(e) }); }
                    }}>取消</button>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Campaigns() {
  const [rows, setRows] = useState<Campaign[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [f, setF] = useState({ title: "", description: "", points: 20, code: "", starts_at: "", ends_at: "", max_claims: "" });
  const [fe, setFe] = useState<Record<string, string>>({});
  const [claims, setClaims] = useState<{ id: string; rows: Array<{ login_name: string; display_name: string | null; method: string; created_at: string; actor_login: string | null }> } | null>(null);
  const [award, setAward] = useState<{ id: string; text: string } | null>(null);
  const load = useCallback(async () => {
    try { setRows((await api<Campaign[]>("GET", "/admin/campaigns")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  return (
    <>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      <CheckinPolicy say={setMsg} />
      <CheckinBoosts say={setMsg} />
      <section className="card stack">
        <h2 style={{ margin: 0 }}>新建活动</h2>
        <p className="muted" style={{ margin: 0 }}>设了口令：会员在“积分商城”页输入口令领取（每人一次，可限名额和时间）。不设口令：由工作人员按登录名名单发放（适合评选获奖、线下活动）。</p>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <label className="field" style={{ flex: "2 1 200px" }}>活动名称<input maxLength={60} value={f.title} placeholder="例如：开播打卡" onChange={(e) => setF({ ...f, title: e.target.value })} />{fe.title && <span className="err">{fe.title}</span>}</label>
          <label className="field" style={{ width: 110 }}>每人积分<input type="number" min={1} value={f.points} onChange={(e) => setF({ ...f, points: Number(e.target.value) })} /></label>
          <label className="field" style={{ width: 170 }}>口令（可留空）<input maxLength={32} value={f.code} placeholder="4–32 位" onChange={(e) => setF({ ...f, code: e.target.value })} />{fe.code && <span className="err">{fe.code}</span>}</label>
          <label className="field" style={{ width: 120 }}>名额（留空不限）<input type="number" min={1} value={f.max_claims} onChange={(e) => setF({ ...f, max_claims: e.target.value })} /></label>
        </div>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <label className="field" style={{ width: 210 }}>开始（北京时间，留空 = 立即）<input type="datetime-local" value={f.starts_at} onChange={(e) => setF({ ...f, starts_at: e.target.value })} /></label>
          <label className="field" style={{ width: 210 }}>结束（留空 = 手动结束）<input type="datetime-local" value={f.ends_at} onChange={(e) => setF({ ...f, ends_at: e.target.value })} />{fe.ends_at && <span className="err">{fe.ends_at}</span>}</label>
          <label className="field" style={{ flex: "1 1 200px" }}>备注（仅后台可见）<input maxLength={300} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
        </div>
        <div>
          <button className="btn primary" onClick={async () => {
            setFe({});
            try {
              await api("POST", "/admin/campaigns", { title: f.title, description: f.description, points: Number(f.points), code: f.code.trim() || null, starts_at: fromLocal(f.starts_at), ends_at: fromLocal(f.ends_at), max_claims: f.max_claims ? Number(f.max_claims) : null });
              setF({ title: "", description: "", points: 20, code: "", starts_at: "", ends_at: "", max_claims: "" });
              setMsg({ kind: "ok", text: "活动已建立" });
              await load();
            } catch (e) { setFe(fieldErrors(e)); setMsg({ kind: "error", text: errorText(e) }); }
          }}>建立活动</button>
        </div>
      </section>
      {!rows ? <p className="muted">正在加载…</p> : rows.length === 0 ? <p className="muted">还没有活动。</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>活动</th><th>积分</th><th>口令</th><th>已领 / 名额</th><th>时间（北京）</th><th>状态</th><th /></tr></thead>
            <tbody>{rows.map((c) => (
              <tr key={c.id}>
                <td>{c.title}{c.description && <><br /><small className="muted">{c.description}</small></>}</td>
                <td>{c.points}</td>
                <td className="mono">{c.code ?? <small className="muted">名单发放</small>}</td>
                <td>{c.claim_count} / {c.max_claims ?? "不限"}</td>
                <td><small>{fmt(c.starts_at)}<br />至 {c.ends_at ? fmt(c.ends_at) : "手动结束"}</small></td>
                <td>{c.status === "ended" ? "已结束" : c.live ? <span className="tag accent">进行中</span> : "未开始 / 已过期"}</td>
                <td>
                  <div className="row" style={{ flexWrap: "nowrap" }}>
                    <button className="btn small" onClick={async () => {
                      try { const r = await api<{ claims: NonNullable<typeof claims>["rows"] }>("GET", `/admin/campaigns/${c.id}/claims`); setClaims({ id: c.id, rows: r.data.claims }); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                    }}>名单</button>
                    {c.status === "active" && <button className="btn small" onClick={() => setAward({ id: c.id, text: "" })}>发放</button>}
                    {c.status === "active" && <button className="btn small ghost" onClick={async () => {
                      if (!confirm(`结束活动「${c.title}」？结束后不能再领取或发放。`)) return;
                      try { await api("POST", `/admin/campaigns/${c.id}/end`, {}); await load(); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
                    }}>结束</button>}
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {award && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>按登录名发放：{rows?.find((c) => c.id === award.id)?.title}</h2>
          <label className="field">登录名（每行一个或用逗号分隔，一次最多 200 个；已领过的会自动跳过）<textarea rows={5} value={award.text} onChange={(e) => setAward({ ...award, text: e.target.value })} /></label>
          <div className="row">
            <button className="btn primary" onClick={async () => {
              const names = award.text.split(/[\s,，、]+/).map((s) => s.replace(/^@/, "").trim()).filter(Boolean);
              if (!names.length) return;
              try {
                const r = await api<{ awarded: string[]; skipped: string[]; not_found: string[]; failed: string[] }>("POST", `/admin/campaigns/${award.id}/awards`, { login_names: names });
                const d = r.data;
                setMsg({ kind: d.not_found.length || d.failed.length ? "error" : "ok", text: `已发放 ${d.awarded.length} 人${d.skipped.length ? `；已领过跳过 ${d.skipped.length} 人` : ""}${d.not_found.length ? `；找不到：${d.not_found.join("、")}` : ""}${d.failed.length ? `；未成功（可能名额已满）：${d.failed.join("、")}` : ""}` });
                setAward(null);
                await load();
              } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
            }}>确认发放</button>
            <button className="btn ghost" onClick={() => setAward(null)}>取消</button>
          </div>
        </section>
      )}
      {claims && (
        <section className="card">
          <div className="row" style={{ justifyContent: "space-between" }}><h2 style={{ margin: 0 }}>领取名单（{claims.rows.length}）</h2><button className="btn small ghost" onClick={() => setClaims(null)}>关闭</button></div>
          {claims.rows.length === 0 ? <p className="muted">还没有人领取。</p> : (
            <ul className="list">{claims.rows.map((x) => <li key={x.login_name + x.created_at}><div>{x.display_name ?? x.login_name} <small className="muted">@{x.login_name}</small></div><small>{x.method === "code" ? "口令领取" : `工作人员发放 @${x.actor_login ?? ""}`} · {fmt(x.created_at)}</small></li>)}</ul>
          )}
        </section>
      )}
    </>
  );
}
