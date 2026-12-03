/**
 * 农事建议的守门。**实现搬到了 `@shiliu/contracts`**（共享包）。
 *
 * ⚠️ 为什么搬走：后端**也要**用它（服务端提交时再拦一次），
 *    而后端引不到前端的 `src/` —— 前端源码里相对 import 不带 `.ts` 后缀（Vite 认），
 *    Node 原生 ESM **不认**（实测 `ERR_MODULE_NOT_FOUND`）。
 *    `contracts` 那个包的 convention 是带 `.ts`、产物改写成 `.js`，两边都能用。
 *
 * ⚠️ 这里**只 re-export，不重新实现**：两份实现迟早会漂，
 *    而这条规则漂了就是"某个入口能发出危险内容"。
 */
// 消费方：pages/result 在渲染建议前用 findDosage 取可渲染的用量；
// 后端提交建议时用 lintAdvice 再拦一次（服务端也要拦，不能只靠前端）
export { findDosage, lintAdvice, type AdviceReviewState, type LintableAdvice } from '@shiliu/contracts'
