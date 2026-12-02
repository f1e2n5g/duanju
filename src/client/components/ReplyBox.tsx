import { useEffect, useRef, useState } from "react";

/**
 * 就地回复框：点「回复」后直接展开在那条评论正下方（引用原文、自动聚焦、只滚动到刚好看得见），
 * 不用滑到列表最底下的输入框。短剧、贴吧、小说、播客的评论区共用。
 */
export function ReplyBox({ name, quote, placeholder, onSend, onCancel }: {
  name: string;
  quote: string;
  placeholder?: string;
  onSend: (text: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    ta.current?.focus({ preventScroll: true });
  }, []);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try { if (await onSend(text.trim())) setText(""); } finally { setBusy(false); }
  };
  return (
    <div className="cm-replybox" ref={box} role="group" aria-label={`回复 ${name}`}>
      <div className="cm-replybox-quote">
        <b>回复 @{name}</b>
        <span className="ellipsis">{quote}</span>
        <button type="button" className="cm-replybox-x" onClick={onCancel} aria-label="取消回复">×</button>
      </div>
      <textarea ref={ta} rows={2} maxLength={500} value={text} placeholder={placeholder ?? `回复 ${name}…`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
        }} />
      <div className="cm-replybox-foot">
        <small className="muted">{text.length}/500 · Enter 发送</small>
        <button type="button" className="btn small ghost" onClick={onCancel}>取消</button>
        <button type="button" className="btn small primary" disabled={!text.trim() || busy} onClick={() => void send()}>{busy ? "发送中…" : "回复"}</button>
      </div>
    </div>
  );
}
