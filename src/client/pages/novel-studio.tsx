import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { CSRF_HEADER, api, errorText, fieldErrors } from "../api";
import { useSession } from "../session";
import { EmailVerifyDialog, isEmailVerificationError, needsEmailVerification, type GatedAction } from "../components/EmailVerifyDialog";
import { NovelTxtImporter } from "../components/NovelTxtImporter";
import { prepareNovelCoverBytes } from "../novelPrefs";
import {
  NOVEL_CATEGORIES,
  NOVEL_CHAPTER_STATUS,
  NOVEL_PUB_STATUS,
  NOVEL_UPDATE_STATUS,
  countWords,
  formatWordCount,
  type NovelCategoryKey,
  type NovelChapterStatus,
  type NovelUpdateStatus,
} from "../../shared/novels";
import { NovelCover, type ChapterMeta, type NovelSummary } from "./novels";

interface ChapterEdit {
  id: string;
  chapter_no: number;
  title: string;
  body_text: string;
  author_note: string;
  status: string;
}

/** 会员小说创作中心列表 (/me/novels) */
export function MyNovelsPage() {
  const { me, site, loading } = useSession();
  const nav = useNavigate();
  const [novels, setNovels] = useState<NovelSummary[] | null>(null);
  const [seriesList, setSeriesList] = useState<Array<{ id: string; title: string }>>([]);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    title: "",
    author_pen_name: "",
    category: "sweet" as NovelCategoryKey,
    synopsis: "",
    tagsText: "",
    series_id: "",
  });
  const [err, setErr] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [gate, setGate] = useState<GatedAction | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!me) return;
    void api<NovelSummary[]>("GET", "/me/novels").then((r) => setNovels(r.data)).catch((e) => setErr(errorText(e)));
  }, [me]);

  useEffect(() => {
    load();
    if (me) {
      void api<{ series: Array<{ id: string; title: string }> }>("GET", "/home")
        .then((r) => setSeriesList(r.data.series))
        .catch(() => undefined);
    }
  }, [me, load]);

  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) {
    return (
      <div className="empty">
        <h2>小说创作中心</h2>
        <p className="muted">登录后即可创建同人小说、连载章节或导入 TXT / Word。</p>
        <Link className="btn primary" to="/login" state={{ from: "/me/novels" }}>登录</Link>
      </div>
    );
  }

  const fanEnabled = site?.features.novel_fan_publish !== "disabled" || !!me.staff;
  const needVerify = needsEmailVerification(site, me, "novel");

  async function createNovel(e: React.FormEvent) {
    e.preventDefault();
    if (needVerify) return setGate("novel");
    setErr(null);
    setFe({});
    setBusy(true);
    try {
      const tags = form.tagsText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 10);
      const r = await api<NovelSummary>("POST", "/me/novels", {
        title: form.title,
        author_pen_name: form.author_pen_name,
        category: form.category,
        synopsis: form.synopsis,
        tags,
        series_id: form.series_id || null,
        update_status: "ongoing",
        submit: false,
      });
      nav(`/me/novels/${r.data.id}`);
    } catch (e2) {
      if (isEmailVerificationError(e2)) setGate("novel");
      else {
        setFe(fieldErrors(e2));
        setErr(errorText(e2));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <Link to="/novels" className="muted back-link">‹ 返回小说书城</Link>
          <h1 style={{ margin: "4px 0 0" }}>我的小说</h1>
        </div>
        {fanEnabled && (
          <button
            className="btn primary"
            onClick={() => {
              if (needVerify) return setGate("novel");
              setCreating((c) => !c);
            }}
          >
            {creating ? "收起表单" : "+ 新建小说"}
          </button>
        )}
      </div>

      {!fanEnabled && <div className="alert warn">当前暂未开放会员新建同人小说。</div>}
      {needVerify && (
        <div className="alert warn">
          发布小说需要先完成邮箱验证。<Link to="/settings/account#email">去「账号设置」验证邮箱</Link>
        </div>
      )}

      {creating && fanEnabled && (
        <form className="card form" style={{ maxWidth: 640 }} onSubmit={(e) => void createNovel(e)}>
          <h2 style={{ margin: 0 }}>新建小说</h2>
          <div className="field">
            <label htmlFor="nv-title">书名（最多 60 字）</label>
            <input id="nv-title" maxLength={60} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required />
            {fe.title && <span className="err">{fe.title}</span>}
          </div>
          <div className="row">
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="nv-pen">笔名（留空使用账号昵称）</label>
              <input id="nv-pen" maxLength={40} value={form.author_pen_name} onChange={(e) => setForm({ ...form, author_pen_name: e.target.value })} />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="nv-cat">分类</label>
              <select id="nv-cat" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value as NovelCategoryKey })}>
                {NOVEL_CATEGORIES.map((c) => (
                  <option key={c.key} value={c.key}>{c.label}</option>
                ))}
              </select>
            </div>
          </div>
          {seriesList.length > 0 && (
            <div className="field">
              <label htmlFor="nv-ser">关联剧集（选填）</label>
              <select id="nv-ser" value={form.series_id} onChange={(e) => setForm({ ...form, series_id: e.target.value })}>
                <option value="">不关联特定剧集</option>
                {seriesList.map((s) => (
                  <option key={s.id} value={s.id}>{s.title}</option>
                ))}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="nv-tags">标签（用空格或逗号分隔，最多 10 个）</label>
            <input id="nv-tags" placeholder="例如：甜文 HE 校园" value={form.tagsText} onChange={(e) => setForm({ ...form, tagsText: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="nv-syn">作品简介</label>
            <textarea id="nv-syn" rows={4} maxLength={2000} value={form.synopsis} onChange={(e) => setForm({ ...form, synopsis: e.target.value })} />
          </div>
          {err && <div className="alert error" role="alert">{err}</div>}
          <button className="btn primary" disabled={busy}>{busy ? "正在创建…" : "创建并去写第一章"}</button>
        </form>
      )}

      {!novels ? (
        <p className="muted">正在加载…</p>
      ) : novels.length === 0 ? (
        <div className="empty">
          <h2>还没有创建小说</h2>
          <p className="muted">点击右上角「+ 新建小说」开始创作，支持手动写章或 TXT / Word 一键分章导入。</p>
        </div>
      ) : (
        <div className="novel-grid">
          {novels.map((n) => (
            <Link key={n.id} to={`/me/novels/${n.id}`} className="novel-card">
              <NovelCover novel={n} />
              <div className="novel-card-body">
                <div className="novel-card-title">
                  <span className="ellipsis">{n.title}</span>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <span className={`tag ${n.publication_status === "published" ? "accent" : n.publication_status === "rejected" || n.publication_status === "suspended" ? "warn" : ""}`}>
                    {NOVEL_PUB_STATUS[n.publication_status]}
                  </span>
                  {n.visibility === "owner_only" && <span className="tag warn">仅站长可见</span>}
                  <span className="tag">{NOVEL_UPDATE_STATUS[n.update_status]}</span>
                </div>
                {n.reject_reason && <small style={{ color: "var(--danger)" }}>退回原因：{n.reject_reason}</small>}
                <div className="novel-card-foot">
                  <span>{n.chapter_count} 章 · {formatWordCount(n.total_words)}</span>
                  <span>去管理 ›</span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}

      <EmailVerifyDialog action={gate} onClose={() => setGate(null)} />
    </div>
  );
}

/** 会员单本书籍工作台：信息编辑、封面上传、写章节、TXT / Word 批量导入 (/me/novels/:id) */
export function NovelEditorPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const { me, site, loading } = useSession();

  const [novel, setNovel] = useState<NovelSummary | null>(null);
  const [chapters, setChapters] = useState<ChapterMeta[]>([]);
  const [form, setForm] = useState({ title: "", author_pen_name: "", category: "sweet", update_status: "ongoing" as NovelUpdateStatus, synopsis: "", tagsText: "" });
  const [mode, setMode] = useState<"chapters" | "write" | "txt" | "info">("chapters");

  // 写章节表单
  const [editingChId, setEditingChId] = useState<string | null>(null);
  const [chNo, setChNo] = useState<string>("");
  const [chTitle, setChTitle] = useState("");
  const [chBody, setChBody] = useState("");
  const [chNote, setChNote] = useState("");

  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!id || !me) return;
    try {
      const r = await api<{ novel: NovelSummary; chapters: ChapterMeta[] }>("GET", `/me/novels/${id}/chapters`);
      setNovel(r.data.novel);
      setChapters(r.data.chapters);
      setForm({
        title: r.data.novel.title,
        author_pen_name: r.data.novel.author.pen_name,
        category: r.data.novel.category,
        update_status: r.data.novel.update_status,
        synopsis: r.data.novel.synopsis,
        tagsText: r.data.novel.tags.join(" "),
      });
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }, [id, me]);

  useEffect(() => {
    if (!loading) void load();
  }, [loading, load]);

  if (loading) return <p className="muted">正在加载…</p>;
  if (!me) return <div className="empty"><p>请先 <Link to="/login">登录</Link>。</p></div>;
  if (!novel) return <p className="muted">{msg?.text ?? "正在加载…"}</p>;

  const reviewModeText = site?.features.novel_review_mode === "post_moderation" ? "提交后立即公开发布" : "提交后需管理员审核通过才会公开";

  async function saveInfo(submit = false) {
    if (!novel) return;
    setBusy(true);
    setMsg(null);
    try {
      const tags = form.tagsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 10);
      await api("PATCH", `/me/novels/${novel.id}`, {
        title: form.title,
        author_pen_name: form.author_pen_name,
        category: form.category,
        update_status: form.update_status,
        synopsis: form.synopsis,
        tags,
        ...(submit ? { submit: true } : {}),
      });
      setMsg({ kind: "ok", text: submit ? "已提交！" : "书籍信息已保存" });
      await load();
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function uploadCover(file: File | undefined) {
    if (!file || !novel) return;
    setBusy(true);
    setMsg(null);
    try {
      const bytes = await prepareNovelCoverBytes(file);
      const res = await fetch(`/api/v1/me/novels/${novel.id}/cover`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream", [CSRF_HEADER]: "1" },
        body: bytes as unknown as BodyInit,
      });
      const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!res.ok) throw new Error(json?.error?.message ?? "封面上传失败");
      setMsg({ kind: "ok", text: "封面已更新" });
      await load();
    } catch (e) {
      setMsg({ kind: "error", text: e instanceof Error ? e.message : errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function startEditChapter(c: ChapterMeta) {
    if (!novel) return;
    try {
      const r = await api<ChapterEdit>("GET", `/me/novels/${novel.id}/chapters/${c.id}`);
      setEditingChId(r.data.id);
      setChNo(String(r.data.chapter_no));
      setChTitle(r.data.title);
      setChBody(r.data.body_text);
      setChNote(r.data.author_note);
      setMode("write");
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  function resetWriteForm() {
    setEditingChId(null);
    setChNo("");
    setChTitle("");
    setChBody("");
    setChNote("");
  }

  async function saveChapter(submit: boolean) {
    if (!novel) return;
    setBusy(true);
    setMsg(null);
    try {
      const payload: Record<string, unknown> = {
        title: chTitle,
        body_text: chBody,
        author_note: chNote,
        submit,
      };
      if (chNo.trim()) payload.chapter_no = Number(chNo);
      if (editingChId) {
        await api("PATCH", `/me/novels/${novel.id}/chapters/${editingChId}`, payload);
      } else {
        await api("POST", `/me/novels/${novel.id}/chapters`, payload);
      }
      resetWriteForm();
      setMode("chapters");
      setMsg({ kind: "ok", text: submit ? `章节已保存（${reviewModeText}）` : "草稿已保存" });
      await load();
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function deleteChapter(cid: string) {
    if (!novel || !confirm("确定删除这一章？删除后不可恢复。")) return;
    try {
      await api("DELETE", `/me/novels/${novel.id}/chapters/${cid}`);
      setMsg({ kind: "ok", text: "章节已删除" });
      await load();
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  async function withdrawNovel() {
    if (!novel || !confirm("确定撤回整本小说？撤回后读者将无法看到。")) return;
    try {
      await api("DELETE", `/me/novels/${novel.id}`);
      nav("/me/novels");
    } catch (e) {
      setMsg({ kind: "error", text: errorText(e) });
    }
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <Link to="/me/novels" className="muted back-link">‹ 返回我的小说</Link>
        <div className="row" style={{ gap: 8 }}>
          <Link to={`/novels/${novel.id}`} className="btn small">预览作品页 ↗</Link>
          {novel.publication_status !== "published" && chapters.length > 0 && (
            <button className="btn small primary" disabled={busy} onClick={() => void saveInfo(true)}>提交整本审核 / 发布</button>
          )}
        </div>
      </div>

      <section className="card row" style={{ justifyContent: "space-between" }}>
        <div className="row" style={{ gap: 14 }}>
          <div className="novel-cover-upload-preview">
            <NovelCover novel={novel} />
          </div>
          <div className="stack" style={{ gap: 6 }}>
            <h1 style={{ margin: 0, fontSize: 22 }}>{novel.title}</h1>
            <div className="row" style={{ gap: 6 }}>
              <span className={`tag ${novel.publication_status === "published" ? "accent" : "warn"}`}>
                {NOVEL_PUB_STATUS[novel.publication_status]}
              </span>
              {novel.visibility === "owner_only" && <span className="tag warn">仅站长可见</span>}
              <span className="tag">{chapters.length} 章 · {formatWordCount(novel.total_words)}</span>
            </div>
            {novel.reject_reason && <small style={{ color: "var(--danger)" }}>未通过原因：{novel.reject_reason}</small>}
            <label className="btn small" style={{ alignSelf: "flex-start" }}>
              更换封面
              <input
                type="file"
                accept="image/*"
                style={{ display: "none" }}
                onChange={(e) => {
                  void uploadCover(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
        </div>
      </section>

      <div className="row admin-tabs">
        <button className={`btn small ${mode === "chapters" ? "primary" : ""}`} onClick={() => setMode("chapters")}>章节目录 ({chapters.length})</button>
        <button
          className={`btn small ${mode === "write" ? "primary" : ""}`}
          onClick={() => {
            if (!editingChId) resetWriteForm();
            setMode("write");
          }}
        >
          {editingChId ? "正在编辑章节" : "+ 写新章节"}
        </button>
        <button className={`btn small ${mode === "txt" ? "primary" : ""}`} onClick={() => setMode("txt")}>TXT / Word 批量导入</button>
        <button className={`btn small ${mode === "info" ? "primary" : ""}`} onClick={() => setMode("info")}>作品设置</button>
      </div>

      {msg && (
        <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>
          {msg.text}
        </div>
      )}

      {mode === "chapters" && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>章节列表</h2>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn small primary" onClick={() => { resetWriteForm(); setMode("write"); }}>+ 写新章节</button>
              <button className="btn small" onClick={() => setMode("txt")}>导入 TXT / Word</button>
            </div>
          </div>
          {chapters.length === 0 ? (
            <p className="muted">还没有任何章节，点击「+ 写新章节」或「TXT / Word 批量导入」开始。</p>
          ) : (
            <ul className="list">
              {chapters.map((c) => (
                <li key={c.id} style={{ flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0, flex: "1 1 220px" }}>
                    <b>第 {c.chapter_no} 章 · {c.title}</b>
                    <div className="row" style={{ gap: 6, marginTop: 4 }}>
                      <span className={`tag ${c.status === "published" ? "accent" : c.status === "rejected" || c.status === "hidden" ? "warn" : ""}`}>
                        {NOVEL_CHAPTER_STATUS[c.status as NovelChapterStatus] ?? c.status}
                      </span>
                      <small className="muted">{formatWordCount(c.word_count)}</small>
                      {c.reject_reason && <small style={{ color: "var(--danger)" }}>原因：{c.reject_reason}</small>}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <Link className="btn small ghost" to={`/novels/${novel.id}/read/${c.chapter_no}`}>预览</Link>
                    <button className="btn small" onClick={() => void startEditChapter(c)}>编辑</button>
                    <button className="btn small ghost danger" onClick={() => void deleteChapter(c.id)}>删除</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {mode === "write" && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>{editingChId ? "编辑章节" : "撰写新章节"}</h2>
            <small className="muted">当前字数：{formatWordCount(countWords(chBody))}</small>
          </div>
          <div className="row">
            <div className="field" style={{ width: 130 }}>
              <label htmlFor="ch-no">章节号（选填）</label>
              <input id="ch-no" type="number" min={1} placeholder="自动顺延" value={chNo} onChange={(e) => setChNo(e.target.value)} />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="ch-title">章节标题</label>
              <input id="ch-title" maxLength={80} placeholder="例如：初遇" value={chTitle} onChange={(e) => setChTitle(e.target.value)} />
            </div>
          </div>
          <div className="field">
            <label htmlFor="ch-body">正文内容（单章最多 80,000 字）</label>
            <textarea
              id="ch-body"
              rows={16}
              maxLength={80000}
              placeholder="在这里输入或粘贴章节正文，换行会自动分段…"
              value={chBody}
              onChange={(e) => setChBody(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="ch-note">作者的话（选填，显示在章节末尾）</label>
            <textarea id="ch-note" rows={2} maxLength={500} value={chNote} onChange={(e) => setChNote(e.target.value)} />
          </div>
          <small className="muted">{reviewModeText}</small>
          <div className="row">
            <button className="btn primary" disabled={busy || !chTitle.trim() || !chBody.trim()} onClick={() => void saveChapter(true)}>
              {busy ? "正在提交…" : "发布 / 提交章节"}
            </button>
            <button className="btn" disabled={busy || !chTitle.trim() || !chBody.trim()} onClick={() => void saveChapter(false)}>
              保存草稿
            </button>
            {editingChId && (
              <button className="btn ghost" onClick={() => { resetWriteForm(); setMode("chapters"); }}>
                取消编辑
              </button>
            )}
          </div>
        </section>
      )}

      {mode === "txt" && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>TXT / Word 自动分章批量导入</h2>
          <p className="muted" style={{ margin: 0 }}>
            上传整本或部分小说 TXT / Word 文档，系统自动识别章节标题并允许批量预览改名，一键导入多章（{reviewModeText}）。
          </p>
          <NovelTxtImporter
            endpoint={`/me/novels/${novel.id}/chapters/batch`}
            submitLabel="导入后直接提交 / 发布"
            onDone={() => {
              setMode("chapters");
              void load();
            }}
          />
        </section>
      )}

      {mode === "info" && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>修改作品信息</h2>
          <div className="field">
            <label htmlFor="ed-title">书名</label>
            <input id="ed-title" maxLength={60} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </div>
          <div className="row">
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="ed-pen">笔名</label>
              <input id="ed-pen" maxLength={40} value={form.author_pen_name} onChange={(e) => setForm({ ...form, author_pen_name: e.target.value })} />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="ed-cat">分类</label>
              <select id="ed-cat" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {NOVEL_CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor="ed-st">连载状态</label>
              <select id="ed-st" value={form.update_status} onChange={(e) => setForm({ ...form, update_status: e.target.value as NovelUpdateStatus })}>
                <option value="ongoing">连载中</option>
                <option value="completed">已完结</option>
                <option value="paused">暂停更新</option>
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="ed-tags">标签（空格或逗号分隔）</label>
            <input id="ed-tags" value={form.tagsText} onChange={(e) => setForm({ ...form, tagsText: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="ed-syn">简介</label>
            <textarea id="ed-syn" rows={4} maxLength={2000} value={form.synopsis} onChange={(e) => setForm({ ...form, synopsis: e.target.value })} />
          </div>
          {novel && site?.features.ai_continue === "available" && (
            <label className="checks">
              <label>
                <input
                  type="checkbox"
                  checked={novel.ai_continue_enabled !== false}
                  onChange={async (e) => {
                    const enabled = e.target.checked;
                    try {
                      await api("PUT", `/me/novels/${novel.id}/ai-continue`, { enabled });
                      setNovel({ ...novel, ai_continue_enabled: enabled });
                      setMsg({ kind: "ok", text: enabled ? "已允许读者用 AI 续写本作" : "已关闭本作的 AI 续写" });
                    } catch (err) { setMsg({ kind: "error", text: errorText(err) }); }
                  }}
                />
                允许读者用 AI 续写本作（续写内容只有读者自己看得到，不会公开）
              </label>
            </label>
          )}
          <div className="row" style={{ justifyContent: "space-between" }}>
            <button className="btn primary" disabled={busy} onClick={() => void saveInfo(false)}>保存修改</button>
            <button className="btn danger ghost" onClick={() => void withdrawNovel()}>撤回整本小说</button>
          </div>
        </section>
      )}
    </div>
  );
}
