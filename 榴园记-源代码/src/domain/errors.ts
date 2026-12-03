/**
 * 识别失败的错误码与中文文案。**唯一起源**：页面、mock、将来的真实现都从这里取。
 *
 * 规矩：失败必须是失败——`ok=false` + 错误码 + 中文说明"缺什么 / 下一步"
 * （docs/AGENTS.md 第六节）。裸抛异常算 bug。
 *
 * 另外两条产品要求写在这里，页面不用自己判断：
 *   - 拒答必须给下一步，只说"失败了"等于把农户扔在原地（docs/前端设计.md §3.3）
 *   - 拍错模式要给"换另一种模式"的出口（docs/前端设计.md §3.2）
 */

export type IdentifyErrorCode =
  /** 拍整树模式：认不出这是石榴树 */
  | 'NOT_A_TREE'
  /** 拍果实模式：没找到果或花 */
  | 'NO_FRUIT_FOUND'
  /** 置信度低于阈值 */
  | 'LOW_CONFIDENCE'
  /** 推理本身挂了：插件异常、图片读不出来 */
  | 'INFERENCE_FAILED'
  /**
   * **真机识别还没接上**（M0 第 1 项没做）。
   *
   * ⚠️ 跟 `INFERENCE_FAILED` 是两回事，**不许混**：
   * 那个是"本来该跑却挂了"（程序故障），这个是"**能力还没到位**"。
   * 混了之后农户会以为是自己手机的问题，反复重试。
   */
  | 'NOT_IMPLEMENTED'

export interface FailureCopy {
  /** 结果页大字 */
  title: string
  /** 一句话说明为什么没给结论 */
  message: string
  /** 下一步怎么拍 */
  hint: string
  /** 要不要提示"换成另一种拍摄模式" */
  suggestOtherMode: boolean
  /** 要不要给"我自己选期别"这条兜底 */
  allowManual: boolean
}

// 消费方：vision/{local,server,mock}.ts 出结果时从这里挑码与文案，
// pages/result 拿到 code 后用它渲染失败卡的三行文字与两个开关
export const FAILURE_COPY: Record<IdentifyErrorCode, FailureCopy> = {
  NOT_A_TREE: {
    title: '没找到石榴树',
    message: '画面里没认出石榴树，可能是拍到了别的作物，或者只拍到了枝条。',
    hint: '退后一点，把整棵树拍全。',
    suggestOtherMode: false,
    allowManual: true,
  },
  NO_FRUIT_FOUND: {
    title: '没拍到果实',
    message: '画面里没找到石榴的果或花。这株可能还没到果期。',
    hint: '换"拍整树"再试一次，树体期只能从整树照判。',
    suggestOtherMode: true,
    allowManual: true,
  },
  LOW_CONFIDENCE: {
    title: '这张看不清',
    message: '分不出是在哪个期，我不敢猜。',
    hint: '靠近一点，让果实占画面一半，避开背后的天空。',
    suggestOtherMode: false,
    allowManual: true,
  },
  INFERENCE_FAILED: {
    title: '识别没跑起来',
    message: '这是程序故障，不是你的问题。',
    hint: '重试一次。还不行就记下来，这是个 bug。',
    suggestOtherMode: false,
    allowManual: false,
  },
  NOT_IMPLEMENTED: {
    title: '真机识别还没接上',
    message: '模型训练好了，但还没接进手机（M0 第 1 项没做）。所以现在给不出结论。',
    hint: '想看识别效果，去拍照页点底部的「示例」。',
    suggestOtherMode: false,
    allowManual: true,
  },
}

/**
 * 判断一个字符串是不是本词表里登记过的错误码（类型守卫）。
 *
 * @param v 上游给的任意字符串。来自识别结果的 `code` 字段，
 *   vision/{local,server,mock}.ts 三处都会产出这个字段
 * @returns true 时调用方才能安全拿它索引 FAILURE_COPY；
 *   pages/result 用它决定渲染失败卡还是正常结论卡
 */
export function isKnownErrorCode(v: string): v is IdentifyErrorCode {
  return v in FAILURE_COPY
}
