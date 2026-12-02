import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, ApiError, CSRF_HEADER, errorText } from "../../api";
import { useSession } from "../../session";
import { useReauth } from "./Reauth";
import { Note, type NoteMsg } from "../../components/Autosave";

interface Setting { key: string; label: string; group: string; type: string; values?: string[]; min?: number; max?: number; value: unknown; version: number; editable: boolean; owner_only: boolean; updated_at: string | null }
const ENUM_LABEL: Record<string, string> = { invite_only: "仅限邀请（后台逐个邀请）", invite_code: "邀请码注册（有次数限制）", invite_link: "邀请链接注册（有次数限制）", open: "开放注册（无需验证）", email_verified: "邮箱验证注册", pre_moderation: "先审后发", post_moderation: "先发后审（可事后隐藏）", allow_all: "全部放行（可被 AI 搜索引用，也可能被拿去训练）", allow_search_only: "只放 AI 搜索引用，挡训练抓取", block_all: "全部挡掉（只留传统搜索引擎）", "deepseek-flash": "DeepSeek Flash（推荐，便宜快速）", "deepseek-v4-pro": "DeepSeek V4 Pro（文笔较好，较贵）" };
const METRIC: Record<string, string> = { views: "观看", likes: "点赞", comments: "评论", shares: "分享", follows: "带来追剧" };

function Editor({ s, onSave }: { s: Setting; onSave: (v: unknown) => void }) {
  const [v, setV] = useState<unknown>(s.value);
  useEffect(() => setV(s.value), [s.value]);
  const dis = !s.editable;
  if (s.type === "boolean") return <button className={`btn small ${s.value ? "primary" : ""}`} disabled={dis} onClick={() => onSave(!s.value)}>{s.value ? "已开启" : "已关闭"}</button>;
  if (s.type === "enum") {
    return (
      <div className="stack" style={{ gap: 4 }}>
        <select value={String(s.value)} disabled={dis} onChange={(e) => onSave(e.target.value)} style={{ maxWidth: 260 }}>{s.values!.map((x) => <option key={x} value={x}>{ENUM_LABEL[x] ?? x}</option>)}</select>
        {s.key === "site.registration_mode" && (s.value === "invite_code" || s.value === "invite_link") && <small>到 <Link to="/admin/invites">邀请注册</Link> 生成{s.value === "invite_code" ? "邀请码" : "邀请链接"}。</small>}
      </div>
    );
  }
  if (s.type === "string" || s.type === "int") {
    return (
      <div className="row" style={{ flexWrap: "nowrap" }}>
        <input aria-label={s.label} type={s.type === "int" ? "number" : "text"} min={s.min} max={s.max} value={String(v ?? "")} maxLength={s.max ?? 80} disabled={dis} onChange={(e) => setV(s.type === "int" ? Number(e.target.value) : e.target.value)} style={{ maxWidth: s.type === "int" ? 100 : 260 }} />
        <button className="btn small" disabled={dis || v === s.value} onClick={() => onSave(v)}>保存</button>
      </div>
    );
  }
  if (s.type === "weights") {
    const w = v as Record<string, number>;
    return (
      <div className="stack" style={{ gap: 6 }}>
        <div className="row">{Object.keys(METRIC).map((k) => <label key={k} className="row small-field" style={{ gap: 4 }}>{METRIC[k]}×<input type="number" min={0} max={1000} step={0.5} value={w[k] ?? 0} disabled={dis} onChange={(e) => setV({ ...w, [k]: Number(e.target.value) })} style={{ width: 70, minHeight: 34 }} /></label>)}</div>
        <button className="btn small" disabled={dis || JSON.stringify(v) === JSON.stringify(s.value)} onClick={() => onSave(v)}>保存权重</button>
      </div>
    );
  }
  if (s.type === "tiers") {
    const tiers = v as Array<{ score: number; points: number }>;
    const set = (i: number, k: "score" | "points", n: number) => setV(tiers.map((t, j) => (j === i ? { ...t, [k]: n } : t)));
    return (
      <div className="stack" style={{ gap: 6 }}>
        {tiers.map((t, i) => (
          <div key={i} className="row small-field">第 {i + 1} 档：热度 ≥ <input type="number" min={1} value={t.score} disabled={dis} onChange={(e) => set(i, "score", Number(e.target.value))} style={{ width: 90, minHeight: 34 }} /> 奖励 <input type="number" min={1} max={10000} value={t.points} disabled={dis} onChange={(e) => set(i, "points", Number(e.target.value))} style={{ width: 80, minHeight: 34 }} /> 积分
            <button className="btn small ghost" disabled={dis} onClick={() => setV(tiers.filter((_, j) => j !== i))}>删除</button>
          </div>
        ))}
        <div className="row">
          <button className="btn small ghost" disabled={dis || tiers.length >= 10} onClick={() => setV([...tiers, { score: (tiers[tiers.length - 1]?.score ?? 0) * 2 || 100, points: 50 }])}>新增档位</button>
          <button className="btn small" disabled={dis || JSON.stringify(v) === JSON.stringify(s.value)} onClick={() => onSave(v)}>保存档位</button>
        </div>
        <small>分数须逐档递增。修改档位后，已达到的旧档位不会重复奖励。</small>
      </div>
    );
  }
  return null;
}

