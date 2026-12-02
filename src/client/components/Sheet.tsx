import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * 底部弹出面板：
 * - 挂到 body 上，不会被播放区（isolation 层叠）或底部导航遮住；
 * - 按住顶部把手或标题栏上拉 = 展开到接近全屏，下拉 = 收起 / 关闭；点把手也可切换展开。
 */
export function BottomSheet({ label, head, className = "", onClose, children }: { label: string; head: ReactNode; className?: string; onClose: () => void; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const [dy, setDy] = useState(0);
  const drag = useRef<{ y: number; id: number; moved: boolean } | null>(null);
  const draggedAt = useRef(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    drag.current = { y: e.clientY, id: e.pointerId, moved: false };
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const delta = e.clientY - d.y;
    // 移动超过 6px 才算拖动，避免吃掉标题栏里按钮的点击
    if (!d.moved && Math.abs(delta) > 6) {
      d.moved = true;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* 个别浏览器不支持捕获：仍可在把手区域内拖动 */
      }
    }
    if (d.moved) setDy(delta);
  };
  const up = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d || !d.moved) return;
    draggedAt.current = Date.now();
    const delta = e.clientY - d.y;
    setDy(0);
    if (delta < -40) setExpanded(true);
    else if (delta > 80) {
      if (expanded) setExpanded(false);
      else onClose();
    }
  };

  // 上拉时只跟手一小段（松手后展开），下拉时整块跟手
  const offset = dy > 0 ? dy : Math.max(dy, -40) / 2;
  return createPortal(
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        className={`sheet ${className} ${expanded ? "expanded" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        style={dy ? { transform: `translateY(${offset}px)`, transition: "none" } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-drag" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; setDy(0); }}>
          <button type="button" className="sheet-grip" aria-label={expanded ? "收起面板" : "展开面板"} onClick={() => Date.now() - draggedAt.current > 300 && setExpanded((x) => !x)} />
          {head}
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
