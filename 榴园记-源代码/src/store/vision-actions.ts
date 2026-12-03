/**
 * 拍照识别记录的写动作。
 *
 * 表和服务早就有了，但路由和前端都没接，结果只写前端内存、刷新就没 ——
 * 用户报的"示例挂不到当前区域"其实是压根没落库。
 * ⚠️ 顺序是"先后端、后内存"：后端失败就不改内存，否则界面显示一条不存在的记录。
 */
import { HAS_BACKEND } from '@/services/backend/config'
import { createObservation } from '@/services/backend/entities'
import type { Scope } from '@/domain/scope'
import type { BoxHit, DetectedFruit } from '@/domain/fruits'
import { DISEASE_MODEL, PHENOLOGY_MODEL } from '@/domain/models'
import type { StageId } from '@/domain/stages'

import { addScan, addShot, store } from './index'
import { backendFarmId } from './backend'

export interface SaveShotResult {
  ok: boolean
  message?: string
  hint?: string
  shotId?: string
}

/** 能不能写后端。跟农事那条同一个判断 */
/**
 * @returns 能不能把识别记录写进后端（配了后端 + 已知 farmId）；false 时只落内存
 */
export function canWriteShot(): boolean {
  return HAS_BACKEND && backendFarmId.value !== null
}

// 链路：capture/示例入口传入 scope+mode+detected → 本函数补 task/status/modelId
// → POST /api/v1/observations（带 Idempotency-Key）→ 响应 id 写进 store.shots/scans
// → result 页与 v2-orchard 列表读 store.shots 显示期别与缩略图

/**
 * 记一次识别（拍照 或 示例）。
 *
 * ⚠️ **`scope` 只能是 block/tree** —— 后端会拒。
 *    占位的合成片区（`isPlaceholder`，冒用 plot 的 id）也**不能**用来写：
 *    plot 不是 block/tree，后端会报"识别只能记在片区或单株上"。
 *    这种情况要**如实说清楚**（"先建个片区"），而不是发出去等后端拒。
 *
 * @param input 作用域、模式、期别/置信度、来源、时刻、示例图路径、mediaId、果实明细、模型标识
 * @returns { ok:true, shotId } 或 { ok:false, message, hint }
 * @sideEffect 有后端时 POST /observations，成功后用后端 id 写进 store.shots 与 store.scans
 */
