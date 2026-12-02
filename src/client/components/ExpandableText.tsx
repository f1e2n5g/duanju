import { useLayoutEffect, useRef, useState, type ElementType } from "react";

/**
 * 多行简介：默认按 className 的 line-clamp 截断；文字确实被截断时显示「展开」，展开后可「收起」。
 * 点击文字或按钮都可切换；阻止冒泡，避免在视频流里点到暂停/切集。
 */
export function ExpandableText({ text, className, as = "div" }: { text: string; className: string; as?: ElementType }) {
  const ref = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const Tag = as;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setOverflow(el.scrollHeight - el.clientHeight > 2);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, open]);

  const toggle = (e: { stopPropagation(): void }) => {
    e.stopPropagation();
    if (overflow || open) setOpen((v) => !v);
  };

  return (
    <>
      <Tag
        ref={ref}
        className={`${className}${open ? " is-open" : ""}${overflow || open ? " is-expandable" : ""}`}
        onClick={toggle}
      >
        {text}
      </Tag>
      {(overflow || open) && (
        <button
          type="button"
          className="text-toggle"
          aria-expanded={open}
          onClick={toggle}
        >
          {open ? "收起" : "展开"}
        </button>
      )}
    </>
  );
}
