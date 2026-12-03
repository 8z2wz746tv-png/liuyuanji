/**
 * 老 JS 引擎的补齐。（**必须在任何业务模块之前 import**，见 `main.ts` 第一行）
 *
 * ⚠️ 为什么需要：uni-app 的 **App 端**跑的是自带 V8，版本比浏览器旧，
 *    而依赖里用了 ES2022 的 `Object.hasOwn`（`@noble/hashes` 用它判断
 *    `__proto__` 这类键）。实测安卓 App 一启动就白屏，logcat 里是：
 *    `Uncaught TypeError: Object.hasOwn is not a function`
 *    —— 而 H5 端没事，所以只打 App 包时才暴露。
 *
 * ⚠️ 只补**语义完全等价**的：`HasOwnProperty(o, k)`，不做任何行为改动。
 */
/** 缺失时才补，已有的不覆盖 —— 免得盖掉引擎自带的实现 */
const O = Object as unknown as { hasOwn?: (o: object, k: PropertyKey) => boolean }
if (typeof O.hasOwn !== 'function') {
  O.hasOwn = function hasOwn(o: object, k: PropertyKey): boolean {
    return Object.prototype.hasOwnProperty.call(o, k)
  }
}
