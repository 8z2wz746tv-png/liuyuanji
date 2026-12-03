/** 测试用配置。**显式钉住每一项**，不依赖开发者的 .env（规格 §七：测试不许依赖环境） */
import { generateKeyPairSync } from 'node:crypto'

import { parseConfig, type AppConfig } from '../src/config.ts'

/**
 * ⚠️ **测试也必须用真的 Ed25519 密钥**。
 *    我第一版填的是 `JWT_PRIVATE_KEY: 'k'` —— 看起来"就是个占位"，
 *    但 TokenService 会拿它去 importPKCS8，**请求时才炸**。
 *    假密钥测不出密钥相关的问题，还会把 500 伪装成"业务逻辑有 bug"。
 */
function devKeys(): { priv: string; pub: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

/**
 * 生成一份测试用配置：每一项都显式给出，不读开发者本机的 .env。
 *
 * @param over 按**环境变量名**覆盖默认值（如 JWT_ISSUER、PORT、SMS_PROVIDER）；
 *   它最后展开，所以同名键一定盖掉默认值 —— 用例要改哪一项就只传那一项
 * @returns 解析好的 AppConfig，可直接传给 buildApp({ config, pool, sms, db })
 * @sideEffect 每次调用都**新生成一对 Ed25519 密钥**（走 devKeys）——
 *   需要"同一对密钥"的用例（签发方/校验方各建一个 TokenService）
 *   必须自己传 JWT_PRIVATE_KEY / JWT_PUBLIC_KEY，见 token.test.ts
 */
export function testConfig(over: Record<string, string | undefined> = {}): AppConfig {
  const keys = devKeys()
  return parseConfig({
    NODE_ENV: 'test',
    // ⚠️ 用真端口不用 0：inject 不需要监听，而配置校验会把 0 判成非法
    //    （实测报「PORT：要 1-65535 的整数」）—— 那是**对的**，不该为了测试放宽
    PORT: '18099',
    DATABASE_URL: 'postgres://u:p@db.invalid:5432/x',
    APP_ORIGIN: 'http://127.0.0.1:4399',
    ALLOWED_ORIGINS: 'http://127.0.0.1:4399,http://127.0.0.1:4400',
    JWT_PRIVATE_KEY: keys.priv,
    JWT_PUBLIC_KEY: keys.pub,
    JWT_ISSUER: 'i',
    JWT_AUDIENCE: 'a',
    REFRESH_REPLAY_KEY: 'r',
    OTP_HMAC_KEY: 'o',
    PHONE_ENCRYPTION_KEY: 'e',
    PHONE_INDEX_KEY: 'p',
    MEDIA_STORAGE_DRIVER: 'local-fs',
    CURSOR_HMAC_KEY: 'c',
    MEDIA_URL_KEY: 'm',
    S3_ENDPOINT: 'http://127.0.0.1:59000',
    S3_REGION: 'r',
    S3_BUCKET: 'b',
    S3_ACCESS_KEY: 'ak',
    S3_SECRET_KEY: 'sk',
    SMS_PROVIDER: 'dev',
    BUILD_SHA: 'test-sha',
    ...over,
  })
}
