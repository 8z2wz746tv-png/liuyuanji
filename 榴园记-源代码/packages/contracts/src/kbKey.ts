/**
 * 知识库签名公钥（raw ed25519，base64）。
 *
 * ⚠️ **由 scripts/build-kb.mjs 自动写入，别手改**——手改之后端上验签会全部失败。
 * 公钥可以进仓库，私钥不行。
 */
/**
 * 知识库更新包验签用的 ed25519 公钥（raw 32 字节，base64）。
 * 端上 `src/domain/kbVerify.ts` 拿它验 `KbEnvelope.sig`；测试也会读它做自签自验。
 * @sideEffect 无：常量。私钥在 worker 的 `KB_SIGNING_KEY` 里，不进仓库
 */
export const KB_PUBLIC_KEY =
  'KX0La4VWaau2trlywHmZL/T2T7GiYilkzbWB9zK8fEQ='
