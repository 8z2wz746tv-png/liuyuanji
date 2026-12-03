/**
 * `LocalFsStorage` 的对象键 → 磁盘路径映射（含穿越防护）。
 *
 * ⚠️ 原判断是 `p.startsWith(root + '/')`：`resolve()` 在 Windows 给反斜杠、
 *    在 POSIX 给正斜杠，于是同一行**在 Linux 恒成立、在 Windows 恒不成立** ——
 *    Windows 直跑时任何上传都 500「越出了存储根目录」，而 macOS/Docker 全绿。
 *    所以这里断言方向相反的两件事：① 正常 key 能落地并读回 ② 越界 key 必被拒。
 *    注入验证：改回 `root + '/'` → ① 在 Windows 变红；删掉判断 → ② 变红。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { LocalFsStorage } from '../../src/modules/media/storage.ts'

/** 用真实字节而不是空 Buffer：写入后能读回同样内容才算真的落了盘 */
const body = Buffer.from('shiliu-probe')

/**
 * 建一个临时根目录，测完删掉。
 * ⚠️ 不写死 `<tmp>/shiliu-media`：并发跑测试会互相踩。
 */
async function withStore(t: { after: (fn: () => Promise<void>) => void }): Promise<LocalFsStorage> {
  const root = await mkdtemp(join(tmpdir(), 'shiliu-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return new LocalFsStorage(root)
}

test('正常对象键能落地并读回（Windows 上曾经整条挂）', async (t) => {
  const s = await withStore(t)
  const key = 'farms/abc/202610/x.jpg'
  await s.put(key, body, 'image/jpeg')
  assert.equal(await s.exists(key), true)
  assert.deepEqual(await s.get(key), body)
})

test('越界对象键被拒（修跨平台不能把防护拆掉）', async (t) => {
  const s = await withStore(t)
  const bad = ['../evil.jpg', 'farms/../../evil.jpg', '/etc/passwd']
  for (const key of bad) {
    await assert.rejects(
      () => s.put(key, body, 'image/jpeg'),
      /越出了存储根目录/,
      `key「${key}」应该被拒，实际放行了 —— 路径穿越防护破了`,
    )
  }
})
