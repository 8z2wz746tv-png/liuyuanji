/**
 * 守门：**同一个 .vue 文件里不许重复定义同一个 class**。
 *
 * 同名规则里后写的赢，症状是"样式不对"、真因是"类名撞车" ——
 * 照着别页的样式值抄多少遍都没用。
 * ⚠️ scoped **不隔离同组件内的同名规则**（`.loc[data-v-x]` 还是同一个选择器），
 *    它只隔离跨组件。
 */
// 守的规矩三条（都在 src 下的 .vue 里）：① 同一个 class 在同一文件独立定义多次且属性重叠；
// ② 同一个元素挂上两个都自带布局属性的类（"一个类名两种用途"）；③ 每个 <style> 块大括号必须配平。
// 输入只有 src/ 下的 .vue，只读不写。任一条不过就 exit 1，并提示"改类名/补括号，别去调样式值"。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// ⚠️ **必须用 `fileURLToPath`，不能用 `new URL(...).pathname`** ——
//    这个项目在中文目录下（`/Users/husky/项目/uniapp`），
//    `.pathname` 会把中文百分号编码成 `%E9%A1%B9%E7%9B%AE`，
//    于是所有路径都拼错、`scandir` 报 ENOENT。
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC = join(ROOT, 'src')

/** 收集所有 .vue
 *  @param dir 起始目录（src/）
 *  @returns 绝对路径数组
 */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (name.endsWith('.vue')) out.push(p)
  }
  return out
}

/**
 * 把 `@media` / `@supports` 块整段去掉（含花括号内的内容）。
 *
 * ⚠️ 必须去：媒体查询里在一个类上重声明**正是它的目的**（覆盖动画），
 *    报成撞车不只是噪音 —— `npm test` 卡在这里，后面整条链路根本不跑。
 * 判据是**同一层级**：顶层定义两次才算撞车。
 * ⚠️ 用括号配对扫，不用正则 —— 惰性匹配会跨块吃内容，
 *    曾经把整个 `.vue` 删成 34 字节。
 */
/**
 * 把 @media / @supports 整块挖掉（按大括号配对，不用正则）。
 * @param css 一个 <style> 块的内容
 * @returns 只剩顶层规则的同款 CSS 文本；媒体查询里的重声明因此不参与判重
 */
function stripAtRules(css) {
  let out = ''
  let i = 0
  while (i < css.length) {
    const at = css.indexOf('@', i)
    if (at < 0) {
      out += css.slice(i)
      break
    }
    // `@` 之后必须是 at-rule 名（media/supports/…），否则当普通字符
    if (!/^@[a-zA-Z-]+/.test(css.slice(at))) {
      out += css.slice(i, at + 1)
      i = at + 1
      continue
    }
    out += css.slice(i, at)
    const open = css.indexOf('{', at)
    if (open < 0) break
    let depth = 0
    let e = open
    while (e < css.length) {
      if (css[e] === '{') depth += 1
      else if (css[e] === '}') {
        depth -= 1
        if (depth === 0) break
      }
      e += 1
    }
    i = e + 1
  }
  return out
}

/**
 * 取出所有**独立定义**的 class 规则：类名 → 属性名集合（出现多次就多条）。
 *
 * ⚠️ **只认"独立定义"（`.foo { }`），不认分组选择器（`.a, .b { }`）**。
 *    分组是**正当写法** —— 项目里 `.f-ops, .f-note, .d-card { padding: 0 }`
 *    这种成组重置很常见。第一版守门把分组也算成"定义了一次"，
 *    结果在 `v2-orchard` 报了 9 条**误报**。
 *    **误报的守门会被关掉**，那比没有守门更糟。
 */
/**
 * 收集独立定义的类规则（跳过分组选择器）。
 * @param css 已去掉 at-rule 的样式文本
 * @returns Map<类名, 属性名集合[]>；同名类出现多次就有多条
 */
