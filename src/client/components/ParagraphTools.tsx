import { useEffect, useState } from "react";

type Mark = { quote: string };
type Selection = { index: number; quote: string; top: number; left: number };

export function ParagraphTools({ chapterId, onComment }: { chapterId: string; onComment: (index: number, quote: string) => void }) {
  const key = "wkkw-reader-marks:" + chapterId;
  const [marks, setMarks] = useState<Record<number, Mark>>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? "{}"); } catch { return {}; }
  });
  const [selected, setSelected] = useState<Selection | null>(null);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let hold: number | undefined;
    let x = 0;
    let y = 0;
    const cancel = () => window.clearTimeout(hold);
    const select = (paragraph: HTMLElement) => {
      const bounds = paragraph.getBoundingClientRect();
      setMessage("");
      setSelected({
        index: Number(paragraph.dataset.para),
        quote: paragraph.textContent?.trim() ?? "",
        top: Math.max(52, Math.min(bounds.top, window.innerHeight - 60)),
        left: Math.max(104, Math.min((bounds.left + bounds.right) / 2, window.innerWidth - 104)),
      });
    };
    const down = (event: PointerEvent) => {
      cancel();
      if (!(event.target instanceof Element)) return;
      if (event.target.closest(".reader-paragraph-actions, .reader-paragraph-note")) return;
      setSelected(null);
      const paragraph = event.target.closest<HTMLElement>(".reader-prose [data-para]");
      if (!paragraph) return;
      x = event.clientX;
      y = event.clientY;
      hold = window.setTimeout(() => select(paragraph), 450);
    };
    const move = (event: PointerEvent) => {
      if (Math.hypot(event.clientX - x, event.clientY - y) > 10) cancel();
    };
    const context = (event: MouseEvent) => {
      const paragraph = event.target instanceof Element
        ? event.target.closest<HTMLElement>(".reader-prose [data-para]") : null;
      if (!paragraph) return;
      event.preventDefault();
      cancel();
      select(paragraph);
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", cancel);
    document.addEventListener("pointercancel", cancel);
    document.addEventListener("contextmenu", context);
    return () => {
      cancel();
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", cancel);
      document.removeEventListener("pointercancel", cancel);
      document.removeEventListener("contextmenu", context);
    };
  }, []);

  const toggleMark = () => {
    if (!selected) return;
    const next = { ...marks };
    if (next[selected.index]?.quote === selected.quote) delete next[selected.index];
    else next[selected.index] = { quote: selected.quote };
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setMarks(next);
      setSelected(null);
    } catch { setMessage("本机储存失败"); }
  };
  const rules = Object.entries(marks)
    .map(([index]) => Number(index)).filter(Number.isSafeInteger)
    .map((index) => '.reader-prose [data-para="' + index + '"]')
    .join(",");
  return <>
    {rules && <style>{rules + "{text-decoration:underline;text-decoration-color:var(--rd-accent);text-underline-offset:.22em}"}</style>}
    {selected && (
      <div className="reader-paragraph-actions" role="group" aria-label="段落操作" style={{ top: selected.top, left: selected.left }}>
        <button type="button" onClick={() => void navigator.clipboard.writeText(selected.quote).then(() => setSelected(null)).catch(() => setMessage("复制失败"))}>复制</button>
        <button type="button" onClick={toggleMark}>{marks[selected.index]?.quote === selected.quote ? "取消划线" : "划线"}</button>
        <button type="button" onClick={() => { onComment(selected.index, selected.quote); setSelected(null); }}>写想法</button>
        {message && <small role="status">{message}</small>}
      </div>
    )}
  </>;
}
