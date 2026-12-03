/**
 * 农事建议的**守门**。5 条规则，**唯一出处**。
 *
 * ⚠️ 放在 `contracts`（共享包）而不是前端 `src/domain/`：
 *    后端也要用它（服务端提交时再拦一次），而后端**引不到前端的 `src/`** ——
 *    前端源码里的相对 import 不带 `.ts` 后缀（Vite 认），
 *    而 Node 原生 ESM **不认**（实测 `ERR_MODULE_NOT_FOUND`）。
 *    ⚠️ 这个包里的 convention 是**带 `.ts`**（见 tsconfig 的
 *       `allowImportingTsExtensions` + `rewriteRelativeImportExtensions`），
 *       产物里会改写成 `.js`，所以两边都能用。
 *
 *
 */

/**
 * 检出正文里的剂量。**只此一份正则**。
 *
 * 只认"数字 + 剂量单位"，故意**不认** 天/次/年/厘米：
 * "采收前 10 到 15 天"是时间窗、"第 3 次"是次数、"间距 15 厘米"是距离，都不是剂量。
 *
 * ⚠️ `波美度` 是**补进来的**：录xx那份周年管理历时发现"3～5 波美度石硫合剂"
 *    是浓度，而第一版正则不认它 —— 漏一种写法，守门就等于没有。
 */
const DOSAGE_RE = /(\d+(?:\.\d+)?)\s*(%|‰|mg\/kg|ppm|波美度|毫克|毫升|公斤|千克|克|升|倍液|倍|ml|mL)/

/** 命中就返回那一小段（给报错用），没命中返回 null */
export function findDosage(text: string): string | null {
  const m = text.match(DOSAGE_RE)
  return m ? m[0] : null
}

/** 审定状态。`expert-approved` 是**唯一**允许给剂量的状态 */
export type AdviceReviewState = 'unreviewed' | 'expert-approved' | 'deprecated'

/** 守门要看的那几个字段。**不绑前端的 `Advice` 类型** —— 后端没有那个类型 */
export interface LintableAdvice {
  id: string
  text: string
  reviewed: AdviceReviewState
  /**
   * ⚠️ 这几个都写成 `?: X | null | undefined`。
   *    后端（`exactOptionalPropertyTypes: true`）传的是"可能 undefined"的值，
   *    而 `?: X | null` 在开启那个选项时**不接受显式 undefined** ——
   *    报的是 TS2375，看着像类型写错了，其实是那个编译选项在管事。
   *    守门只看"是不是空"，多一个 undefined 不影响判断。
   */
  dosage?: string | null | undefined
  /** ⚠️ 审定人。`expert-approved` 时必填 —— 出事要能追到人 */
  review?: string | null | undefined
  /** 作废时指向替代条目 */
  supersededBy?: string | null | undefined
  source?: { ref?: string | null | undefined; date?: string | null | undefined } | null | undefined
}

/**
 * 跑一遍守门，返回所有问题。
 *
 * ⚠️ **返回全部问题，不是遇到第一个就停**：录入的人一次改完比来回五轮好。
 * ⚠️ 返回空数组 = 通过。**判红的是"有内容"，不是"抛异常"** ——
 *    各处对"怎么报"的选择不同（表单标红 / 400 / 打包 exit 1）。
 */
/** @param entries 待检的建议（后端从库读的行、或打包脚本读的种子）；
 *  @returns 问题清单（中文，一条一个 `id：原因`）；空数组 = 通过 */
export function lintAdvice(entries: LintableAdvice[]): string[] {
  const errors: string[] = []
  // ⚠️ 先把合法 id 收齐：`supersededBy` 要**指向存在的条目**，
  //    只判"非空"的话，废弃条目可以指到一个根本不存在的地方 —— 那等于没指路。
  const ids = new Set(entries.map((a) => a.id))

  for (const a of entries) {
    // ① 正文里出现剂量 → 判红。剂量只能放 `dosage`（那样才有审定的门槛）
    const hit = findDosage(a.text)
    if (hit) errors.push(`${a.id}：正文里出现剂量「${hit}」`)

    // ② 带剂量却没有审定记录 → 判红。没出处的剂量不能给
    //
    //    ⚠️ 判据是**有没有审定人**（`review`），不是当前状态。
    //       原来写的是 `reviewed !== 'expert-approved'` —— 那样一条**已作废**的
    //       建议因为状态变成了 `deprecated`，它保留下来的剂量反而成了违规，
    //       于是"作废"这一步自己过不了守门（实测：接口 500）。
    //       而且"越认真审过的内容越作废不了"完全反了。
    //       现在：`draft` 带剂量 → 没审定人 → 拦；作废件带着当年的签字 → 放行。
    if (a.dosage && !a.review) {
      errors.push(`${a.id}：带着 dosage 却没有审定人（剂量没有出处）`)
    }

    // ③ 签了字却没写谁签的 → 判红。出事要能追到人
    if (a.reviewed === 'expert-approved' && !a.review) {
      errors.push(`${a.id}：已审定却没有 review（谁签的字）`)
    }

    // ④ 废弃必须指路，而且指向的条目要真的存在
    if (a.reviewed === 'deprecated') {
      if (!a.supersededBy) errors.push(`${a.id}：废弃了却没写 supersededBy`)
      else if (!ids.has(a.supersededBy)) {
        errors.push(`${a.id}：supersededBy 指向不存在的 id「${a.supersededBy}」`)
      }
    }

    // ⑤ 来源必须指得到（ref + date 两个都要）
    if (!a.source?.ref) errors.push(`${a.id}：没有 source.ref`)
    if (!a.source?.date) errors.push(`${a.id}：没有 source.date`)
  }

  return errors
}
