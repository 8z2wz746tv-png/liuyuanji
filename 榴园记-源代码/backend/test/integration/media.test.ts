/**
 * 媒体上传：状态机、服务端 sha256 校验、魔数嗅探、跨账号隔离。
 * ⚠️ 用 **LocalFsStorage 真实读写磁盘** —— 不是内存 mock。
 *    这样"文件真的落地了、sha256 真的对得上"才有证据。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Pool } from 'pg'

import { MediaService, sniffImageMime } from '../../src/modules/media/service.ts'
import { LocalFsStorage, sha256Hex } from '../../src/modules/media/storage.ts'
import { ApiError } from '../../src/plugins/errors.ts'

const url = process.env.DATABASE_URL_TEST ?? ''

/** 一张**真的**最小 PNG（1×1 透明像素） */
const REAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

// 夹具场景：用户 + 园子 + 根 plot；媒体都挂在这个 farmId 上（跨账号用例靠两个 seed 造出 A/B）
async function seed(pool: Pool) {
  const userId = randomUUID(); const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  await pool.query(`INSERT INTO scopes (id,farm_id,kind,label) VALUES ($1,$1,'plot','园')`, [farmId])
  return { farmId, userId }
}

// 夹具：真 MediaService + LocalFsStorage（临时目录真写盘）；没有库就整组跳过
async function setup(t: { skip: (s: string) => void }) {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return null }
  const pool = new Pool({ connectionString: url, max: 6 })
  const dir = await mkdtemp(join(tmpdir(), 'shiliu-media-'))
  const storage = new LocalFsStorage(dir)
  const svc = new MediaService({ pool, storage })
  return { pool, svc, storage, dir }
}

// 守：建会话→complete 后 state=ready、actual_sha256 服务端自己算、processed 对象真落盘；红了 = 显示已就绪但取不到图
test('完整上传：awaiting_upload → ready，**服务端自己算 sha256**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)

  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: '果园.jpg', mimeType: 'image/png', byteSize: REAL_PNG.byteLength,
    declaredSha256: sha256Hex(REAL_PNG),
  })
  let row = (await s.svc.get(farmId, up.mediaId))!
  assert.equal(row.state, 'awaiting_upload')

  const done = await s.svc.complete({ farmId, userId }, up.mediaId, REAL_PNG)
  assert.equal(done.state, 'ready')
  assert.equal(done.actualSha256, sha256Hex(REAL_PNG), '服务端算的 sha256 要跟文件一致')

  // SQL 回读：数据库层的 CHECK 也确认了 ready 必须有 sha256 和 processed key
  const db = await s.pool.query<{ s: string; a: string; p: string }>(
    `SELECT state AS s, actual_sha256 AS a, processed_object_key AS p FROM media WHERE id=$1`, [up.mediaId]
  )
  assert.equal(db.rows[0]?.s, 'ready')
  assert.equal(db.rows[0]?.a, sha256Hex(REAL_PNG))
  assert.ok(db.rows[0]?.p, 'ready 必须有 processed_object_key')

  // 处理后的文件**真的落盘了**
  assert.equal(await s.storage.exists(db.rows[0]!.p), true, '处理后的对象要真的存在')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：声明值对不上时转 rejected + failure_code=SHA256_MISMATCH，但仍记下实际 sha256；红了 = 坏图被当合格收下，或状态被回滚成 processing