export async function saveShot(input: {
  scope: Scope
  mode: 'tree' | 'close'
  stage: StageId | null
  confidence: number | null
  source: 'model' | 'manual'
  at: number
  /** 示例照片的路径。真机拍照拿不到落盘路径，传 undefined */
  image?: string
  /**
   * 这张照片在**后端**的 media id。
   *
   * ⚠️ **要跟 `image` 一起给**：
   *    · `image` 只活在前端内存里（示例是打包的静态路径、拍照是临时路径），
   *      **刷新就没了** —— 于是果园页的缩略图全空（用户报"能记上了但没图片"）。
   *    · `mediaId` 是后端那条 media，**只有它能让图跨刷新活下来**。
   *    ⚠️ 所以示例照片现在也**真上传一份**再记识别，跟真拍照一条路。
   */
  mediaId?: string | null
  /** 检出/识别到的果实（近景模式）。跟着 shot 一起进内存 */
  detected?: DetectedFruit[]
  /**
   * 照片上的检测框（整树模式）。**只用来画框，不是果** —— 别把它塞进 `detected`。
   *
   * ⚠️ 不进后端：`observations` 只存结论与逐果明细，没有"框"这张表。
   *    所以它只活在内存里，刷新后画不出来（现状口径，要跨刷新得先加表）。
   */
  detections?: BoxHit[]
  /**
   * 出结论的模型标识（服务端推理给的真实值）。
   *
   * ⚠️ **不给就按 `domain/models.ts` 的文件名填**（示例照片那条路：结论是预先
   *    录下的 int8 TFLite 输出）。给了就必须用给的 —— 服务端实际跑的是 ONNX，
   *    按前端文件名填会把记录写成假的。
   */
  modelId?: string
  modelVersion?: string
}): Promise<SaveShotResult> {
  // 演示模式：只落内存（原来的行为，保留）
  if (!canWriteShot()) {
    const s = addShot({
      scope: input.scope,
      mode: input.mode,
      stage: input.stage,
      confidence: input.confidence,
      source: input.source,
      at: input.at,
      ...(input.image !== undefined ? { image: input.image } : {}),
      ...(input.detections !== undefined ? { detections: input.detections } : {}),
    })
    if (input.detected !== undefined && input.detected.length > 0) {
      addScan({ shotId: s.id, at: s.at, detected: input.detected })
    }
    return { ok: true, shotId: s.id }
  }

  /**
   * ⚠️ **占位片区不能写后端**（见文件头说明）。
   *    前端先拦一道，话术比后端那句"识别只能记在片区或单株上"更贴用户处境。
   */
  if (input.scope.level === 'block') {
    const b = store.blocks.find((x) => x.id === input.scope.id)
    if (b !== undefined && b.isPlaceholder === true) {
      return {
        ok: false,
        message: '还没有片区，这张照片没地方记',
        hint: '先去「新建果园」建一个片区，再回来拍',
      }
    }
  }

  /**
   * ⚠️ **`source='device_model'` 时必须写清模型和版本**（后端有校验，
   *    不写会 400：`modelId「设备识别要写清是哪个模型」`）。
   *    理由也写在 service 里：不带的话事后分不清"哪个模型版本给的结论"。
   *
   *    ⚠️ 值**从 `domain/models.ts` 拿**（那是唯一出处），**不手写** ——
   *       手写一份必然跟实际跑的模型漂开，而且是静默的。
   *    ⚠️ 示例照片也是这两个模型的输出，所以同样带模型标识。
   */
  const model = input.mode === 'close' ? DISEASE_MODEL : PHENOLOGY_MODEL
  // 服务端报的真实模型优先；没报（示例路径）才回落到产物文件名
  const modelId = input.modelId ?? model.file
  const modelVersion = input.modelVersion ?? model.file

  const r = await createObservation({
    scopeId: input.scope.id,
    capturedAt: new Date(input.at).toISOString(),
    ...(input.mediaId === undefined || input.mediaId === null ? {} : { mediaId: input.mediaId }),
    // ⚠️ 近景走病害分类，整树走物候识别 —— 两个 task 不一样
    task: input.mode === 'close' ? 'disease_classification' : 'phenology_detection',
    source: input.source === 'manual' ? 'manual' : 'device_model',
    // ⚠️ 只在这两种情况下给：人工选的期别没有模型参与
    ...(input.source === 'manual'
      ? {}
      : /**
     * ⚠️ 用产物文件名，不能用 `model.note` —— 那是一句给人看的说明（病害那个 65 字），
     * 而后端 `modelVersion` 上限 60，超了直接 400。
         */
        { modelId, modelVersion }),
    /**
     * ⚠️ `stage` 为 null 就是**拒答**（模型没给结论），不是"没识别成功" ——
     *    拒答也要留记录，它进拒答率统计。而 `abstained` **必须给 reason**（库约束）。
     */
    status: input.stage === null ? 'abstained' : 'accepted',
    stage: input.stage,
    confidence: input.confidence,
    ...(input.stage === null ? { reason: '这次没给出结论（模型拒答或没拍到果）' } : {}),
    /**
     * ⚠️ **果实明细也要存**——
     *    原来只存了"这一次识别"的结论，果实明细只活在前端内存里，
     *    一刷新果园页的「N 个果」就变 0。
     * ⚠️ 空数组就是"一颗都没检出"，**照传**，不要省成 undefined 让它变成"没这个字段"。
     */
    fruits: (input.detected ?? []).map((f) => ({
      stage: f.stage,
      sizeGrade: f.sizeGrade,
      diameterMm: f.diameterMm,
      // ⚠️ `defects` 原样传：null = 这个识别器不判缺陷，[] = 判过没问题
      defects: f.defects,
      box: { x: f.box.x, y: f.box.y, w: f.box.w, h: f.box.h },
      confidence: f.confidence,
    })),
  })
  if (!r.ok) return { ok: false, message: r.message, hint: r.hint }

  // ✅ 后端成功了才改内存，**用后端的 id**
  const s = addShot({
    scope: input.scope,
    mode: input.mode,
    stage: input.stage,
    confidence: input.confidence,
    source: input.source,
    at: input.at,
    ...(input.image !== undefined ? { image: input.image } : {}),
    ...(input.detections !== undefined ? { detections: input.detections } : {}),
    idOverride: r.data.id,
  })
  if (input.detected !== undefined && input.detected.length > 0) {
    addScan({ shotId: s.id, at: s.at, detected: input.detected })
  }
  return { ok: true, shotId: s.id }
}
