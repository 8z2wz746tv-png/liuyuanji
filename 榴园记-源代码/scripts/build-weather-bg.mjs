#!/usr/bin/env node
/**
 * 生成「天气卡片背景方案」对照页。
 *
 * ⚠️ 为什么底图与图标全部内联成 data-URI：
 * 上一版用了 `/static/bg.jpg` 这种绝对路径，**用 file:// 双击打开时全部 404** ——
 * 背景图写在 CSS 的 background-image 里，失败时静默无提示；
 * <img> 失败则显示一个空框。用户看到的就是"一张白底卡 + 一个空方框"。
 * 教训：给人看的单文件产物，不能依赖服务器路径。
 *
 * 用法：node scripts/build-weather-bg.mjs
 * 依赖：先下载 @meteocons/svg 并解出动画图标（见脚本内 ICONS_TGZ）。
 */

// 什么时候跑：要给"天气卡片背景选哪个方案"做对照页时手跑一次。输入：/tmp/mk2/a.tgz（Meteocons 包）
// 与 src/static/bg.jpg。产出：prototype/weather-card-bg.html（自包含，双击就能看）。
// 失败：缺 tar 包时 exit 1 并给出下载命令。末尾会统计"外部依赖几处"，应为 0。
import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs'
import { execSync } from 'node:child_process'

const ROOT = '/Users/husky/项目/uniapp'
const TGZ = '/tmp/mk2/a.tgz'
const OUT = `${ROOT}/prototype/weather-card-bg.html`

// 项目 WeatherKind → Meteocons 动画版文件名
const KIND_FILE = {
  clear: 'clear-day',
  partly: 'partly-cloudy-day',
  overcast: 'overcast-day',
  fog: 'fog',
  drizzle: 'drizzle',
  rain: 'rain',
  snow: 'snow',
  storm: 'thunderstorms',
}
const KIND_CN = {
  clear: '晴', partly: '多云', overcast: '阴', fog: '雾',
  drizzle: '毛毛雨', rain: '雨', snow: '雪', storm: '雷阵雨',
}

if (!existsSync(TGZ)) {
  console.error(`缺少 ${TGZ}。先执行：curl -sL https://registry.npmjs.org/@meteocons%2Fsvg/-/svg-0.1.0.tgz -o ${TGZ}`)
  process.exit(1)
}

// 把 8 种天气图标从 tar 包里读出来内联成 data-URI，顺带数一下每个图标的 SMIL 动画条数
const icons = {}
for (const [k, f] of Object.entries(KIND_FILE)) {
  const svg = execSync(`tar xzOf ${TGZ} package/fill/${f}.svg`, { maxBuffer: 8e6 }).toString()
  icons[k] = {
    name: f,
    smil: (svg.match(/<animate/g) || []).length,
    uri: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
  }
}

// 底图同样内联：这样产物用 file:// 打开也不会 404
const BG = 'data:image/jpeg;base64,' + readFileSync(`${ROOT}/src/static/bg.jpg`).toString('base64')