test('sha256 对不上 → rejected + SHA256_MISMATCH，**不落成 ready**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)

  const wrong = 'a'.repeat(64)
  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'x.png', mimeType: 'image/png', byteSize: REAL_PNG.byteLength, declaredSha256: wrong,
  })
  await assert.rejects(
    () => s.svc.complete({ farmId, userId }, up.mediaId, REAL_PNG),
    (e: unknown) => e instanceof ApiError && /不一致/.test(e.message)
  )
  const row = (await s.svc.get(farmId, up.mediaId))!
  assert.equal(row.state, 'rejected')
  assert.equal(row.failureCode, 'SHA256_MISMATCH')
  // ⚠️ 但还是把实际 sha256 记下来 —— 排查时要看这个
  assert.equal(row.actualSha256, sha256Hex(REAL_PNG))
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：实际字节数 ≠ 声明时转 rejected + SIZE_MISMATCH；红了 = 网络中断传了半张的图能进库，界面显示半张图
test('大小对不上 → rejected + SIZE_MISMATCH（传了一半的典型）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'x.png', mimeType: 'image/png', byteSize: 99999,
  })
  await assert.rejects(
    () => s.svc.complete({ farmId, userId }, up.mediaId, REAL_PNG),
    (e: unknown) => e instanceof ApiError && /大小/.test(e.message)
  )
  assert.equal((await s.svc.get(farmId, up.mediaId))!.failureCode, 'SIZE_MISMATCH')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：PHP 脚本改名 .png 也判 NOT_AN_IMAGE；红了 = 任意文件能进图片通道，等于给上传开了后门
test('**不是图片**（改扩展名骗不过）→ rejected + NOT_AN_IMAGE', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const notImage = Buffer.from('<?php system($_GET["c"]); ?>' + 'x'.repeat(40))
  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'shell.png', mimeType: 'image/png', byteSize: notImage.byteLength,
  })
  await assert.rejects(
    () => s.svc.complete({ farmId, userId }, up.mediaId, notImage),
    (e: unknown) => e instanceof ApiError && /不是一张能识别的图片/.test(e.message)
  )
  assert.equal((await s.svc.get(farmId, up.mediaId))!.failureCode, 'NOT_AN_IMAGE')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：魔数与声明不一致判 MIME_MISMATCH，错误话术点出实际类型；红了 = 后续按声明的 mime 处理会解错文件
test('**声明 jpeg 实际是 png** → MIME_MISMATCH', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'x.jpg', mimeType: 'image/jpeg', byteSize: REAL_PNG.byteLength,
  })
  await assert.rejects(
    () => s.svc.complete({ farmId, userId }, up.mediaId, REAL_PNG),
    (e: unknown) => e instanceof ApiError && /实际是 image\/png/.test(e.message)
  )
  assert.equal((await s.svc.get(farmId, up.mediaId))!.failureCode, 'MIME_MISMATCH')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：五种文件头各自认对，太短的返回 null；红了 = 真图被误拒或垃圾被放行（改扩展名就能绕过校验）
test('魔数嗅探的纯逻辑（JPEG/PNG/WebP/HEIC/垃圾）', () => {
  assert.equal(sniffImageMime(REAL_PNG), 'image/png')
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg')
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)])
  assert.equal(sniffImageMime(webp), 'image/webp')
  const heic = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic'), Buffer.alloc(4)])
  assert.equal(sniffImageMime(heic), 'image/heic')
  assert.equal(sniffImageMime(Buffer.from('not an image at all')), null)
  assert.equal(sniffImageMime(Buffer.alloc(4)), null, '太短的不该当图片')
})

