/**
 * 知识库签名公钥。**实现搬到了 `@shiliu/contracts`**（共享包）。
 *
 * ⚠️ 为什么共享：**发布方也要知道端上认哪把钥匙** —— worker 拿私钥签之前
 *    先比一下公钥，对不上就当场拒绝发布。只写在端上的话，
 * "发出去的包手机上全拒收"要到手机上才看得出来，而且端上只报一句
 * `bad_signature`，看不出是密钥配错了。
 *
 * ⚠️ 由 `scripts/build-kb.mjs` 写进 contracts，**别手改**。
 */
// 消费方：services/kb.ts 拉到知识库包后拿这把公钥验签，对不上就拒收整包。
// 生成方：scripts/build-kb.mjs 写进 contracts —— 本文件与 contracts 都不要手改。
export { KB_PUBLIC_KEY } from '@shiliu/contracts'
