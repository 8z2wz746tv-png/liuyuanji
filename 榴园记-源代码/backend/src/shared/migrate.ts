/**
 * 迁移运行器。三条故意的取舍：
 * ① 不做自动回滚 —— 失败就停在那儿让人看，自动 down 在真实数据上更危险。
 * ② 已发布的迁移文件不可改：算 sha256 存库，内容变了就拒绝启动
 *    （改了已应用的迁移是新老环境 schema 悄悄分叉的最常见原因）。
 * ③ 每个迁移一个事务，中途失败不留半截 schema；
 *    需要并发建索引的那条单独写 `-- migrate:no-transaction`。
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { PoolClient } from 'pg'

export interface MigrationFile {
  version: number
  name: string
  sql: string
  sha256: string
  /** 需要在事务外执行（如 CREATE INDEX CONCURRENTLY） */
  noTransaction: boolean
}

/** 从目录读迁移。文件名格式：`001_xxx.sql` */
/**
 * 读一个目录下的全部迁移文件，算出每个文件的 sha256。
 * @param dir 迁移目录（`backend/migrations`）
 * @returns 按文件名排序的迁移数组；`noTransaction` 由文件里有没有 `-- migrate:no-transaction` 决定
 * @throws Error 文件名不合 `001_name.sql` 格式
 */
export function loadMigrations(dir: string): MigrationFile[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  return files.map((f) => {
    const m = /^(\d+)_(.+)\.sql$/.exec(f)
    if (!m) throw new Error(`迁移文件名不合规（要 001_name.sql）：${f}`)
    const sql = readFileSync(join(dir, f), 'utf8')
    return {
      version: Number(m[1]),
      name: m[2] as string,
      sql,
      sha256: createHash('sha256').update(sql, 'utf8').digest('hex'),
      noTransaction: sql.includes('-- migrate:no-transaction'),
    }
  })
}

const LEDGER = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT        NOT NULL,
  sha256      TEXT        NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
)
`

export interface MigrateResult {
  applied: number[]
  alreadyApplied: number[]
}

/**
 * 跑迁移。**幂等**：已应用的跳过；内容变了的报错。
 *
 * ⚠️ 连的是**迁移角色**，不是应用角色（规格 §5：应用角色对迁移表无写权限）。
 */
/**
 * @param client 迁移角色的连接（不是应用角色 —— 应用角色对 schema_migrations 只读）
 * @param dir 迁移目录，来源 CLI `scripts/db-migrate.ts` 的参数
 * @returns 本次应用了哪些版本、哪些之前就应用过
 * @throws Error 已应用的迁移内容变了（sha256 不符）、或某条迁移执行失败
 * @sideEffect 建表/改结构、往 `schema_migrations` 插行、按需 BEGIN/COMMIT/ROLLBACK
 */
export async function runMigrations(client: PoolClient, dir: string): Promise<MigrateResult> {
  await client.query(LEDGER)
  const rows = await client.query<{ version: number; name: string; sha256: string }>(
    'SELECT version, name, sha256 FROM schema_migrations ORDER BY version'
  )
  const done = new Map(rows.rows.map((r) => [r.version, r]))

  const migrations = loadMigrations(dir)
  const applied: number[] = []
  const alreadyApplied: number[] = []

  for (const m of migrations) {
    const prev = done.get(m.version)
    if (prev) {
      // ⚠️ **已应用的迁移内容变了 → 拒绝**，不是警告。见文件头 ②
      if (prev.sha256 !== m.sha256) {
        throw new Error(
          `迁移 ${m.version}_${m.name} 已经应用过，但文件内容变了。\n` +
            `  库里记录: ${prev.sha256}\n  当前文件: ${m.sha256}\n` +
            `  已发布的迁移不许改 —— 加一条新的迁移来改结构。`
        )
      }
      alreadyApplied.push(m.version)
      continue
    }

    if (m.noTransaction) {
      await client.query(m.sql)
    } else {
      await client.query('BEGIN')
      try {
        await client.query(m.sql)
        await client.query('INSERT INTO schema_migrations (version, name, sha256) VALUES ($1,$2,$3)', [
          m.version,
          m.name,
          m.sha256,
        ])
        await client.query('COMMIT')
      } catch (e) {
        await client.query('ROLLBACK')
        throw new Error(`迁移 ${m.version}_${m.name} 失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    applied.push(m.version)
  }

  return { applied, alreadyApplied }
}
