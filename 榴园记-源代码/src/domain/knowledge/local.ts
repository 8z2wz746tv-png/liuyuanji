/**
 * 内置的农事建议。**数据搬到了 `@shiliu/contracts`**（`knowledge/local.ts`）。
 *
 * ⚠️ 为什么搬走：后端**要拿它做种子**。发布是把"库里所有该发的建议"
 *    打成一份**整包**发出去的，所以库里首先得是这 17 条 ——
 *    不迁的话第一次发布等于把它们弄丢。
 * ⚠️ 这里**只 re-export**，调用方的 import 路径不用改。
 */
// 消费方：store/index.ts 用它初始化 store.kb.entries（验签过的包会整份替换它）；
// 后端 kb-seed.ts 拿同一份做库的种子
export { LOCAL_ADVICE } from '@shiliu/contracts'
