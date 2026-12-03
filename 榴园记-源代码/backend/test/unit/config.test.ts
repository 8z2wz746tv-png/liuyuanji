/**
 * AC01 的可执行版本。
 *
 * 验收原文：
 *   > 生产配置 dev 短信、缺密钥、API 指 localhost
 *   > → 启动/构建失败或明确关闭相应能力，无默认密码/万能验证码
 *
 * ⚠️ **不测"能不能启动"** —— 测的是"该拒绝的时候拒没拒"。
 *    一个全部用默认值兜底、永远能启动的配置模块，是把事故推迟到运行时。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ConfigError, parseConfig } from '../../src/config.ts'

/** 一份**合法**的生产配置。每个用例在它上面改一处，看会不会被拒 */
function prodEnv(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'production',
    PORT: '8080',
    DATABASE_URL: 'postgres://u:p@db.internal:5432/shiliu',
    APP_ORIGIN: 'https://app.example.com',
    ALLOWED_ORIGINS: 'https://app.example.com',
    JWT_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----x',
    JWT_PUBLIC_KEY: '-----BEGIN PUBLIC KEY-----y',
    JWT_ISSUER: 'shiliu',
    JWT_AUDIENCE: 'shiliu-app',
    REFRESH_REPLAY_KEY: 'r'.repeat(32),
    OTP_HMAC_KEY: 'o'.repeat(32),
    PHONE_ENCRYPTION_KEY: 'e'.repeat(32),
    PHONE_INDEX_KEY: 'i'.repeat(32),
    CURSOR_HMAC_KEY: 'c'.repeat(32),
    MEDIA_URL_KEY: 'm'.repeat(32),
    S3_ENDPOINT: 'https://s3.internal',
    S3_REGION: 'cn-north-1',
    S3_BUCKET: 'shiliu-media',
    S3_ACCESS_KEY: 'ak',
    S3_SECRET_KEY: 'sk',
    SMS_PROVIDER: 'aliyun',
    SMS_CREDENTIALS: '{"k":"v"}',
    BUILD_SHA: 'abc123',
    ...over,
  }
}

// 正向基线：下面每条都在这份配置上改一处。断言挂了 = 生产根本起不来
test('AC01 · 合法的生产配置能通过', () => {
  const c = parseConfig(prodEnv())
  assert.equal(c.isProduction, true)
  assert.equal(c.sms.provider, 'aliyun')
})

// 断言点名了 `SMS_PROVIDER`：挂了意味着生产会"发"出没人收到的验证码
test('AC01 · 生产配 dev 短信必须拒启动（不许发假短信）', () => {
  assert.throws(
    () => parseConfig(prodEnv({ SMS_PROVIDER: 'dev' })),
    (e: unknown) => {
      assert.ok(e instanceof ConfigError)
      assert.ok(e.problems.some((p) => p.key === 'SMS_PROVIDER'), '要指出是 SMS_PROVIDER 的问题')
      return true
    }
  )
})

// 五个安全密钥逐个拿掉：断言挂了 = 缺密钥时用默认值兜底，等于密钥公开
test('AC01 · 缺密钥不许有默认值顶上', () => {
  for (const key of ['OTP_HMAC_KEY', 'PHONE_ENCRYPTION_KEY', 'CURSOR_HMAC_KEY', 'REFRESH_REPLAY_KEY', 'MEDIA_URL_KEY']) {
    assert.throws(
      () => parseConfig(prodEnv({ [key]: undefined })),
      (e: unknown) => e instanceof ConfigError && e.problems.some((p) => p.key === key),
      `${key} 缺失时必须报它`
    )
  }
})

// 数据库/来源/对象存储四处指本机：断言挂了 = 生产连到构建机自己身上
test('AC01 · 生产不许指向 localhost', () => {
  for (const over of [
    { DATABASE_URL: 'postgres://u:p@localhost:5432/x' },
    { DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/x' },
    { APP_ORIGIN: 'http://localhost:4399' },
    { S3_ENDPOINT: 'http://127.0.0.1:9000' },
  ]) {
    assert.throws(
      () => parseConfig(prodEnv(over)),
      (e: unknown) => e instanceof ConfigError,
      `${JSON.stringify(over)} 必须被拒`
    )
  }
})

// http 会让 Secure cookie 发不出去：断言挂了 = 生产登录后立刻掉线
test('AC01 · 生产 APP_ORIGIN 必须 https（refresh cookie 是 Secure）', () => {
  assert.throws(
    () => parseConfig(prodEnv({ APP_ORIGIN: 'http://app.example.com' })),
    (e: unknown) => e instanceof ConfigError && e.problems.some((p) => p.key === 'APP_ORIGIN')
  )
})

// 断言挂了 = 任意网站都能带着 cookie 调接口
test('AC01 · CORS 白名单不许用 *', () => {
  assert.throws(
    () => parseConfig(prodEnv({ ALLOWED_ORIGINS: '*' })),
    (e: unknown) => e instanceof ConfigError && e.problems.some((p) => p.key === 'ALLOWED_ORIGINS')
  )
})

// 断言挂了 = 忘了设 NODE_ENV 就默认当开发跑，所有生产校验一起失效
test('AC01 · NODE_ENV 缺失不给默认值', () => {
  assert.throws(
    () => parseConfig(prodEnv({ NODE_ENV: undefined })),
    (e: unknown) => e instanceof ConfigError && e.problems.some((p) => p.key === 'NODE_ENV')
  )
})

// 只给 NODE_ENV 一项：断言挂了 = 报错只报第一条，运维要反复重启十几次
test('AC01 · 错一次报全部，不要改一个跑一次', () => {
  try {
    parseConfig({ NODE_ENV: 'production' })
    assert.fail('应该抛')
  } catch (e) {
    assert.ok(e instanceof ConfigError)
    assert.ok(e.problems.length >= 10, `一次报全：实际只报了 ${e.problems.length} 项`)
  }
})

// 开发能跑 dev 短信，但**不写也得拒**（不给默认值）；断言挂了 = 默认发假短信
test('开发环境允许 dev 短信，但必须显式写出来', () => {
  const c = parseConfig(prodEnv({ NODE_ENV: 'development', SMS_PROVIDER: 'dev', SMS_CREDENTIALS: undefined }))
  assert.equal(c.sms.provider, 'dev')
  // ⚠️ 不写 SMS_PROVIDER 也要拒 —— 不给默认值
  assert.throws(() => parseConfig(prodEnv({ NODE_ENV: 'development', SMS_PROVIDER: undefined })))
})

// 断言挂了 = 配了 aliyun 却没凭证也能启动，第一条短信才炸
test('选了真 provider 就必须给凭证', () => {
  assert.throws(
    () => parseConfig(prodEnv({ SMS_CREDENTIALS: undefined })),
    (e: unknown) => e instanceof ConfigError && e.problems.some((p) => p.key === 'SMS_CREDENTIALS')
  )
})

// 谜题在时序：`parseConfig` 放行、`checkKeys()` 才拒 —— 断言挂了 = 带病启动
test('AC01 · JWT 密钥格式不对 → 启动就拒（不是等第一个请求 500）', async () => {
  const { TokenService } = await import('../../src/modules/auth/token.ts')
  const { parseConfig } = await import('../../src/config.ts')
  const c = parseConfig(
    prodEnv({ JWT_PRIVATE_KEY: 'not-a-pem', JWT_PUBLIC_KEY: 'not-a-pem' })
  )
  const t = new TokenService(c)
  await assert.rejects(() => t.checkKeys(), /JWT 密钥不可用/)
})
