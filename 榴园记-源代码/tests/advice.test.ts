import { test } from 'node:test'
import assert from 'node:assert/strict'

import { lintAdvice, type LintableAdvice } from '@shiliu/contracts'
import {
  canRenderDosage,
  findDosage,
  isUnreviewed,
  isVisible,
  sourceHost,
  type Advice,
} from '@/domain/advice'
import { LOCAL_ADVICE } from '@/domain/knowledge/local'
import { adviceEmptyReason, adviceFor, adviceForDiseases, adviceForRisks } from '@/domain/rules'

// 跑法：根 `package.json` 的 `npm test` —— 先用 esbuild 把 `tests/*.test.ts` 打成 dist/tests，
// 再 `node --test` 跑。**打包过所以能写 `@/domain/...` 别名**；backend/test 那边走
// `--experimental-strip-types`，必须写相对路径加 `.ts` 后缀，两边风格不同别照抄。

/**
 * 知识库的守门测试。**这里面每一条都是安全规则，不是实现细节。**
 *
 * 核心口径（docs/知识库录入规范.md §4）：
 * **不是"渲染时记得过滤掉剂量"，而是"没签字就根本没有可渲染的东西"。**
 */

/**
 * 造一条"最普通的建议"当底板，用例只覆盖自己关心的那几个字段。
 * 默认状态是 `unreviewed`（未审定）—— 因为那是**最严格的一档**，
 * 想验放行必须显式传 `reviewed: 'expert-approved'` + `dosage`。
 */
function advice(over: Partial<Advice> = {}): Advice {
  return {
    id: 'x',
    title: '测试',
    text: '测试正文',
    stages: ['fruit_growth'],
    region: 'xx',
    kind: 'operation',
    reviewed: 'unreviewed',
    source: { type: 'institute', ref: 'https://example.org/a', date: '2020-01-01' },
    ...over,
  } as Advice
}

// 断言挂了 = 未审定条目上的剂量漏到了界面上（安全红线）
test('剂量是白名单：未审定就算写了 dosage 也不许渲染', () => {
  assert.equal(canRenderDosage(advice({ reviewed: 'unreviewed', dosage: '0.3% 硼砂' })), false)
  assert.equal(canRenderDosage(advice({ reviewed: 'draft', dosage: '0.3% 硼砂' })), false)
})

// 断言挂了 = 没有剂量文本却返回可渲染，上层会拿到空串去显示
test('剂量是白名单：签了字但没写 dosage，也不许渲染', () => {
  assert.equal(canRenderDosage(advice({ reviewed: 'expert-approved' })), false)
})

// 断言挂了 = 白名单把正常条目也挡了，审定过的建议会缺用法用量
test('剂量是白名单：只有 expert-approved + 有 dosage 才放行', () => {
  assert.equal(
    canRenderDosage(advice({ reviewed: 'expert-approved', dosage: '0.3% 硼砂' })),
    true
  )
})

// 断言挂了 = 废弃条目又上屏了，或者未审定条目被误藏
test('废弃的不展示，但保留 id 供追溯', () => {
  assert.equal(isVisible(advice({ reviewed: 'deprecated' })), false)
  assert.equal(isVisible(advice({ reviewed: 'unreviewed' })), true)
})

// 断言挂了 = 界面上的"未审定"角标该出现时不出现（农户会当成审过的）
test('未审定的要打标', () => {
  assert.equal(isUnreviewed(advice({ reviewed: 'unreviewed' })), true)
  assert.equal(isUnreviewed(advice({ reviewed: 'expert-approved' })), false)
})

// 断言挂了 = 来源那一行显示成一长串 URL 或空，追不回出处
test('来源短写：URL 取域名，指不到就截前 24 字', () => {
  assert.equal(sourceHost('https://www.haoshuili.com/a/b?c=1'), 'www.haoshuili.com')
  assert.equal(sourceHost('CNKI:SUN:GSKK.0.2017-07-012'), 'CNKI:SUN:GSKK.0.2017-07-')
})

// 断言挂了 = 有剂量的正文没被认出来，会当成"没有剂量"直接放行
test('剂量正则认得出常见写法', () => {
  for (const s of ['喷 0.3% 硼砂', '稀释 1000 倍液', '每亩 20 公斤', '200 mg/kg', '300 ppm', '50 毫升']) {
    assert.ok(findDosage(s), `应该认出剂量：${s}`)
  }
})

// 断言挂了 = 正常建议被判成带剂量 → 整条被拦，农户看不到该做的事
test('剂量正则不误伤时间窗和次数', () => {
  // 这几句都出现在真实语料里，误判会把正常建议判红
  for (const s of [
    '采收前 10 到 15 天是裂果最凶的时段',
    '石榴干腐病 7 月进入发病盛期',
    '每 3 天巡一次园',
  ]) {
    assert.equal(findDosage(s), null, `不该判成剂量：${s}`)
  }
})

/* ───────── 下面这条拿**真实语料**去撞，不是造数据 ───────── */

/**
 * ⚠️ **调共享守门，不在这里把 5 条规则再写一遍**。
 *
 *    这个文件原来把"正文有剂量 / 未审定带 dosage / 缺来源 / 废弃不指路"
 *    各写了一遍 —— 那就等于规则有两份，改一处漏一处时
 *    **这份测试会替错的那份作证**（而且它是绿的）。
 *    `lintAdvice` 的报错里带条目 id 和原因，失败信息一样能定位。
 */
test('真实语料：全部内置建议都过共享守门', () => {
  const errors = lintAdvice(LOCAL_ADVICE as unknown as LintableAdvice[])
  assert.deepEqual(errors, [], errors.join('\n'))
})

