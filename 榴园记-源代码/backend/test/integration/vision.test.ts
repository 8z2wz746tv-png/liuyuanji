/**
 * 服务端推理的**真模型**测试。
 *
 * ⚠️ 这不是"接口通不通"的测试，是**结论对不对**的测试：
 *    用数据集里类别已知的图跑一遍，断言模型真的判对了。
 *    只测"返回 200"是没意义的 —— 一个写错类别映射的实现在那种测试里全绿，
 *    而它会把黑斑病说成炭疽病（这个项目踩过同一类坑：词表抄错一位、静默不显示）。
 *
 * ⚠️ 两个前置，缺一个就**跳过**（不是失败）：
 *    ① `DATABASE_URL_TEST` —— 要真表；② 模型文件 —— 16 MB 不进 git，
 *       没跑过 `npm run vision:models` 的机器上就是没有。
 *    ⚠️ 但"跳过"要**打出来**，不能假装跑过了（AGENTS.md：没验成的部分要写出来）。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Pool } from 'pg'

import { LocalFsStorage } from '../../src/modules/media/storage.ts'
import { MediaService } from '../../src/modules/media/service.ts'
import { VisionService } from '../../src/modules/vision/service.ts'

const url = process.env.DATABASE_URL_TEST ?? ''
const ROOT = join(import.meta.dirname, '../..')

/**
 * 测试图：类别由**原始数据集目录名**决定，不是我们标的。
 *
 * ⚠️ 病害这三张原来直接从 `训练产物目录/`（训练机上的数据集）读 —— 而那个目录
 *    有 5.4 GB、随时可能被移走或删掉，测试就跟着报"文件不存在"。
 *    现在抽成仓库里的小样本（各 60~84 KB），测试不再依赖训练数据集。
 *    ⚠️ 换样本时要**同时改这里的注释与期望值** —— 类别判错时这两张是唯一依据。
 */
const SAMPLES = {
  tree: join(ROOT, '../src/static/seed/004250014.jpg'),
  healthy: join(ROOT, 'test/fixtures/vision/healthy.jpg'),
  anthracnose: join(ROOT, 'test/fixtures/vision/anthracnose.jpg'),
  alternaria: join(ROOT, 'test/fixtures/vision/alternaria.jpg'),
}

async function seed(pool: Pool) {
  const userId = randomUUID()
  const farmId = randomUUID()
  await pool.query(
    `INSERT INTO users (id,phone_ciphertext,phone_hmac,terms_version,privacy_version,consented_at) VALUES ($1,'t',$2,'v1','v1',now())`,
    [userId, Buffer.from(randomUUID().replace(/-/g, ''), 'hex')]
  )
  await pool.query(`INSERT INTO farms (id,owner_user_id,sync_epoch) VALUES ($1,$2,gen_random_uuid())`, [farmId, userId])
  return { farmId, userId }
}

/** 造一条 ready 的 media，并把图片字节写进存储（识别按 processed 那份读） */
async function addMedia(
  pool: Pool,
  storage: LocalFsStorage,
  farmId: string,
  userId: string,
  bytes: Buffer
): Promise<string> {
  const id = randomUUID()
  const key = `farms/${farmId}/202601/${id}.jpg`
  const processed = `farms/${farmId}/202601/${id}.processed.jpg`
  await storage.put(key, bytes, 'image/jpeg')
  await storage.put(processed, bytes, 'image/jpeg')
  await pool.query(
    `INSERT INTO media (id, farm_id, uploaded_by, object_key, original_name, byte_size, mime_type, state,
                        processed_object_key, actual_sha256, pixel_count, created_at, expires_at)
     VALUES ($1,$2,$3,$4,'x.jpg',$5,'image/jpeg','ready',$6,repeat('a',64),1,now(),now() + interval '1 day')`,
    [id, farmId, userId, key, bytes.byteLength, processed]
  )
  return id
}

async function makeService(pool: Pool, storage: LocalFsStorage): Promise<VisionService | null> {
  // ⚠️ 先探模型在不在 —— 没有就跳过，不让"缺文件"变成"测试失败"
  if (!new VisionService({ readImage: async () => Buffer.alloc(0) }).modelsPresent().ok) return null
  const media = new MediaService({ pool, storage })
  return new VisionService({
    readImage: async (farmId, mediaId) => {
      const k = await media.processedKeyOf(farmId, mediaId)
      if (k === null) throw new Error('没有处理后文件')
      // 用同一个 storage 实例读 —— 跟生产代码走同一条路径（写死磁盘路径就测不出存储层的问题）
      return await storage.get(k)
    },
  })
}

