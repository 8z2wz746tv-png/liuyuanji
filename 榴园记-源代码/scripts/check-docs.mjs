#!/usr/bin/env node
// 文档守门：本地链接可达 + 索引不撒谎。
//
// 为什么不用测试框架：项目现在一行代码都没有，先给个立刻能跑的检查。
// 脚手架起来以后，把这一句挂进 npm test，别让它变成一个没人跑的脚本。
//
// 用法：node scripts/check-docs.mjs
// 退出码：0 通过，1 有错（每行一条，直接看输出）

// 守的规矩两条：① docs 下每份 .md 里的本地链接必须打得开；
// ② docs/README.md 的索引与目录里的文件双向一致（登记的要存在、存在的要登记）。
// 输入只有 docs/ 目录本身，不读别处；只读不写。不过就 exit 1 并逐条列出问题。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = join(ROOT, 'docs')
const INDEX = 'README.md' // 索引文件自己不需要被索引
const errors = []

const files = readdirSync(DOCS).filter((f) => f.endsWith('.md')).sort()

// 一张 .md 链接的正则，两处检查共用，避免两套规则各说各话
const LINK_RE = /\]\(<?([^)>\s]+\.md)>?\)/g
/**
 * 从一份 md 里取出所有指向本地 md 的链接（去掉 http(s) 外链）。
 * @param text md 全文
 * @returns 绝对路径数组；两个检查（逐文件链接、索引一致性）共用，避免两套规则
 */
const localTargets = (text) =>
  [...text.matchAll(LINK_RE)]
    .map((m) => m[1])
    .filter((t) => !/^https?:/i.test(t))
    .map((t) => resolve(DOCS, t))

// 检查 1：每份文档里的本地链接都打得开
for (const f of files) {
  for (const p of localTargets(readFileSync(join(DOCS, f), 'utf8'))) {
    if (!existsSync(p)) {
      errors.push(`${f}: 链接打不开 -> ${relative(DOCS, p)}`)
    }
  }
}

// 检查 2：索引不撒谎。登记的要存在，存在的要被登记，多一条少一条都算错。
const listed = new Set(localTargets(readFileSync(join(DOCS, INDEX), 'utf8')))
for (const p of listed) {
  if (!existsSync(p)) errors.push(`${INDEX}: 登记了不存在的文件 -> ${relative(ROOT, p)}`)
}
for (const f of files) {
  if (f === INDEX) continue
  if (!listed.has(join(DOCS, f))) errors.push(`${INDEX}: ${f} 没登记进索引`)
}

if (errors.length) {
  console.error(`文档检查没通过，${errors.length} 个问题：`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(`文档检查通过：${files.length} 份文档，链接全通，索引与文件一致。`)
