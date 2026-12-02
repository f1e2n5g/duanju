/** Vite `?raw` 导入：把文本文件内容当字符串打包进 Worker */
declare module "*.txt?raw" {
  const text: string;
  export default text;
}
