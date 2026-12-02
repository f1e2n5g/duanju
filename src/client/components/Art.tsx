/**
 * 同人风插图：两位主角头像（武＝蓝框，凯＝珊瑚框）与分镜底图。
 * 素材由影片截帧生成，放在 public/art/；缺图时图片自动隐藏，不影响页面。
 */
const hide = (e: React.SyntheticEvent<HTMLImageElement>) => { e.currentTarget.style.visibility = "hidden"; };

/** 王武 × 赵凯 Q 版大头贴（ChatGPT 生成的贴纸总表切图，透明底 192px） */
export type StickerName = "nav-home" | "nav-discover" | "nav-following" | "nav-community" | "nav-me" | "feat-weekly" | "feat-polls" | "feat-novels" | "feat-podcasts"
  | "act-like" | "act-comment" | "act-follow" | "act-episodes" | "act-landscape" | "act-share" | "act-danmaku" | "act-tip" | "empty";
export const sticker = (name: StickerName) => `/art/stickers/${name}.webp`;

export function Sticker({ name, className = "" }: { name: StickerName; className?: string }) {
  return <img className={`sticker ${className}`} src={sticker(name)} alt="" aria-hidden="true" decoding="async" draggable={false} />;
}

export const BOARD_COUNT = 12;
const boards = Array.from({ length: BOARD_COUNT }, (_, i) => `/art/board-${String(i + 1).padStart(2, "0")}.webp`);

/** 整页背景：倾斜的分镜胶片墙 + 中央暗角 */
export function Storyboard() {
  return (
    <>
      <div className="storyboard" aria-hidden="true">
        {[...boards, ...boards.slice(6), ...boards.slice(0, 6)].map((src, i) => <img key={i} src={src} alt="" loading="lazy" decoding="async" onError={hide} />)}
      </div>
      <div className="storyboard-fade" aria-hidden="true" />
    </>
  );
}
