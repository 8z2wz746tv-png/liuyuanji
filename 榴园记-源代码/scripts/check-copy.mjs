/**
 * 文案守门：上屏的文字里不许出现 Markdown 标记。
 *
 * ⚠️ 页面上真的显示过 `**裂果是生理性的**` 这类 —— `**` 在 `<text>` 里不会
 *    渲染成粗体，就是两个星号摆在农户眼前。
 * ⚠️ 只查会渲染的位置：`.vue` 的 `<template>` 里 HTML 注释之外的文本、
 *    `.ts` 里字符串字面量内的文案。**注释里的 Markdown 不查**（没上屏）。
 */
// 守的规矩：上屏文字里不许有 Markdown 标记（`**粗体**` 在 <text> 里就是两个星号）。
// 扫描范围只有 src/（不扫 admin/），只读不写；不过就 exit 1 并列出前 20 条。
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const srcDir = path.join(root, 'src')
const MARK = /\*\*[^*\n]{1,60}\*\*/g

/**
 * 递归列出某个后缀的文件。
 * @param dir 起始目录（本脚本是 src/）
 * @param ext 后缀，如 '.vue' / '.ts'
 * @returns 绝对路径数组，按目录遍历顺序
 */
function walk(dir, ext, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name)
    if (e.isDirectory()) walk(f, ext, out)
    else if (e.name.endsWith(ext)) out.push(f)
  }
  return out
}

const problems = []

// ① .vue 的模板
for (const f of walk(srcDir, '.vue')) {
  const s = fs.readFileSync(f, 'utf8')
  const m = s.match(/<template>([\s\S]*)<\/template>/)
  if (!m) continue
  // 去掉 HTML 注释后再查
  const tpl = m[1].replace(/<!--[\s\S]*?-->/g, '')
  for (const hit of tpl.match(MARK) ?? []) {
    problems.push([path.relative(root, f), `模板文本 ${hit}`])
  }
}

// ② .ts 的字符串字面量
for (const f of walk(srcDir, '.ts')) {
  const s = fs.readFileSync(f, 'utf8')
  // 先剥掉块注释与行注释，避免把注释里的 Markdown 当违规
  const noComment = s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  for (const lit of noComment.match(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g) ?? []) {
    for (const hit of lit.match(MARK) ?? []) {
      problems.push([path.relative(root, f), `字符串文案 ${hit}`])
    }
  }
}

if (problems.length > 0) {
  console.error(`文案守门不通过：上屏文字里有 ${problems.length} 处 Markdown 标记`)
  for (const [f, p] of problems.slice(0, 20)) console.error(`  · ${f}  ${p}`)
  console.error('  `**` 在 <text> 里不渲染成粗体，就是两个星号摆在农户眼前。')
  process.exit(1)
}

console.log('文案守门通过：上屏文字里没有 Markdown 标记。')