/** 打赏支持：公众号二维码（上传替换 / 恢复内置图），仅站主可改 */
function TipQrEditor({ editable }: { editable: boolean }) {
  const reauth = useReauth();
  const { site, refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<NoteMsg>(null);
  const tip = site?.tip;
  if (!tip) return null;
  const upload = async (file: File) => {
    setBusy(true); setMsg(null);
    try {
      await reauth(async () => {
        const res = await fetch("/api/v1/admin/tip/qr", { method: "PUT", body: file, credentials: "same-origin", headers: { "Content-Type": "application/octet-stream", Accept: "application/json", [CSRF_HEADER]: "1" } });
        const j = await res.json().catch(() => null);
        if (!res.ok) throw new ApiError(j?.error?.code ?? "INTERNAL_ERROR", j?.error?.message ?? "上传失败", res.status, j?.error?.details);
      });
      await refresh();
      setMsg({ kind: "ok", text: "二维码已更新，前台立即生效" });
    } catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  };
  const reset = async () => {
    if (!confirm("恢复成内置的二维码？")) return;
    setBusy(true); setMsg(null);
    try { await reauth(() => api("DELETE", "/admin/tip/qr")); await refresh(); setMsg({ kind: "ok", text: "已恢复内置二维码" }); }
    catch (e) { setMsg({ kind: "error", text: errorText(e) }); } finally { setBusy(false); }
  };
  return (
    <li style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
      <div style={{ flex: "1 1 260px" }}>
        <div>公众号二维码<span className="tag" style={{ marginLeft: 6 }}>仅站主</span></div>
        <small>{tip.qr_custom ? "使用后台上传的二维码" : "使用内置二维码"} · PNG / JPG / WebP，2 MB 以内。播放页按钮、首页横幅、「我的」菜单点开都显示这张。</small>
      </div>
      <div className="stack" style={{ gap: 6, alignItems: "flex-start" }}>
        <img src={tip.qr_url} alt="当前打赏二维码" width={120} height={120} style={{ background: "#fff", borderRadius: 8, padding: 4 }} />
        <div className="row">
          <label className={`btn small ${busy || !editable ? "disabled" : ""}`}>
            {busy ? "处理中…" : "上传新二维码"}
            <input type="file" accept="image/png,image/jpeg,image/webp" hidden disabled={busy || !editable} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void upload(f); }} />
          </label>
          {tip.qr_custom && <button className="btn small ghost" disabled={busy || !editable} onClick={() => void reset()}>恢复内置</button>}
        </div>
        <Note msg={msg} onClose={() => setMsg(null)} />
      </div>
    </li>
  );
}

export function AdminSettings() {
  const reauth = useReauth();
  const { refresh } = useSession();
  const [rows, setRows] = useState<Setting[] | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  // 每项设置的提示显示在该项旁边
  const [notes, setNotes] = useState<Record<string, NoteMsg>>({});
  const note = (key: string, m: NoteMsg) => setNotes((n) => ({ ...n, [key]: m }));
  const load = useCallback(async () => {
    try { setRows((await api<Setting[]>("GET", "/admin/settings")).data); } catch (e) { setMsg({ kind: "error", text: errorText(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function save(s: Setting, value: unknown) {
    const reason = s.owner_only ? prompt("修改原因（写入审计）：", "运营调整") : "后台修改";
    if (!reason) return;
    note(s.key, null);
    try {
      await reauth(() => api("PATCH", `/admin/settings/${s.key}`, { value, expected_version: s.version, reason }));
      note(s.key, { kind: "ok", text: "已保存并立即生效" });
      await load();
      await refresh();
    } catch (e) { note(s.key, { kind: "error", text: errorText(e) }); }
  }

  if (!rows) return <p className="muted">{msg?.text ?? "正在加载…"}</p>;
  const groups = [...new Set(rows.map((r) => r.group))];
  return (
    <div className="stack">
      <h1>站点设置</h1>
      <p className="muted">修改立即生效并留下历史与审计记录。“公开观看”开启后，未登录访客可以刷剧并观看观看范围为“公开”的集数；点赞、评论、追剧、投稿需登录。</p>
      {msg && <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>{msg.text}</div>}
      {groups.map((g) => (
        <section className="card" key={g}>
          <h2>{g}</h2>
          <ul className="list">
            {rows.filter((r) => r.group === g).map((s) => (
              <li key={s.key} style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 260px" }}>
                  <div>{s.label}{s.owner_only && <span className="tag" style={{ marginLeft: 6 }}>仅站主</span>}</div>
                  {s.updated_at && <small>上次修改 {new Date(s.updated_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}</small>}
                </div>
                <div className="stack" style={{ gap: 6, alignItems: "flex-start" }}>
                  <Editor s={s} onSave={(v) => save(s, v)} />
                  <Note msg={notes[s.key] ?? null} onClose={() => note(s.key, null)} />
                </div>
              </li>
            ))}
            {g === "打赏支持" && <TipQrEditor editable={rows.some((r) => r.key === "tip.enabled" && r.editable)} />}
          </ul>
        </section>
      ))}
    </div>
  );
}
