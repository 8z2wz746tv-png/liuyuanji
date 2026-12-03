/**
 * `.env` 加载器。本地开发要它，生产靠编排注入环境变量。
 *
 * ⚠️ 抽出来共用，不在 main/worker/migrate 各抄一份 ——
 *    手写的解析器两份迟早会漂（引号、注释、多行值）。
 * ⚠️ 不引 dotenv 依赖（40 行的功能，换来版本升级和供应链面不划算）。
 *    实现只需覆盖：注释、空行、`KEY=VALUE`、单双引号、`\n` 转义（PEM 写成一行）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 把 `.env` 里的值解析出来。**不覆盖已有的环境变量** —— 环境变量优先 */
/**
 * 把 .env 文本解析成键值表。
 * @param text 文件全文（main/worker/migrate 都通过 loadDotenv 间接传进来）
 * @returns key → value；只覆盖注释/空行/KEY=VALUE/引号/\n 转义这几种写法
 */
export function parseDotenv(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t === '' || t.startsWith('#')) continue
    const i = t.indexOf('=')
    if (i <= 0) continue
    const key = t.slice(0, i).trim()
    let value = t.slice(i + 1).trim()
    // ⚠️ 引号要剥掉，而且**引号里的 `\n` 要还原成换行** ——
    //    PEM 密钥是多行的，写在 .env 里只能转义成 `\n`
    const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    if (quoted) {
      const q = value[0]!
      value = value.slice(1, -1)
      if (q === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    out.set(key, value)
  }
  return out
}

/**
 * 加载 `.env` 到 `process.env`。
 *
 * ⚠️ **已有的环境变量优先**（`if (process.env[k] === undefined)`）——
 *    编排系统注入的值不该被仓库里的开发配置覆盖。
 *
 * @returns 实际加载了几个键（0 表示文件不存在）
 */
/**
 * 把找到的 .env 灌进 `process.env`（已有值不覆盖）。
 * @param startDir 从哪里开始找；缺省用本文件所在目录（测试可传临时目录）
 */
export function loadDotenv(startDir?: string): number {
  const here = startDir ?? dirname(fileURLToPath(import.meta.url))
  // ⚠️ 从当前文件往上找 `backend/.env`。打包后目录结构会变，
  //    所以找两处：同级、以及上一级
  const candidates = [join(here, '.env'), join(here, '..', '.env'), join(here, '..', '..', '.env')]
  for (const p of candidates) {
    let text: string
    try {
      text = readFileSync(p, 'utf8')
    } catch {
      continue
    }
    let n = 0
    for (const [k, v] of parseDotenv(text)) {
      if (process.env[k] === undefined) {
        process.env[k] = v
        n += 1
      }
    }
    return n
  }
  return 0
}