// 守：awaiting_upload 时 attach 抛「还没传完」，complete 之后能挂上；红了 = 界面出现永远加载不出的占位图
test('只有 ready 的媒体能附到业务记录', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'x.png', mimeType: 'image/png', byteSize: REAL_PNG.byteLength,
  })
  // 还没 complete → attach 必须拒
  const c = await s.pool.connect()
  try {
    await c.query('BEGIN')
    await assert.rejects(
      () => s.svc.attach(c, farmId, 'operation', randomUUID(), [up.mediaId]),
      (e: unknown) => e instanceof ApiError && /还没传完/.test(e.message),
      'awaiting_upload 的照片不该能附上'
    )
    await c.query('ROLLBACK')
  } finally { c.release() }

  // complete 之后就能附
  await s.svc.complete({ farmId, userId }, up.mediaId, REAL_PNG)
  const c2 = await s.pool.connect()
  try {
    await c2.query('BEGIN')
    await s.svc.attach(c2, farmId, 'operation', randomUUID(), [up.mediaId])
    await c2.query('COMMIT')
  } finally { c2.release() }
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：B 查 A 的媒体为 null、attach 抛 NOT_FOUND，绕过服务层直插 record_media 也被触发器拒；红了 = IDOR，能看/绑别人的照片
test('跨账号：B 拿不到 A 的媒体，也不能附到自己记录上', async (t) => {
  const s = await setup(t)
  if (!s) return
  const A = await seed(s.pool)
  const B = await seed(s.pool)
  const up = await s.svc.createUpload({ farmId: A.farmId, userId: A.userId }, {
    originalName: 'x.png', mimeType: 'image/png', byteSize: REAL_PNG.byteLength,
  })
  await s.svc.complete({ farmId: A.farmId, userId: A.userId }, up.mediaId, REAL_PNG)

  assert.equal(await s.svc.get(B.farmId, up.mediaId), null, 'B 查 A 的媒体应该查不到')
  const c = await s.pool.connect()
  try {
    await c.query('BEGIN')
    await assert.rejects(
      () => s.svc.attach(c, B.farmId, 'operation', randomUUID(), [up.mediaId]),
      (e: unknown) => e instanceof ApiError && e.code === 'NOT_FOUND',
      'B 不能把 A 的照片附到自己记录上'
    )
    await c.query('ROLLBACK')
  } finally { c.release() }

  // ⚠️ 数据库层的触发器也要能挡（绕过服务层直接插）
  await assert.rejects(
    () => s.pool.query(
      `INSERT INTO record_media (farm_id, entity_type, entity_id, media_id, ordinal) VALUES ($1,'operation',$2,$3,0)`,
      [B.farmId, randomUUID(), up.mediaId]
    ),
    /跨账号关联被拒/,
    '数据库触发器必须兜住绕过服务层的写法'
  )
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：对象键带 ../ 时 LocalFsStorage 抛「越出了存储根目录」；红了 = 任意文件写，能覆盖服务端任何文件
test('路径穿越：对象键带 ../ 会被拒（不是任意文件写）', async (t) => {
  const s = await setup(t)
  if (!s) return
  await assert.rejects(
    () => s.storage.put('../../etc/evil', Buffer.from('x'), 'image/png'),
    /越出了存储根目录/,
    '对象键越界必须被拒'
  )
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：S3 五项配置缺任何一项构造即抛；红了 = 生产把照片写进容器磁盘还自以为在用 S3，重启就丢
test('没凭证时 S3Storage **构造就抛**，不静默退回本地', async () => {
  const { S3Storage } = await import('../../src/modules/media/storage.ts')
  assert.throws(() => new S3Storage({ endpoint: '', region: 'r', bucket: 'b', accessKey: 'a', secretKey: 's' }), /配置不完整/)
  assert.throws(() => new S3Storage({ endpoint: 'https://s3', region: '', bucket: 'b', accessKey: 'a', secretKey: 's' }), /缺 region/)
})

// 守：落盘对象里没有 GPS/Exif、ICC 保留、像素原样，且 media_strip_audit 记下剥了什么与前后 sha256；红了 = 农户的家庭住址随照片外泄
test('元数据剥离：带 GPS 的 JPEG 上传后，**落盘的是剥过的**，并留痕', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)

  // 拼一个带 Exif(GPS) + 注释的真 JPEG 结构
  const seg = (marker: number, payload: Buffer) => {
    const len = Buffer.alloc(2); len.writeUInt16BE(payload.length + 2)
    return Buffer.concat([Buffer.from([0xff, marker]), len, payload])
  }
  const exif = seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.from('GPSLatitude\0')]))
  const icc = seg(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from('icc')]))
  const pixels = Buffer.from([0xde, 0xad, 0xbe, 0xef])
  // ⚠️ **必须有 SOF0 段** —— 像素检查要从它读宽高。
  //    第一版我漏了，`readImageInfo` 找不到 SOF 就报 DIMENSIONS_UNREADABLE，
  //    这个用例失败。是**夹具不完整**，不是代码坏了。
  const sof = seg(0xc0, Buffer.from([8, 0, 10, 0, 10, 1, 1, 0x11, 0]))  // 10×10 灰度
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]), exif, icc, sof,
    seg(0xdb, Buffer.alloc(65, 1)),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0x00]),
    pixels, Buffer.from([0xff, 0xd9]),
  ])

  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: '果园.jpg', mimeType: 'image/jpeg', byteSize: jpeg.byteLength, declaredSha256: sha256Hex(jpeg),
  })
  const done = await s.svc.complete({ farmId, userId }, up.mediaId, jpeg)
  assert.equal(done.state, 'ready')

  // 取落盘的 processed 对象
  const key = (await s.pool.query<{ p: string }>(`SELECT processed_object_key AS p FROM media WHERE id=$1`, [up.mediaId])).rows[0]!.p
  const stored = await s.storage.get(key)

  // ⚠️ 核心断言
  assert.ok(!stored.includes(Buffer.from('GPSLatitude', 'ascii')), '落盘的对象里**不能有 GPS**')
  assert.ok(!stored.includes(Buffer.from('Exif', 'ascii')), 'Exif 段必须没了')
  assert.ok(stored.includes(Buffer.from('ICC_PROFILE\0', 'ascii')), 'ICC 要留下（去了会偏色）')
  assert.ok(stored.includes(pixels), '**像素数据必须原样** —— 剥元数据不该动图')
  assert.ok(stored.length < jpeg.length, '落盘的应该比原图小')

  // 留痕
  const audit = await s.pool.query<{ r: string[]; g: boolean; b: string; a: string }>(
    `SELECT removed_segments AS r, had_gps_metadata AS g, before_sha256 AS b, after_sha256 AS a FROM media_strip_audit WHERE media_id=$1`,
    [up.mediaId]
  )
  assert.equal(audit.rows[0]?.g, true, '要记下"剥前有 GPS 迹象"')
  assert.ok(audit.rows[0]!.r.some((x) => x.includes('APP1')), `剥了哪些段要记下来：${JSON.stringify(audit.rows[0]!.r)}`)
  assert.equal(audit.rows[0]?.b, sha256Hex(jpeg), '剥前 sha256 = 上传的原始字节')
  assert.equal(audit.rows[0]?.a, sha256Hex(stored), '剥后 sha256 = 实际落盘的字节')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：webp/heic 在建会话阶段就 400 且 fieldErrors 点 mimeType，一条不落库；红了 = 剥不掉的格式带着 GPS 进了对象存储
