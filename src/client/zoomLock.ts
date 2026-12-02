/**
 * 锁定整页缩放（站主 2026-11-28）：网页里双指捏合、双击都不再放大整个画面，框架面板保持原样。
 * 只有照片查看器（.photo-viewer）自己处理缩放手势。
 * - viewport 的 user-scalable=no：Android Chrome / 微信 / QQ 浏览器遵守
 * - iOS Safari 不理会 user-scalable，用 gesture 事件与多指 touchmove 阻止
 * - CSS touch-action: manipulation（styles.css）挡住双击放大，不影响连点按钮
 */
export function installZoomLock() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (meta && !/user-scalable/.test(meta.content)) meta.content = `${meta.content}, maximum-scale=1, user-scalable=no`;

  const inViewer = (t: EventTarget | null) => t instanceof Element && !!t.closest(".photo-viewer");
  const block = (e: Event) => { if (!inViewer(e.target)) e.preventDefault(); };
  // iOS Safari 的捏合手势：查看器里也阻止浏览器自带缩放，由查看器用触点自行计算
  document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
  document.addEventListener("gesturechange", (e) => e.preventDefault(), { passive: false });
  document.addEventListener("touchmove", (e) => { if (e.touches.length > 1) { if (inViewer(e.target)) e.preventDefault(); else block(e); } }, { passive: false });
  // 电脑上 Ctrl + 滚轮 / 触控板捏合
  window.addEventListener("wheel", (e) => { if (e.ctrlKey) block(e); }, { passive: false });
}