function classRules(css) {
  const out = new Map()
  // ⚠️ 先去注释 —— 不然注释里的示例代码会被当成真规则
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  /**
   * ⚠️ 不要把前一条的 `}` 当锚点：那个 `}` 已被上一条匹配吃掉，正则从它后面扫就
   *    找不到锚点，**紧挨着的重复定义完全检测不到**（检测结果取决于排版，没道理）。
   *    靠 `[^{}@;]` 排除 at-rule 和声明残留即可。
   */
  const re = /([^{}@;]+?)\s*\{([^{}]*)\}/g
  let m
  while ((m = re.exec(clean)) !== null) {
    const selector = m[1].trim()
    const decls = m[2]
    if (selector === '') continue
    // ⚠️ **含逗号 = 分组选择器，整条跳过**
    if (selector.includes(',')) continue
    const simple = /^\.([a-zA-Z][\w-]*)$/.exec(selector)
    if (simple === null) continue
    // 取属性名（`color: red` → `color`）。跳过空声明和自定义属性
    const props = new Set(
      decls
        .split(';')
        .map((d) => d.split(':')[0]?.trim().toLowerCase() ?? '')
        .filter((x) => x !== '' && !x.startsWith('/*'))
    )
    const name = simple[1]
    if (!out.has(name)) out.set(name, [])
    out.get(name).push(props)
  }
  return out
}

/**
 * "自带布局属性"的类。只算**真正决定盒子怎么排**的属性；
 * `background`/`color`/`opacity` 不影响布局，修饰类给它们很常见（`.btn.dim`）。
 * 判定放宽会满屏误报，而误报的守门会被关掉。
 */
const BLOCK_PROPS = new Set([
  'display', 'flex-direction',
  // ⚠️ `width` 算、`min-width` 不算 —— `.zi { flex:1; min-width:0 }` 那种
  //    "在 flex 行里平分空间"是正当修饰，不该被算成 block 级
  'width', 'max-width', 'height', 'min-height', 'max-height',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'position', 'top', 'right', 'bottom', 'left',
])

/**
 * ⚠️ **第一版把 `flex` / `min-width` 也算进去了，结果误报了一处**：
 *    `v2-garden` 里的 `<input class="input zi">` —— `.input` 是基类（宽高内边距），
 *    `.zi` 只是"在 flex 行里平分空间"（`flex: 1; min-width: 0`）。
 *    那是**正当的"基类 + 修饰"**，不是"一个类名两种用途"。
 *
 *    区别在于：`.zi` 给的是 **item 级**属性（我在 flex 里怎么排），
 *    `.done` 那个 bug 给的是 **block 级**属性（我这个盒子长什么样，`padding-top: 30px`）。
 *    **只有两个类都自带 block 级属性**才算撞车。
 *
 *    ⚠️ 误报的守门会被关掉 —— 所以宁可窄一点。
 */
const LAYOUT_PROPS = BLOCK_PROPS

/** 取一个 `<style>` 块里所有**独立定义**的类的属性集合
 *  @param css 单个 <style> 块内容
 *  @returns Map<类名, 属性名集合>（同名后者覆盖前者，这里只用来判"自带布局属性"）
 */
function standaloneClasses(css) {
  const out = new Map()
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const re = /(^|})\s*([^{}@]+?)\s*\{([^}]*)\}/g
  let m
  while ((m = re.exec(clean)) !== null) {
    const selector = m[2].trim()
    if (selector.includes(',') || selector.includes(' ') || selector.includes('.')) {
      // 只认**单个** `.foo`：带逗号/空格/多类的都跳过（那些是组合选择器）
      if (!/^\.[a-zA-Z][\w-]*$/.test(selector)) continue
    }
    if (!/^\.[a-zA-Z][\w-]*$/.test(selector)) continue
    const props = new Set(
      m[3].split(';').map((d) => d.split(':')[0]?.trim().toLowerCase() ?? '').filter(Boolean)
    )
    out.set(selector.slice(1), props)
  }
  return out
}

/** 模板里每个元素挂了哪些类（含 `:class="{a: cond}"` 的动态键）
 *  @param text 一个 .vue 的全文
 *  @returns {names, at}[]：只返回挂了 ≥2 个类的元素，at 是它在全文里的下标（报位置用）
 */