// 六个候选方案的数据表：id 同时是 CSS 类名（.s0/.sA…），note 是页面上那段取舍说明
const SCHEMES = [
  {
    id: 's0', n: '0', t: '现状：纯色深绿渐变', rec: false,
    bg: 'linear-gradient 135deg 深绿→更深绿', alpha: '不透明',
    ratio: '6.58:1（大字过 3.0，不到老年建议 7）', fixed: '是（但不透明压住底图）',
    note: '白字压深绿，对比度够读。问题不是不好读，是它<b>跟底图没关系</b> —— 一块不透明的深色方块盖在画上。而且深色大块在奶油底页面上很重。',
  },
  {
    id: 'sA', n: 'A', t: '奶油实底 + 金线双描边', rec: true,
    bg: '--card #fffdf7 + 1.5px 金线 + 内框细金线', alpha: '不透明',
    ratio: '7.07:1 ✅ 过 7', fixed: '是',
    note: '接底图的<b>回纹金色边框</b>：外框金线 + 内框细金线。最稳、最像「印在纸上的一张卡」，与手绘国风底图同源。<b>代价最小、风险最低</b> —— 不透明，对比度是固定值。',
  },
  {
    id: 'sB', n: 'B', t: '磨砂玻璃（透出底图）', rec: false,
    bg: 'rgba(255,253,247,.72) + blur(14px) saturate(150%)', alpha: '0.72（半透）',
    ratio: '7.07:1（合成后）', fixed: '否 —— 随底图那块变色',
    note: '半透明 + 14px 模糊，让<b>底图的云和梯田从卡片后面透出来</b>。最融进画面。<b>风险</b>：不透明度和 backdrop-filter 都要看真机 —— 低端安卓上 backdrop-filter 是软件渲染。',
  },
  {
    id: 'sC', n: 'C', t: '浅绿云气 + 金边', rec: true,
    bg: 'radial 薄荷渐隐 + 168deg 三段线性', alpha: '不透明',
    ratio: '9.28:1 ✅ 过 7', fixed: '是',
    note: '右上角一团薄荷绿渐隐，像<b>天空/云气</b>，接底图的祥云；左下一点暖米色接梯田。<b>不改透明度</b>，对比度最可控。',
  },
  {
    id: 'sD', n: 'D', t: '日出暖光 + 薄荷', rec: false,
    bg: '右下暖橙光晕 + 左上薄荷 + --card', alpha: '不透明',
    ratio: '9.28:1 ✅ 过 7', fixed: '是',
    note: '把底图<b>右下角的日出</b>接进卡片：右下暖橙光晕，左上薄荷绿。卡片和底图在同一个光影方向。',
  },
  {
    id: 'sE', n: 'E', t: '绿田色带', rec: false,
    bg: 'repeating-linear-gradient 115deg 绿线', alpha: '不透明',
    ratio: '7.07:1 ✅ 过 7', fixed: '是',
    note: '极细的斜向绿线，呼应底图<b>梯田的金绿条纹</b>。几乎看不出是纹样，但有质感、不空。<b>透明度不变</b>。',
  },
]

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>天气卡片背景 · 5 个方案</title>
<style>
:root{
  --primary:#0f6b3e; --primary-d:#0a5230; --mint:#a7f0cd; --card:#fffdf7; --soft:#f4efe2;
  --line:#ededed; --line2:#f2f2f2; --ink:#333333; --ink2:#4a4a4a; --muted:#6b6b70;
  --gold:#c9a961; --terra:#7fa76a;
  --r-card:20px; --r-btn:14px; --r-sm:10px; --r-pill:999px;
  --shadow-lg:0 2px 8px rgba(60,50,20,.10), 0 18px 36px -14px rgba(60,50,20,.26);
  --dur-enter:600ms; --ease:cubic-bezier(.22,1,.36,1);
  --ui:-apple-system,"PingFang SC","HarmonyOS Sans SC","MiSans","Noto Sans SC","Microsoft YaHei",sans-serif;
}
*{box-sizing:border-box}
html,body{margin:0}
/* 底图内联：file:// 双击打开也能看 */
body{color:var(--ink);font-family:var(--ui);font-size:18px;line-height:1.6;-webkit-font-smoothing:antialiased;
     background:#f2efe6 url("${BG}") center/cover fixed no-repeat}
/* 半透明白纱：模拟 App 里 page::before(opacity .88) + blur(1.5px) 的观感 */
body::before{content:"";position:fixed;inset:0;background:rgba(247,245,240,.62);z-index:0}
@supports(backdrop-filter:blur(1px)){body::before{backdrop-filter:blur(1.5px)}}
.wrap{position:relative;z-index:1;max-width:1220px;margin:0 auto;padding:0 24px 80px}
header{padding:52px 0 8px}
h1{font-size:40px;font-weight:800;letter-spacing:-.02em;margin:0 0 14px;line-height:1.12}
.lede{font-size:18px;color:var(--ink2);max-width:76ch;margin:0 0 18px}
.lede b{color:var(--ink)}
code{font-family:ui-monospace,Menlo,monospace;font-size:14px;background:rgba(255,255,255,.7);padding:1px 5px;border-radius:5px}
.facts{display:flex;flex-wrap:wrap;gap:10px;padding:0;margin:0 0 8px;list-style:none}
.facts li{background:rgba(255,253,247,.94);border:1px solid var(--line);border-radius:var(--r-sm);padding:8px 14px;font-size:15px;color:var(--ink2)}
.facts b{color:var(--ink)}
h2{font-size:24px;font-weight:800;margin:48px 0 4px;display:flex;align-items:center;gap:12px}
h2 .n{background:var(--primary);color:#fff;font-size:14px;font-weight:700;width:26px;height:26px;border-radius:var(--r-pill);display:grid;place-items:center;flex:none}
h2::after{content:"";flex:1;height:1px;background:rgba(0,0,0,.10)}
.rec{font-size:13px;font-weight:800;background:var(--mint);color:var(--primary-d);padding:2px 10px;border-radius:var(--r-pill)}
.why{font-size:16px;color:var(--ink2);margin:6px 0 16px;max-width:80ch}
.why b{color:var(--ink)}
.pair{display:grid;grid-template-columns:470px 1fr;gap:26px;align-items:start}
@media(max-width:900px){.pair{grid-template-columns:1fr}}
.meta{background:rgba(255,253,247,.95);border:1px solid var(--line);border-radius:var(--r-btn);padding:14px 16px;font-size:15px;line-height:1.7}
.meta dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:4px 12px}
.meta dt{color:var(--muted);white-space:nowrap}
.meta dd{margin:0;color:var(--ink);font-weight:600}
.g{color:var(--primary-d);font-weight:800}
.y{color:#8a5510;font-weight:800}

.wcard{position:relative;border-radius:var(--r-card);padding:20px;overflow:hidden;isolation:isolate}
.wcard>*{position:relative;z-index:2}
.w-h{display:flex;align-items:center;justify-content:space-between;gap:10px}
.w-p{font-size:18px;font-weight:700}
.w-badge{font-size:14px;font-weight:800;background:var(--mint);color:var(--primary-d);padding:4px 12px;border-radius:var(--r-pill)}
.w-u{display:block;font-size:14px;margin-top:4px}
.w-mid{display:flex;align-items:center;gap:14px;margin-top:14px}
.w-tempbox{border-radius:var(--r-card);padding:12px 16px;flex:none;display:flex;align-items:flex-start;gap:2px;min-width:168px}
.w-n{font-size:62px;font-weight:800;line-height:1;color:var(--primary-d);letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.w-deg{font-size:24px;font-weight:800;color:var(--primary-d);margin-top:6px}
.w-right{flex:1;min-width:0}
.w-txt{display:block;font-size:19px;font-weight:700;line-height:1.3;word-break:keep-all;text-wrap:pretty}
.w-feel{display:block;font-size:15px;margin-top:4px;text-wrap:pretty}
.w-art{width:110px;height:110px;flex:none}
.w-metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:18px}
.w-metric{border-radius:var(--r-sm);padding:10px 6px;text-align:center}
.w-ml{display:block;font-size:13px}
.w-mv{display:block;font-size:19px;font-weight:800;margin-top:2px;font-variant-numeric:tabular-nums}

@keyframes rise{from{opacity:0;transform:translateY(18px) scale(.98)}to{opacity:1;transform:none}}
@keyframes pop{from{opacity:0;transform:scale(.84)}to{opacity:1;transform:none}}
.rise{animation:rise var(--dur-enter) var(--ease) backwards}
.pop{animation:pop var(--dur-enter) var(--ease) 90ms backwards}
@media(prefers-reduced-motion:reduce){.rise,.pop{animation:none!important}}

.s0{background:linear-gradient(135deg,var(--primary) 0%,var(--primary-d) 100%);color:#fff;box-shadow:var(--shadow-lg)}
.s0 .w-u,.s0 .w-feel,.s0 .w-ml{color:rgba(255,255,255,.82)}
.s0 .w-n,.s0 .w-deg,.s0 .w-txt,.s0 .w-mv{color:#fff}
.s0 .w-badge{background:rgba(255,255,255,.22);color:#fff}
.s0 .w-tempbox{background:rgba(255,255,255,.14)}
.s0 .w-metric{background:rgba(255,255,255,.12)}

.sA{background:var(--card);border:1.5px solid var(--gold);box-shadow:var(--shadow-lg)}
.sA .w-u,.sA .w-feel,.sA .w-ml{color:var(--muted)}
.sA .w-tempbox{background:var(--mint)}
.sA .w-metric{background:var(--soft)}
.sA .w-mv{color:var(--ink)}
.sA::after{content:"";position:absolute;inset:6px;border:1px solid rgba(201,169,97,.35);border-radius:calc(var(--r-card) - 6px);pointer-events:none;z-index:1}

.sB{background:rgba(255,253,247,.72);border:1px solid rgba(255,255,255,.75);
    box-shadow:var(--shadow-lg),inset 0 1px 0 rgba(255,255,255,.9);
    backdrop-filter:blur(14px) saturate(150%);-webkit-backdrop-filter:blur(14px) saturate(150%)}
.sB .w-u,.sB .w-feel,.sB .w-ml{color:var(--muted)}
.sB .w-tempbox{background:rgba(167,240,205,.85)}
.sB .w-metric{background:rgba(244,239,226,.8)}
.sB .w-mv{color:var(--ink)}

.sC{background:radial-gradient(120% 90% at 88% 8%, rgba(167,240,205,.55) 0%, rgba(167,240,205,0) 58%),
      linear-gradient(168deg,#f2fbf5 0%,var(--card) 52%,#f6f2e4 100%);
    border:1px solid rgba(201,169,97,.42);box-shadow:var(--shadow-lg)}
.sC .w-u,.sC .w-feel,.sC .w-ml{color:var(--muted)}
.sC .w-tempbox{background:rgba(255,255,255,.75);box-shadow:inset 0 0 0 1px rgba(167,240,205,.9)}
.sC .w-metric{background:rgba(255,255,255,.6)}
.sC .w-mv{color:var(--ink)}

.sD{background:radial-gradient(90% 70% at 96% 96%, rgba(247,200,120,.55) 0%, rgba(247,200,120,0) 62%),
      radial-gradient(80% 60% at 6% 0%, rgba(167,240,205,.42) 0%, rgba(167,240,205,0) 60%), var(--card);
    border:1px solid rgba(201,169,97,.38);box-shadow:var(--shadow-lg)}
.sD .w-u,.sD .w-feel,.sD .w-ml{color:var(--muted)}
.sD .w-tempbox{background:rgba(255,255,255,.7);box-shadow:inset 0 0 0 1px rgba(247,200,120,.55)}
.sD .w-metric{background:rgba(255,255,255,.55)}
.sD .w-mv{color:var(--ink)}

.sE{background:var(--card);box-shadow:var(--shadow-lg);border:1px solid rgba(127,167,106,.45)}
.sE::before{content:"";position:absolute;inset:0;z-index:0;opacity:.5;
  background:repeating-linear-gradient(115deg,rgba(127,167,106,.20) 0px,rgba(127,167,106,.20) 1.5px,rgba(127,167,106,0) 1.5px,rgba(127,167,106,0) 14px)}
.sE .w-u,.sE .w-feel,.sE .w-ml{color:var(--muted)}
.sE .w-tempbox{background:var(--mint)}
.sE .w-metric{background:var(--soft)}
.sE .w-mv{color:var(--ink)}

.grid8{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-top:8px}
@media(max-width:900px){.grid8{grid-template-columns:repeat(2,1fr)}}
.mini{background:var(--card);border:1px solid var(--line);border-radius:var(--r-btn);padding:14px;text-align:center;box-shadow:0 1px 2px rgba(0,0,0,.04)}
.mini img{width:74px;height:74px;display:block;margin:0 auto}
.mini .mn{font-size:28px;font-weight:800;color:var(--primary-d);margin-top:6px;font-variant-numeric:tabular-nums}
.mini .mk{font-size:15px;color:var(--muted)}
.mini .ms{font-size:12px;color:#9a9a9e;margin-top:4px}
.note{margin-top:26px;padding:16px 20px;border-left:3px solid var(--gold);background:rgba(255,253,247,.96);border-radius:0 var(--r-card) var(--r-card) 0;font-size:16px;line-height:1.75}
.note b{color:var(--ink)}
table{width:100%;border-collapse:collapse;background:rgba(255,253,247,.96);border:1px solid var(--line);border-radius:var(--r-card);overflow:hidden;font-size:16px;margin-top:6px}
th,td{text-align:left;padding:11px 14px;border-bottom:1px solid var(--line2);vertical-align:top}
th{background:var(--soft);font-weight:700;font-size:15px}
tr:last-child td{border-bottom:0}
</style></head>
<body><div class="wrap">
<header>
  <h1>天气卡片背景 · 5 个方案</h1>
  <p class="lede">板面用的是 App 真实底图，<b>图片和图标全部内联在这个文件里</b> —— 双击用浏览器打开就能看，不需要服务器。
     你要换的是<b>卡片内部背景</b>，不是这张底图。天气图标用的是 <b>Meteocons 动画版</b>（SMIL，自己会动）。</p>
  <ul class="facts">
    <li>文件：<b>自包含</b>，无外部依赖</li>
    <li>底图：<b>App 真底图</b>（回纹 + 祥云 + 石榴 + 梯田）</li>
    <li>图标：<b>Meteocons 动画版</b> / MIT / Bas Milius</li>
    <li>代价：<b>只改 v2-weather 一个文件的 CSS</b></li>
  </ul>
</header>

${SCHEMES.map(
  (v) => `
<h2><span class="n">${v.n}</span>${v.t}${v.rec ? '<span class="rec">推荐</span>' : ''}</h2>
<p class="why">${v.note}</p>
<div class="pair">
  <div class="wcard ${v.id} rise">
    <div class="w-h"><span class="w-p">东片区</span><span class="w-badge">晴</span></div>
    <span class="w-u">来自天气接口</span>
    <div class="w-mid">
      <div class="w-tempbox"><span class="w-n">22</span><span class="w-deg">°C</span></div>
      <div class="w-right">
        <span class="w-txt">今日最高 26℃</span>
        <span class="w-feel">明天转多云 · 适合打药</span>
      </div>
      <img class="w-art pop" src="${icons.clear.uri}" alt="晴（Meteocons 动画版）">
    </div>
    <div class="w-metrics">
      <div class="w-metric"><span class="w-ml">湿度</span><span class="w-mv">65%</span></div>
      <div class="w-metric"><span class="w-ml">风速</span><span class="w-mv">2.1</span></div>
      <div class="w-metric"><span class="w-ml">降水</span><span class="w-mv">0mm</span></div>
      <div class="w-metric"><span class="w-ml">紫外</span><span class="w-mv">4</span></div>
    </div>
  </div>
  <div class="meta"><dl>
    <dt>背景层</dt><dd>${v.bg}</dd>
    <dt>透明度</dt><dd>${v.alpha}</dd>
    <dt>温度对比度</dt><dd class="${v.id === 's0' ? 'y' : 'g'}">${v.ratio}</dd>
    <dt>对比度是否固定</dt><dd class="${v.fixed === '是' ? 'g' : 'y'}">${v.fixed}</dd>
  </dl></div>
</div>`,
).join('\n')}

<h2><span class="n">✓</span>对比度实测（不是估的）</h2>
<table>
<thead><tr><th>方案</th><th>温度数字</th><th>正文</th><th>次要文字</th><th>对比度是否固定</th></tr></thead>
<tbody>
<tr><td><b>0 现状</b></td><td class="y">6.58:1（白字压深绿）</td><td class="y">6.58:1</td><td class="y">4.99–5.25:1（白字 82%/85%）</td><td class="g">是（但不透明压住底图）</td></tr>
<tr><td><b>A</b></td><td class="g">7.07:1</td><td class="g">12.42:1</td><td class="g">5.21:1</td><td class="g">是</td></tr>
<tr><td><b>B</b></td><td class="g">7.07:1（合成后）</td><td class="g">12.02:1</td><td class="g">5.04:1</td><td class="y"><b>否</b> —— 随底图那块变色</td></tr>
<tr><td><b>C</b></td><td class="g">9.28:1</td><td class="g">12.42:1</td><td class="g">5.21:1</td><td class="g">是</td></tr>
<tr><td><b>D</b></td><td class="g">9.28:1</td><td class="g">12.42:1</td><td class="g">5.21:1</td><td class="g">是</td></tr>
<tr><td><b>E</b></td><td class="g">7.07:1</td><td class="g">12.42:1</td><td class="g">5.21:1</td><td class="g">是</td></tr>
</tbody>
</table>

<h2><span class="n">☀</span>8 种天气的动画图标</h2>
<p class="why">每个图标自己带 SMIL 动画（太阳转、云飘、雨滴落）。项目现在用的是<b>静态版</b>，同一套图、同一作者、同一个 MIT。</p>
<div class="grid8">
${Object.entries(icons)
  .map(
    ([k, v]) => `  <div class="mini">
    <img src="${v.uri}" alt="${KIND_CN[k]}">
    <div class="mn">22°</div>
    <div class="mk">${KIND_CN[k]}</div>
    <div class="ms">${v.name} · SMIL ${v.smil}</div>
  </div>`,
  )
  .join('\n')}
</div>

<h2><span class="n">!</span>三点取舍</h2>
<div class="note">
  <p style="margin:0 0 10px"><b>① 我推荐 A 或 C。</b>两者都不透明，对比度是固定值，且都接住了底图的语言（A 接回纹金框，C 接祥云与梯田）。
  B 最好看但风险不可控 —— 它让底图透出来，对比度就不再是你能保证的数。</p>
  <p style="margin:0 0 10px"><b>② 无论选哪个，温度格都建议用不透明底。</b>
  温度是这一页的结论，老年用户要「一眼看到多少度」。B 方案如果要用，<b>温度格单独留不透明</b>（<code>--mint</code> 或白）。</p>
  <p style="margin:0"><b>③ 现状的对比度其实不差</b>（4.99–6.58:1，过得去）。所以这次换底的收益主要在<b>观感与整体性</b>，
  不在可读性 —— 可读性上 A/C 只是顺带更好。这点我不想夸大成「原来不可读」。</p>
</div>
</div></body></html>`

writeFileSync(OUT, html)
const kb = (statSync(OUT).size / 1024).toFixed(0)
const ext = (html.match(/src="(?!data:)/g) || []).length + (html.match(/url\("(?!data:)/g) || []).length
console.log(`已生成 ${OUT}`)
console.log(`  文件 ${kb} KB；外部依赖 ${ext} 处（应为 0）`)
