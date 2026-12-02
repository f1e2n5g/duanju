import { useState } from "react";
import { CSRF_HEADER, errorText } from "../api";
import { formatWordCount, parseNovelTxt, splitLongChapterText, type ParsedChapter } from "../../shared/novels";
import { decodeTxtFile } from "../novelPrefs";

interface Item extends ParsedChapter {
  selected: boolean;
}

/** 共用 TXT / Word 智能分章批量导入组件（创作中心与后台共用） */
export function NovelTxtImporter({
  endpoint,
  submitLabel = "立即提交 / 发布",
  onDone,
}: {
  endpoint: string;
  submitLabel?: string;
  onDone: (imported: number) => void;
}) {
  const [rawText, setRawText] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [submitNow, setSubmitNow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function onPickFile(file: File | undefined) {
    if (!file) return;
    setMsg(null);
    try {
      const text = await decodeTxtFile(file);
      setRawText(text);
      const parsed = parseNovelTxt(text);
      if (parsed.length === 0) {
        setItems([]);
        setMsg({ kind: "error", text: "未能从文件中读取到有效正文内容" });
        return;
      }
      setItems(parsed.map((p) => ({ ...p, selected: true })));
    } catch (e) {
      setRawText("");
      setItems([]);
      setMsg({ kind: "error", text: e instanceof Error ? e.message : errorText(e) });
    }
  }

  function autoSplitBySize() {
    if (!rawText) return;
    const chunks = splitLongChapterText(rawText, 3000);
    setItems(chunks.map((c) => ({ ...c, selected: true })));
  }

  async function importAll() {
    const picked = items.filter((x) => x.selected && x.title.trim() && x.body_text.trim());
    if (picked.length === 0) return;
    setBusy(true);
    setMsg(null);
    setProgress({ done: 0, total: picked.length });

    try {
      // 按单批 <= 25 章且正文总字符 <= 280,000 分批上传，避免超出请求体上限
      let i = 0;
      let totalDone = 0;
      while (i < picked.length) {
        const batch: Array<{ title: string; body_text: string; author_note: string }> = [];
        let chars = 0;
        while (i < picked.length && batch.length < 25) {
          const ch = picked[i]!;
          const body = ch.body_text.slice(0, 79000);
          if (batch.length > 0 && chars + body.length > 280_000) break;
          batch.push({ title: ch.title.trim().slice(0, 80), body_text: body, author_note: "" });
          chars += body.length;
          i++;
        }
        const res = await fetch(`/api/v1${endpoint}`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json", [CSRF_HEADER]: "1" },
          body: JSON.stringify({ chapters: batch, submit: submitNow }),
        });
        const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        if (!res.ok) throw new Error(json?.error?.message ?? `导入失败 (${res.status})`);
        totalDone += batch.length;
        setProgress({ done: totalDone, total: picked.length });
      }
      setItems([]);
      setRawText("");
      setMsg({ kind: "ok", text: `成功导入 ${totalDone} 章` });
      onDone(totalDone);
    } catch (e) {
      setMsg({ kind: "error", text: e instanceof Error ? e.message : errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  const selectedCount = items.filter((x) => x.selected).length;
  const totalWords = items.filter((x) => x.selected).reduce((s, x) => s + x.word_count, 0);

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <label className="btn small">
          选择 TXT / Word 文件
          <input
            type="file"
            accept=".txt,.docx,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            style={{ display: "none" }}
            disabled={busy}
            onChange={(e) => {
              void onPickFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </label>
        <small className="muted">支持 UTF-8 与常见 GBK/GB18030 中文 TXT 和 Word（.docx）正文，自动识别「第X章 / 序章 / 番外」</small>
      </div>

      {items.length === 1 && items[0]!.word_count > 4000 && (
        <div className="alert warn row" style={{ justifyContent: "space-between" }}>
          <span>未检测到明显章节标题（当前 1 篇共 {formatWordCount(items[0]!.word_count)}）</span>
          <button type="button" className="btn small" onClick={autoSplitBySize}>按约 3000 字自动分章</button>
        </div>
      )}

      {items.length > 0 && (
        <>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <small>
              识别到 <b>{items.length}</b> 章 · 已选 <b>{selectedCount}</b> 章（{formatWordCount(totalWords)}）
            </small>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => setItems((xs) => xs.map((x) => ({ ...x, selected: true })))}
              >
                全选
              </button>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => setItems((xs) => xs.map((x) => ({ ...x, selected: false })))}
              >
                全不选
              </button>
            </div>
          </div>

          <div className="novel-txt-preview">
            {items.map((it, idx) => (
              <div key={idx} className="novel-txt-row">
                <input
                  type="checkbox"
                  checked={it.selected}
                  onChange={(e) =>
                    setItems((xs) => xs.map((x, j) => (j === idx ? { ...x, selected: e.target.checked } : x)))
                  }
                />
                <input
                  type="text"
                  value={it.title}
                  maxLength={80}
                  onChange={(e) =>
                    setItems((xs) => xs.map((x, j) => (j === idx ? { ...x, title: e.target.value } : x)))
                  }
                />
                <small className="muted">{formatWordCount(it.word_count)}</small>
              </div>
            ))}
          </div>

          <label className="checks">
            <label>
              <input type="checkbox" checked={submitNow} onChange={(e) => setSubmitNow(e.target.checked)} />
              {submitLabel}
            </label>
          </label>

          <button type="button" className="btn primary" disabled={busy || selectedCount === 0} onClick={() => void importAll()}>
            {busy && progress ? `正在导入 ${progress.done}/${progress.total} 章…` : `导入选中的 ${selectedCount} 章`}
          </button>
        </>
      )}

      {msg && (
        <div className={`alert ${msg.kind}`} role="status" onClick={() => setMsg(null)}>
          {msg.text}
        </div>
      )}
    </div>
  );
}
