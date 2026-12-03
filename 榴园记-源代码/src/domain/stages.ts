/**
 * 生育期词表。**实现搬到了 `@shiliu/contracts`**（共享包）。
 *
 * ⚠️ 为什么搬走：后台录入**也要**选期别。后台自己抄一份的后果已经发生过 ——
 *    实测 `admin/` 里那份把萌芽写成了 `bud_break`（正确的是 `bud_burst`），
 *    存进去的建议挂在了一个词表里没有的 id 上，于是它在**任何期别都不显示**，
 *    而且**不报错**。跟守门同一套理由：一个事实只有一个家。
 *
 * ⚠️ 这里**只 re-export**，调用方的 import 路径不用改。
 */
// 导出清单（值全部来自 @shiliu/contracts，本文件不定义任何实现）：
// 词表：STAGES、STAGE_IDS；判定：isStageId、stageById、isTreeStage、crossedStage
// 出文案：stageName、stageShort；派生规则：shotForStage（期别 → 拍摄模式）
// 消费方：vision/local.ts 与 vision/server.ts 用 isStageId 挡脏值；
//   components/StagePill.vue、pages/result、pages/capture、pages/v2-orchard、
//   pages/v2-browse 用 stageName 把 id 翻成中文上屏
export {
  STAGES,
  STAGE_IDS,
  isStageId,
  stageById,
  stageName,
  stageShort,
  shotForStage,
  isTreeStage,
  crossedStage,
  type Stage,
  type StageId,
  type ShotMode,
} from '@shiliu/contracts'
