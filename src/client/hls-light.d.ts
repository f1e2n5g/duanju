// hls.js 精简版与完整版的 API 相同（只是少了 DRM、字幕、多音轨模块），沿用完整版类型
declare module "hls.js/light" {
  import Hls from "hls.js";
  export default Hls;
}