test('**WebP/HEIC 在建上传会话时就被拒**（剥不了元数据就不收）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  for (const mime of ['image/webp', 'image/heic']) {
    await assert.rejects(
      () => s.svc.createUpload({ farmId, userId }, { originalName: `x.${mime.split('/')[1]}`, mimeType: mime, byteSize: 1024 }),
      // ⚠️ 具体原因在 `fieldErrors` 里，不在 `message`。
      //    `createUpload` 把多个字段的问题收成一个 ApiError，
      //    `message` 是给整体看的那句，逐字段的说明在 details。
      //    我第一版查了 `e.message`，断言失败 —— 不是功能坏了，是我查错地方了。
      (e: unknown) => {
        if (!(e instanceof ApiError)) return false
        const fe = (e.details as { fieldErrors: { path: string; message: string }[] }).fieldErrors
        return fe.some((f) => f.path === 'mimeType' && /暂时收不了/.test(f.message))
      },
      `${mime} 应该在建会话时就被拒 —— 收下来就等于存了一张带 GPS 的照片`
    )
  }
  // 一条都没落库
  const n = await s.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM media WHERE farm_id=$1`, [farmId])
  assert.equal(n.rows[0]?.n, 0)
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：一个 <8MiB 但声明 40000×40000 的 PNG 被拒（TOO_MANY_PIXELS）；红了 = 解压炸弹能进库，服务端一解码就 OOM
test('像素数超限（解压炸弹）被拒 —— **只限字节数挡不住**', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  // 造一个**声明尺寸巨大**的 PNG 头：8 字节签名 + IHDR 块
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdrLen = Buffer.alloc(4); ihdrLen.writeUInt32BE(13)
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(40000, 0)  // 宽
  ihdr.writeUInt32BE(40000, 4)  // 高 → 16 亿像素
  const bomb = Buffer.concat([SIG, ihdrLen, Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.alloc(64)])
  assert.ok(bomb.byteLength < 8_388_608, '这个文件本身很小 —— 正是"只限字节数挡不住"的意思')

  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'bomb.png', mimeType: 'image/png', byteSize: bomb.byteLength,
  })
  await assert.rejects(
    () => s.svc.complete({ farmId, userId }, up.mediaId, bomb),
    (e: unknown) => e instanceof ApiError && /百万像素/.test(e.message),
    '16 亿像素必须被拒'
  )
  const row = (await s.svc.get(farmId, up.mediaId))!
  assert.equal(row.state, 'rejected')
  assert.equal(row.failureCode, 'TOO_MANY_PIXELS')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：带 acTL 的 APNG 判 ANIMATED_REJECTED 并给中文话术；红了 = 默默截首帧，识别看到的那帧和用户以为的不是同一帧
test('**动画图被拒，不默默截首帧**（APNG 的 acTL 块）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4, 0xab)])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(100, 0); ihdr.writeUInt32BE(100, 4)
  const apng = Buffer.concat([
    SIG, chunk('IHDR', ihdr),
    chunk('acTL', Buffer.alloc(8)),        // ⚠️ 这一块 = 多帧
    chunk('IDAT', Buffer.alloc(32)),
    chunk('IEND', Buffer.alloc(0)),
  ])

  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'anim.png', mimeType: 'image/png', byteSize: apng.byteLength,
  })
  await assert.rejects(
    () => s.svc.complete({ farmId, userId }, up.mediaId, apng),
    (e: unknown) => e instanceof ApiError && /会动的图/.test(e.message),
    'APNG 必须被拒 —— 默默截首帧会让用户以为图坏了'
  )
  assert.equal((await s.svc.get(farmId, up.mediaId))!.failureCode, 'ANIMATED_REJECTED')
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：1×1 PNG 落库后 pixel_count=1、is_animated=false；红了 = 像素统计缺列，配额与解压炸弹判定失去依据
test('正常图片落库时带上 pixel_count（ready 必须有它）', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  const up = await s.svc.createUpload({ farmId, userId }, {
    originalName: 'x.png', mimeType: 'image/png', byteSize: REAL_PNG.byteLength,
  })
  await s.svc.complete({ farmId, userId }, up.mediaId, REAL_PNG)
  const db = await s.pool.query<{ p: string; a: boolean }>(`SELECT pixel_count::text AS p, is_animated AS a FROM media WHERE id=$1`, [up.mediaId])
  assert.equal(db.rows[0]?.p, '1', '1×1 的 PNG 应该是 1 像素')
  assert.equal(db.rows[0]?.a, false)
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})

// 守：9MB 声明在建会话时就被拒且 fieldErrors 点 byteSize 说 8MiB；红了 = 上限被写成 50MiB，配额与防炸弹前提失效
test('8MiB 上限（不是 50MiB）—— 建会话时就按规格拒', async (t) => {
  const s = await setup(t)
  if (!s) return
  const { farmId, userId } = await seed(s.pool)
  await assert.rejects(
    () => s.svc.createUpload({ farmId, userId }, { originalName: 'big.jpg', mimeType: 'image/jpeg', byteSize: 9_000_000 }),
    (e: unknown) => {
      if (!(e instanceof ApiError)) return false
      const fe = (e.details as { fieldErrors: { path: string; message: string }[] }).fieldErrors
      return fe.some((f) => f.path === 'byteSize' && /8 MiB/.test(f.message))
    },
    '9MB 必须被拒 —— 规格是 8MiB'
  )
  await s.pool.end(); await rm(s.dir, { recursive: true, force: true })
})
