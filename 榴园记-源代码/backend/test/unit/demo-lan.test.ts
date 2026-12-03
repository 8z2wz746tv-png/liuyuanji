/**
 * 现场演示模式（`DEMO_LAN=1`）的边界。
 *
 * ⚠️ 这个开关放宽了两件事（http 来源、局域网网段来源），
 *    所以必须钉死：**它不许在生产生效**。
 *    只要有人把它带进生产，严格白名单就等于关掉了。
 *
 * ⚠️ 用 `parseConfig(env)` 而不是 `loadConfig()` ——
 *    后者从 `process.env` 读，用例之间会互相污染（实测：第一个用例
 *    留下的键让后面的全挂）。传参版本每个用例自带一份环境，干净。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseConfig } from '../../src/config.ts'

/** 一份**合法**的生产配置（跟 `config.test.ts` 同一套，改一处看会不会被拒） */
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

/** 开发环境的最小合法配置（现场用的就是这套 + DEMO_LAN=1） */
function devEnv(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'development',
    PORT: '18090',
    DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/shiliu',
    APP_ORIGIN: 'http://127.0.0.1:4399',
    ALLOWED_ORIGINS: 'http://127.0.0.1:4399',
    JWT_PRIVATE_KEY: 'k',
    JWT_PUBLIC_KEY: 'y',
    JWT_ISSUER: 'shiliu',
    JWT_AUDIENCE: 'shiliu-app',
    REFRESH_REPLAY_KEY: 'r'.repeat(32),
    OTP_HMAC_KEY: 'o'.repeat(32),
    PHONE_ENCRYPTION_KEY: 'e'.repeat(32),
    PHONE_INDEX_KEY: 'i'.repeat(32),
    CURSOR_HMAC_KEY: 'c'.repeat(32),
    MEDIA_URL_KEY: 'm'.repeat(32),
    MEDIA_STORAGE_DRIVER: 'local-fs',
    SMS_PROVIDER: 'dev',
    BUILD_SHA: 'dev',
    ...over,
  }
}

// 最重要的一条：断言挂了 = 现场开关能被带进生产，严格白名单等于关掉
test('DEMO_LAN=1 + NODE_ENV=production 必须被拒（不许关掉生产校验）', () => {
  assert.throws(
    () => parseConfig(prodEnv({ DEMO_LAN: '1' })),
    (e: Error) => {
      // ⚠️ 断言**点名了 DEMO_LAN**，不是别的配置碰巧也报错
      assert.match(e.message, /DEMO_LAN/, `报错要点名 DEMO_LAN，实际：${e.message.slice(0, 220)}`)
      return true
    }
  )
})

// 生产下 http 来源一律拒：断言挂了 = 明文来源能进 CORS 白名单
test('生产 + http 来源：没有 DEMO_LAN 时要拒（放宽只对现场生效）', () => {
  assert.throws(
    () => parseConfig(prodEnv({ ALLOWED_ORIGINS: 'http://192.168.1.5:4399' })),
    /http/,
    '生产不许有 http 来源'
  )
})

// 正向基线：现场那套配置得真的跑起来。断言挂了 = 演示当场起不了服务
test('开发 + DEMO_LAN=1 能通过，且 demoLan 为 true', () => {
  const c = parseConfig(devEnv({ DEMO_LAN: '1' }))
  assert.equal(c.demoLan, true)
  assert.equal(c.isProduction, false)
})

// 缺省必须关：断言挂了 = 忘了配变量就自动放宽，等于默认不安全
test('不写 DEMO_LAN 时 demoLan 是 false（不给默认开）', () => {
  assert.equal(parseConfig(devEnv()).demoLan, false)
})

// 六个常见写法全部算关：断言挂了 = 有人写 `DEMO_LAN=true` 就意外打开放宽
test('DEMO_LAN 只认 "1" —— "true"/"yes"/"on" 一律算关', () => {
  for (const v of ['true', 'yes', 'on', 'TRUE', '0', '']) {
    assert.equal(
      parseConfig(devEnv({ DEMO_LAN: v })).demoLan,
      false,
      `「${v}」不该被当成开（只认 "1"）`
    )
  }
})

// 跟上面那条是**刻意相反**的：`" 1 "` 算开。断言挂了 = `.env` 手写空格导致现场打不开
test('DEMO_LAN 前后空格容错（.env 里手写常带空格）', () => {
  // ⚠️ 跟上面那条区分开：`" 1 "` **算开**（会 trim），`"1 "` 同理。
  //    这是刻意的 —— `.env` 里 `DEMO_LAN = 1` 手滑加空格很常见，
  //    那种情况下"打不开"比"意外打开"更让人困惑（而且生产那条已经挡住了）。
  assert.equal(parseConfig(devEnv({ DEMO_LAN: ' 1 ' })).demoLan, true)
})
