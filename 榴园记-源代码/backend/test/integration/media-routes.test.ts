/**
 * 媒体 HTTP 路由端到端。
 * ⚠️ 本地存储模式下没有真的预签名 URL，所以走服务端直传 `/media/:id/content` ——
 *    这条路径**只在该模式开放**，S3 模式下返回 404。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { LightMyRequestResponse } from 'fastify'
import { Pool } from 'pg'

import { buildApp } from '../../src/app.ts'
import { DevSmsProvider } from '../../src/modules/auth/sms.ts'
import { sha256Hex } from '../../src/modules/media/storage.ts'
import { testConfig } from '../_config.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const SUPER = process.env.DATABASE_URL_SUPER ?? url
const ORIGIN = 'http://127.0.0.1:4399'

const randIp = () => `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`
const randPhone = () => `139${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`

/** 真的最小 PNG（1×1） */
const REAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

// 夹具：真 buildApp + 本地文件存储（临时目录）+ 注入 DevSmsProvider，用来读验证码；没有库就整组跳过
async function setup(t: { skip: (s: string) => void }) {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return null }
  const pool = new Pool({ connectionString: url, max: 8 })
  const sup = new Pool({ connectionString: SUPER, max: 4 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-mroutes-'))
  const sms = new DevSmsProvider()
  const app = await buildApp({
    config: testConfig({ MEDIA_STORAGE_DRIVER: 'local-fs', MEDIA_LOCAL_ROOT: dir }),
    pool, sms, db: null,
  })
  return { pool, sup, sms, app, dir }
}

// 夹具：走真登录链路（发码 → 读 inbox → verify）拿 access + farmId，farm 由登录时的 ensureFarm 开好
async function login(app: Awaited<ReturnType<typeof buildApp>>, sms: DevSmsProvider, pool: Pool) {
  const phone = randPhone()
  await app.inject({ method: 'POST', url: '/api/v1/auth/otp', headers: { origin: ORIGIN }, remoteAddress: randIp(), payload: { phone } })
  const code = sms.peek('+86' + phone)!
  const v = await app.inject({
    method: 'POST', url: '/api/v1/auth/verify',
    headers: { origin: ORIGIN, 'x-client-platform': 'app' }, remoteAddress: randIp(),
    payload: { phone, code, termsVersion: 'v1', privacyVersion: 'v1' },
  })
  const b = v.json()
  // ⚠️ **不再自己插 farm** —— `verifyOtp` 登录时已经自动开园了
  //    （新用户第一次登录必须拿到园子，否则每个业务接口都报“还没有果园”）。
  //    自己再插一个会撞 `farms_one_per_owner` 唯一约束。
  //    用登录返回的 farmId 也更贴近真实 —— 前端就是这么拿的。
  const farmId = b.data.farmId as string | null
  if (farmId === null) throw new Error('登录没有开园 —— provision 没接上')
  return { token: b.data.accessToken as string, farmId }
}

// 业务请求的公共头：Origin 要在白名单、access 走 Bearer、平台头声明 app
const H = (tok: string) => ({ origin: ORIGIN, authorization: `Bearer ${tok}`, 'x-client-platform': 'app' })

// 守：建会话→直传→查状态→取图整条链通，取回的字节 sha256 与上传一致、cache-control 是 no-store；红了 = 农户上传后看不到图
test('媒体全流程：建会话 → 直传 → 确认 → 状态 → 下载', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await login(s.app, s.sms, s.pool)

  // ① 建会话
  const up: LightMyRequestResponse = await s.app.inject({
    method: 'POST', url: '/api/v1/media/uploads', headers: H(A.token), remoteAddress: randIp(),
    payload: { originalName: '果园.png', mimeType: 'image/png', byteSize: REAL_PNG.byteLength, declaredSha256: sha256Hex(REAL_PNG) },
  })
  assert.equal(up.statusCode, 200, up.body)
  const { mediaId, uploadMode } = up.json().data
  // ⚠️ 本地模式要**明说**走哪条路径，客户端不用猜
  assert.equal(uploadMode, 'server-relay', '本地模式应该告诉客户端走服务端直传')

  // ② 直传字节
  const put: LightMyRequestResponse = await s.app.inject({
    method: 'PUT', url: `/api/v1/media/${mediaId}/content`,
    headers: { ...H(A.token), 'content-type': 'application/octet-stream' },
    remoteAddress: randIp(), payload: REAL_PNG,
  })
  assert.equal(put.statusCode, 200, put.body)
  assert.equal(put.json().data.state, 'ready')

  // ③ 查状态
  const st = await s.app.inject({ method: 'GET', url: `/api/v1/media/${mediaId}`, headers: H(A.token), remoteAddress: randIp() })
  assert.equal(st.statusCode, 200)
  assert.equal(st.json().data.state, 'ready')

  // ④ 下载能取到**真字节**
  const dl = await s.app.inject({ method: 'GET', url: `/api/v1/media/${mediaId}/content`, headers: H(A.token), remoteAddress: randIp() })
  assert.equal(dl.statusCode, 200, dl.body)
  assert.equal(dl.headers['content-type'], 'image/png')
  assert.equal(dl.headers['cache-control'], 'private, no-store', '私有照片不许缓存')
  // ⚠️ 取回来的必须能解码成同一张图
  assert.equal(sha256Hex(dl.rawPayload), sha256Hex(REAL_PNG), '取回来的字节要跟传上去的一致')

  // SQL 回读
  const db = await s.sup.query<{ s: string; a: string }>(`SELECT state AS s, actual_sha256 AS a FROM media WHERE id=$1`, [mediaId])
  assert.equal(db.rows[0]?.s, 'ready')
  assert.equal(db.rows[0]?.a, sha256Hex(REAL_PNG))
  await s.app.close(); await s.pool.end(); await s.sup.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：B 拿自己的 token 查/下/确认/直传 A 的媒体全部 404（不是 403，不泄漏存在性）；红了 = IDOR，能看别人的照片
test('媒体跨账号：B 查/下/传 A 的媒体一律 404', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await login(s.app, s.sms, s.pool)
  const B = await login(s.app, s.sms, s.pool)

  const up = await s.app.inject({
    method: 'POST', url: '/api/v1/media/uploads', headers: H(A.token), remoteAddress: randIp(),
    payload: { originalName: 'a.png', mimeType: 'image/png', byteSize: REAL_PNG.byteLength },
  })
  const mediaId = up.json().data.mediaId

  for (const [method, path] of [
    ['GET', `/api/v1/media/${mediaId}`],
    ['GET', `/api/v1/media/${mediaId}/download`],
    ['GET', `/api/v1/media/${mediaId}/content`],
    ['POST', `/api/v1/media/${mediaId}/complete`],
  ] as const) {
    const r: LightMyRequestResponse = await s.app.inject({ method, url: path, headers: H(B.token), remoteAddress: randIp(), ...(method === 'POST' ? { payload: {} } : {}) })
    assert.equal(r.statusCode, 404, `B 打 ${method} ${path} 应该 404，实际 ${r.statusCode}: ${r.body}`)
  }
  // B 也不能往 A 的会话里灌字节
  const put: LightMyRequestResponse = await s.app.inject({
    method: 'PUT', url: `/api/v1/media/${mediaId}/content`,
    headers: { ...H(B.token), 'content-type': 'application/octet-stream' },
    remoteAddress: randIp(), payload: REAL_PNG,
  })
  assert.equal(put.statusCode, 404, `B 不该能往 A 的会话传，实际 ${put.statusCode}`)
  await s.app.close(); await s.pool.end(); await s.sup.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：把 PHP 文本改个 .png 走真 HTTP，必须 400 且库里留在 rejected/NOT_AN_IMAGE；红了 = 任意文件能进图片通道
test('伪造的图片走完整 HTTP 路径也会被拒', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await login(s.app, s.sms, s.pool)
  const fake = Buffer.from('<?php echo 1; ?>' + 'x'.repeat(100))
  const up = await s.app.inject({
    method: 'POST', url: '/api/v1/media/uploads', headers: H(A.token), remoteAddress: randIp(),
    payload: { originalName: 'shell.png', mimeType: 'image/png', byteSize: fake.byteLength },
  })
  const mediaId = up.json().data.mediaId
  const put: LightMyRequestResponse = await s.app.inject({
    method: 'PUT', url: `/api/v1/media/${mediaId}/content`,
    headers: { ...H(A.token), 'content-type': 'application/octet-stream' },
    remoteAddress: randIp(), payload: fake,
  })
  assert.equal(put.statusCode, 400, `伪造图片必须被拒，实际 ${put.statusCode}`)
  // ⚠️ 状态要留在库里（rejected），不是被回滚掉
  const db = await s.sup.query<{ s: string; f: string }>(`SELECT state AS s, failure_code AS f FROM media WHERE id=$1`, [mediaId])
  assert.equal(db.rows[0]?.s, 'rejected', '拒绝状态要留在库里')
  assert.equal(db.rows[0]?.f, 'NOT_AN_IMAGE')
  await s.app.close(); await s.pool.end(); await s.sup.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：不带 Authorization 打媒体接口一律 401（签名那条路径除外，见 media.test.ts）；红了 = 媒体接口漏挂 requireAuth
test('没有 access 一律 401', async (t) => {
  const s = await setup(t)
  if (!s) return
  const r = await s.app.inject({ method: 'GET', url: `/api/v1/media/${randomUUID()}`, headers: { origin: ORIGIN }, remoteAddress: randIp() })
  assert.equal(r.statusCode, 401)
  await s.app.close(); await s.pool.end(); await s.sup.end(); await rm(s.dir, { recursive: true, force: true })
})