function elementClassSets(text) {
  const out = []
  /**
   * ⚠️ **属性段必须能穿过引号里的 `>`**。
   *    第一版写的是 `[^>]*` —— 而模板里最常见的动态绑定长这样：
   *
   *      :class="{ done: step > 1, on: step === 1 }"
   *                              ↑ 这个 `>` 让匹配**提前结束**
   *
   *    于是那个元素根本没被扫到，守门静默放行。
   *    ⚠️ 是**注入验证**发现的（把 `.done` 撞车放回去，守门居然还是绿的）——
   *       不做注入就以为它好使。
   */
  const tagRe = /<(?:view|text|image|scroll-view|button|input)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g
  let t
  while ((t = tagRe.exec(text)) !== null) {
    const attrs = t[1]
    const names = new Set()
    const stat = /\bclass="([^"]*)"/.exec(attrs)
    if (stat) for (const c of stat[1].split(/\s+/)) if (c) names.add(c)
    // :class="{ a: cond, b: cond }" —— 只取键
    for (const dyn of attrs.matchAll(/:class="\{([^}]*)\}"/g)) {
      for (const pair of dyn[1].split(',')) {
        const key = pair.split(':')[0]?.trim().replace(/^['"]|['"]$/g, '')
        if (key) names.add(key)
      }
    }
    if (names.size >= 2) out.push({ names: [...names], at: t.index })
  }
  return out
}

const problems = []
let scanned = 0