// 断言挂了 = 守门形同虚设（上一条"真实语料全过"就不再有任何意义）
test('守门本身会咬人：造几条违规数据，必须被判出来', () => {
  const bad = lintAdvice([
    { id: 'a', text: '喷 0.3% 硼砂', reviewed: 'unreviewed', source: { ref: 'r', date: 'd' } },
    { id: 'b', text: '正常正文', reviewed: 'unreviewed', dosage: '0.3% 硼砂', source: { ref: 'r', date: 'd' } },
    { id: 'c', text: '正常正文', reviewed: 'unreviewed', source: { ref: '', date: '' } },
    { id: 'd', text: '正常正文', reviewed: 'deprecated', source: { ref: 'r', date: 'd' } },
    { id: 'e', text: '正常正文', reviewed: 'deprecated', supersededBy: '不存在', source: { ref: 'r', date: 'd' } },
    { id: 'f', text: '正常正文', reviewed: 'expert-approved', source: { ref: 'r', date: 'd' } },
  ])
  assert.equal(bad.length, 7, bad.join('\n'))
  // ⚠️ 剂量看的是**有没有审定人**，不是当前状态：
  //    作废件带着当年的签字要放行（不然"作废"这一步自己过不了守门）
  assert.deepEqual(
    lintAdvice([
      { id: 'h', text: '正常正文', reviewed: 'unreviewed', source: { ref: 'r', date: 'd' } },
      {
        id: 'g',
        text: '正常正文',
        reviewed: 'deprecated',
        dosage: '0.3% 硼砂',
        review: '李技术员',
        supersededBy: 'h',
        source: { ref: 'r', date: 'd' },
      },
    ]),
    []
  )
})

/**
 * 「果实小贴士」的空态文案。
 *
 * ⚠️ 这条是**用户报的 bug**：页面一直显示「还没接知识库」，
 *    而当时包里其实有 17 条建议 —— 真实原因是"这颗果没判出期别"。
 *    三种原因必须分开说，否则用户会以为整个知识库是空的。
 */
test('小贴士空态：三种原因分开说，不拿"没接知识库"糊一切', () => {
  assert.match(adviceEmptyReason({ kbCount: 0, hasFruit: false, stage: null }), /知识库还没收到/)
  assert.match(adviceEmptyReason({ kbCount: 17, hasFruit: false, stage: null }), /先选一颗果/)
  assert.match(adviceEmptyReason({ kbCount: 17, hasFruit: true, stage: null }), /还没判出期别/)
  assert.match(adviceEmptyReason({ kbCount: 17, hasFruit: true, stage: 'fruit_growth' }), /这个期别还没录入/)
})

// 断言挂了 = 某个病害点进去只有 0~1 条对策，或者按期别列表混进了病害条目
test('对症建议：每个病害至少 2 条，而且不混进按期别的列表', () => {
  const DISEASES = ['alternaria', 'anthracnose', 'bacterial_blight', 'cercospora', 'healthy'] as const
  for (const d of DISEASES) {
    const hit = LOCAL_ADVICE.filter((a) => a.diseases?.includes(d))
    assert.ok(hit.length >= 2, `${d} 只有 ${hit.length} 条对症建议（要求至少 2 条）`)
    // 每条都要有出处与日期 —— 对症不等于可以不写出处
    for (const a of hit) {
      assert.ok(a.source.ref.length > 0 && a.source.date.length > 0, `${a.id} 缺来源`)
    }
  }

  // 按期别的筛选必须排除对症条目：混进来会让每个期别都看到一堆病对策
  const stage = adviceFor({ stage: 'fruit_growth', region: 'xx' })
  assert.equal(
    stage.filter((a) => a.diseases !== undefined).length,
    0,
    '按期别筛选时不该出现对症条目'
  )

  // 反向：对症筛选只给对应的病
  const c = adviceForDiseases(['anthracnose'], 'xx')
  assert.ok(c.length >= 2)
  assert.ok(c.every((a) => a.diseases?.includes('anthracnose')))
  assert.equal(adviceForDiseases([], 'xx').length, 0, '没判出病害时不该给对症建议')
})

// 断言挂了 = 某种天气风险没有对策，或风险条目混进了按期别列表
test('天气对策：每个风险至少 2 条，且不混进按期别的列表', () => {
  const RISKS = [
    'crack', 'sunburn', 'frost', 'disease_rain',
    'bloom_rain', 'wind', 'drought', 'hail',
  ] as const
  for (const r of RISKS) {
    const hit = LOCAL_ADVICE.filter((a) => a.risks?.includes(r))
    // 内置语料里不一定全有（风险对策是后续补的），所以只要求"有就至少 2 条"
    if (hit.length > 0) assert.ok(hit.length >= 2, `${r} 只有 ${hit.length} 条对策`)
    for (const a of hit) {
      assert.ok(a.source.ref.length > 0 && a.source.date.length > 0, `${a.id} 缺来源`)
    }
  }
  // 按期别筛选不得混入对症/风险条目
  const stage = adviceFor({ stage: 'fruit_growth', region: 'xx' })
  assert.equal(stage.filter((a) => a.risks !== undefined || a.diseases !== undefined).length, 0)

  const rain = adviceForRisks(['disease_rain'], 'xx')
  assert.ok(rain.length >= 2, '暴雨对策应有 2 条')
  assert.ok(rain.every((a) => a.risks?.includes('disease_rain')))
  assert.equal(adviceForRisks([], 'xx').length, 0)
})
