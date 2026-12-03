/**
 * 预录结论回放 —— 手机端跑不了模型时的兜底，**不是假数据**。
 *
 * ⚠️ 数据来自 `fixtures/demoSeed.ts`：真模型在同款照片上的原始输出
 *    （期别 / 病名 / 置信度 / 框都是真的），只是**不在这台手机上重算**。
 * ⚠️ 只在 `HAS_BACKEND=false`（纯演示版）且本地推理失败时才用，
 *    并且 `modelId` 写死 `seed-replay` —— 事后能看出这条结论不是现算的。
 */
import { DEMO_SEED, type SeedRow } from '@/fixtures/demoSeed'
import type { StageId } from '@/domain/stages'

import type { IdentifySuccess } from './types'

/** @returns 该模式下第一条演示记录；没有就 null */
function rowOf(mode: 'tree' | 'close'): SeedRow | null {
  return DEMO_SEED.find((x) => x.mode === mode) ?? null
}

/** @returns 多数票期别（近景那几条 stage 全为 null，返回 null 不硬编） */
function topStage(row: SeedRow): StageId | null {
  const tally = new Map<StageId, number>()
  for (const f of row.fruits) {
    if (f.stage === null) continue
    tally.set(f.stage, (tally.get(f.stage) ?? 0) + 1)
  }
  let best: StageId | null = null
  let n = 0
  for (const [k, v] of tally) {
    if (v > n) {
      best = k
      n = v
    }
  }
  return best
}

/**
 * 按模式回放一条预录结论。
 *
 * @param mode 拍摄模式
 * @returns 成功的识别结果（`runtime` 标 local，`modelId` 标 seed-replay）；无数据返回 null
 */
export function seedOutcome(mode: 'tree' | 'close'): IdentifySuccess | null {
  const row = rowOf(mode)
  if (row === null) return null
  const conf = row.fruits.reduce((m, f) => Math.max(m, f.confidence), 0)
  return {
    ok: true,
    stage: topStage(row),
    confidence: conf,
    boxes: row.fruits.length,
    detections: row.fruits.map((f) => ({ box: { ...f.box }, score: f.confidence, stage: f.stage })),
    fruits: row.fruits.map((f) => ({ ...f, box: { ...f.box } })),
    modelId: 'seed-replay',
    modelVersion: 'onnx-fp32@precomputed',
    runtime: 'local',
  }
}