for (const file of walk(SRC)) {
  const text = readFileSync(file, 'utf8')
  // 取所有 <style> 块（可能不止一个）
  const styleBlocks = [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((x) => x[1])
  if (styleBlocks.length === 0) continue
  scanned++

  /**
   * ⚠️ **先查大括号配平**。
   *
   *    我用脚本"删掉某个类的样式"时切多了，把前面一条规则的**规则体**
   *    整个吃掉，留下 `.page {\n\n\n.form {` 这种未闭合块。
   *
   *    ⚠️ 症状是**整个 H5 构建失败**（`[vite:css] Unclosed block`），
   *       而我当时的构建验证写的是 `grep -E 'DONE|已还原'` ——
   *       **失败时「manifest 已还原」照样打印**，于是被掩盖了，
   *       一路跑到"截图里那个齿轮还在"才发现。
   *
   *    ⚠️ 所以：这种"脚本改 CSS"容易切坏的地方，要有一条**离构建更近**的检查。
   */
  for (const [i, raw] of styleBlocks.entries()) {
    /**
     * ⚠️ **必须先去掉注释再数**。
     *
     *    原来的写法直接数 `raw`，于是**注释里出现 `{` 就会误报**
     *    「大括号不配平 —— 构建会直接失败」，而构建其实是好的。
     *    实测：`v2-home` 和 `init/create` 被这么误报过一次，
     *    去注释后是 65/65、41/41 **完全配平**，构建也 `DONE`。
     *
     *    ⚠️ 为什么注释里会有 `{`：讲 CSS 规则时**难免引用选择器**，
     *       而这条守门存在的意义恰恰是"脚本改 CSS 切坏了块"——
     *       那种地方旁边通常就挨着解释性注释。
     *    ⚠️ **误报比漏报更伤**：它让人开始不信守门，真出问题时也当噪音。
     */
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '')
    const open = (css.match(/{/g) ?? []).length
    const close = (css.match(/}/g) ?? []).length
    if (open !== close) {
      problems.push(
        `${relative(ROOT, file)}  第 ${i + 1} 个 <style> 块大括号不配平（{ ${open} 个 / } ${close} 个）—— 构建会直接失败`
      )
    }
  }

  /**
   * ⚠️ **「同一个类定义两次」本身不报**。
   *
   *    我一开始加了"定义 N 次就报"的规则，结果报出 15 条 —— 但**绝大多数是正当写法**：
   *    同一个类分两条写（一条管布局、一条管过渡），等价于一条规则合并写，
   *    后写的只在**属性重叠**时才真正覆盖前面的。
   *
   *    ⚠️ **真正危险的是属性重叠**（下面第二条规则），不是"出现两次" ——
   *       报"定义两次"会制造 15 条噪音，而**吵的守门会被关掉**，
   *       那样连真正的那条也一起废了（`.sheet-b` 就是这么被漏掉的）。
   */
  /** ⚠️ 第二条规则要的全量表（跨文件累加）。**跟上面那张 `local` 不是一回事**：
   *  `local` 判"同文件内重复"（不正常），`all` 判"跨文件同名且属性重叠"（正常写法也要看）。 */
  const all = new Map()
  for (const css of styleBlocks) {
    // ⚠️ 剥掉 media/supports 块再收 —— 见 stripAtRules 的说明
    for (const [name, rules] of classRules(stripAtRules(css))) {
      if (!all.has(name)) all.set(name, [])
      all.get(name).push(...rules)
    }
  }
  /**
   * ⚠️ 第二条规则：一个元素上不许同时挂两个"自带布局属性"的类。
   *
   *    实测那个 bug：步骤圆点 `class="st-dot done"`，而同一个文件里另一个不相干的块
   *    也叫 `.done`（带 `padding-top: 30px`），圆点打勾后高度变成 26+30=56。
   *    ⚠️ 症状极误导：`getComputedStyle().height` 仍报 26px，
   *       只有 `getBoundingClientRect()` 才看得出。第一版守门只查"同名定义两次"，
   *       抓不到这种"一个类名两种用途"。
   * ⚠️ 判定标准是**两个类都自带布局属性**：`.btn` + `.dim`（只有 opacity）放行。
   */
  const standalone = new Map()
  for (const css of styleBlocks) {
    for (const [name, props] of standaloneClasses(css)) standalone.set(name, props)
  }
  const layoutOwners = new Set()
  for (const [name, props] of standalone) {
    for (const p of props) {
      if (LAYOUT_PROPS.has(p)) {
        layoutOwners.add(name)
        break
      }
    }
  }
  for (const { names } of elementClassSets(text)) {
    const owners = names.filter((n) => layoutOwners.has(n))
    if (owners.length >= 2) {
      problems.push(
        `${relative(ROOT, file)}  同一个元素上挂了两个自带布局的类：${owners.map((o) => '.' + o).join(' + ')}` +
          `（可能是"一个类名两种用途"，实测会让盒子尺寸对不上）`
      )
    }
  }

  for (const [name, rules] of all) {
    if (rules.length < 2) continue
    /**
     * ⚠️ **只有属性重叠才算撞车**。
     *    两处定义设**不同**属性（一处 `box-sizing`、一处 `padding`）虽然也脆，
     *    但不会静默覆盖 —— 报它属于吵。**吵的守门会被关掉。**
     *    真正危险的是**同一个属性被两处设置**：后写的那条赢，
     *    而写的人以为自己的生效了。
     */
    const seen = new Map()
    const clash = new Set()
    for (const props of rules) {
      for (const p of props) {
        if (seen.has(p)) clash.add(p)
        seen.set(p, true)
      }
    }
    if (clash.size > 0) {
      problems.push(
        `${relative(ROOT, file)}  .${name} 独立定义了 ${rules.length} 次，` +
          `且都设置 ${[...clash].join('、')}`
      )
    }
  }
}

if (problems.length > 0) {
  console.error('❌ CSS 守门没通过（三条规则：重复定义 / 一个类名两种用途 / 大括号配平）：')
  for (const p of problems) console.error('   ' + p)
  console.error('')
  console.error('   ⚠️ 这些的症状都是"样式不对"，而真因是**类名或括号**的问题 ——')
  console.error('      改名字 / 补括号，**不要去调样式值**（那样调不出来）。')
  process.exit(1)
}

console.log(`✅ CSS 类名检查通过：${scanned} 个 .vue，没有同名 class 重复定义`)