test('整树模式：真模型判出「开花期」（数据集里这张就是开花）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const storageRoot = await mkdtemp(join(tmpdir(), 'shiliu-vision-'))
  const storage = new LocalFsStorage(storageRoot)
  const svc = await makeService(pool, storage)
  if (svc === null) {
    console.log('⚠️ 跳过：模型文件不在（先跑 npm run vision:models）')
    await pool.end()
    return
  }

  const { readFile } = await import('node:fs/promises')
  const bytes = await readFile(SAMPLES.tree)
  const mediaId = await addMedia(pool, storage, farmId, userId, bytes)

  const r = await svc.identify({ farmId }, { mediaId, mode: 'tree' })
  assert.equal(r.ok, true, '应该出结论')
  if (!r.ok) return
  // 这张图在数据集里标的是开花期；模型输出约 0.89，给区间而不是钉死小数
  assert.equal(r.stage, 'flowering')
  assert.ok(r.confidence > 0.8 && r.confidence < 1, `置信度应在 0.8~1，实际 ${r.confidence}`)
  assert.ok(r.boxes > 0, '整树模式应该检出至少一个框')
  // ⚠️ 物候检测器**不判缺陷** —— 硬填 `[]` 等于替模型说"我看过没病"
  assert.deepEqual(r.defects, [])
  assert.equal(r.model.id, 'yolo11n-phenology')
  await pool.end()
})

test('近景模式：三种病害各判对（健康 / 炭疽 / 黑斑）', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const { farmId, userId } = await seed(pool)
  const storageRoot = await mkdtemp(join(tmpdir(), 'shiliu-vision-'))
  const storage = new LocalFsStorage(storageRoot)
  const svc = await makeService(pool, storage)
  if (svc === null) {
    console.log('⚠️ 跳过：模型文件不在')
    await pool.end()
    return
  }

  const { readFile } = await import('node:fs/promises')
  const cases: { file: string; want: string[] }[] = [
    { file: SAMPLES.healthy, want: [] }, // 健康 = 判过了没病
    { file: SAMPLES.anthracnose, want: ['anthracnose'] },
    { file: SAMPLES.alternaria, want: ['alternaria'] },
  ]
  for (const c of cases) {
    const bytes = await readFile(c.file)
    const mediaId = await addMedia(pool, storage, farmId, userId, bytes)
    const r = await svc.identify({ farmId }, { mediaId, mode: 'close' })
    assert.equal(r.ok, true, `${c.file} 应该出结论`)
    if (!r.ok) continue
    assert.deepEqual(r.defects, c.want, `${c.file} 的病害结论不对`)
    // ⚠️ 分类器**不知道期别**，必须给 null，不许编一个
    assert.equal(r.stage, null)
    // ⚠️ 分类也不出框
    assert.equal(r.boxes, 0)
    assert.equal(r.model.id, 'yolo11n-cls-disease')
  }
  await pool.end()
})

test('别的园子的照片：读不到就报推理失败，**不跨园读图**', async (t) => {
  if (!url) { t.skip('没有 DATABASE_URL_TEST'); return }
  const pool = new Pool({ connectionString: url, max: 6 })
  const a = await seed(pool)
  const b = await seed(pool)
  const storageRoot = await mkdtemp(join(tmpdir(), 'shiliu-vision-'))
  const storage = new LocalFsStorage(storageRoot)
  const svc = await makeService(pool, storage)
  if (svc === null) { await pool.end(); return }

  const { readFile } = await import('node:fs/promises')
  const bytes = await readFile(SAMPLES.tree)
  const mediaId = await addMedia(pool, storage, a.farmId, a.userId, bytes)

  // 拿 A 园的照片 id，用 B 园的 farmId 去认
  const r = await svc.identify({ farmId: b.farmId }, { mediaId, mode: 'tree' })
  assert.equal(r.ok, false)
  if (r.ok) return
  assert.equal(r.code, 'INFERENCE_FAILED')
  await pool.end()
})
