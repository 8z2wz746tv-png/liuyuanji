import type { StageId } from '@/domain/stages'

/**
 * 期别色。色值本身在 App.vue 的 --stage-* 令牌里（唯一出处），这里只拼变量名，
 * 不在 TS 里再抄一份十六进制。
 *
 * 期别色只用于色点、色带、浅底；**字色一律 --ink**——期别色大多对白底不到 4.5:1。
 */
/**
 * ⚠️ 接受 `null`：近景（病害）那颗果**没有期别**（走的是分类器，不是检测器）。
 * 硬给它一个期别色就是拿颜色编结论 —— null 一律回落中性色 `--faint`。
 * `docs/AGENTS.md` 第三节：缺值给 null，不编。
 */
/**
 * @param id 期别，来自 `domain/stages.ts` 的 `StageId`；`null` = 这次没给结论
 * @returns CSS 变量引用，用在色点 / 色带 / 圆环上；`null` 回落 `--faint`
 */
export function stageTone(id: StageId | null): string {
  return id === null ? 'var(--faint)' : `var(--stage-${id})`
}

/** 浅底版本，跟 `stageTone` 同一套 id。
 * @param id 同上
 * @returns 浅底变量，当标签背景用；`null` 回落 `--soft`
 */
export function stageToneSoft(id: StageId | null): string {
  return id === null ? 'var(--soft)' : `var(--stage-${id}-s)`
}
