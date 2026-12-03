#!/usr/bin/env node
/**
 * 把 10 屏渲染图排成一张 PNG 的中间 HTML。
 *
 * ⚠️ 走「HTML → Chrome 截图 → PNG」而不是图像库拼接：项目零图像依赖，
 *    而 `shot.mjs` 已经能用 CDP 驱动 Chrome，不引入新依赖。
 * 尺寸：截图 500×861（视口 390×844 的 2 倍图），1:1 排 5 列 2 行不做缩放（会糊）。
 *
 * 用法：`--image` 生成 /tmp/board.html（供截图）；不带则生成可交互的 HTML 拼图。
 */

// 什么时候跑：要给文档/演示做"全部页面一览"时。输入：/tmp/shots 下 10 张截图（先跑 shot.mjs）。
// 产出：--image → /tmp/board-image.html（再用 shot.mjs 截成 PNG）；不带 → prototype/all-pages-board.html。
// 缺图直接 exit 1，不会生成半张拼图。
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const SHOTS = '/tmp/shots'
const IMAGE_MODE = process.argv.includes('--image')

// 分组与文案取自 docs/前端设计.md §1「页面清单（P0 共 9 页）」
const SCREENS = [
  { f: 'home', n: '首页「园子」', r: 'pages/home/index', g: '主流程入口' },
  { f: 'capture', n: '拍照', r: 'pages/capture/index', g: '主流程入口' },
  { f: 'result-real', n: '识别结果', r: 'pages/result/index', g: '识别 · 模态' },
  { f: 'trees', n: '园 / 树列表', r: 'pages/trees/index', g: '园与树' },
  { f: 'tree-detail', n: '单株时间线', r: 'pages/tree-detail/index', g: '园与树' },
  { f: 'block', n: '片区详情', r: 'pages/block/index', g: '园与树' },
  { f: 'tree-create', n: '拍照建档', r: 'pages/tree-create/index', g: '园与树' },
  { f: 'knowledge', n: '知识库', r: 'pages/knowledge/index', g: '查阅与设置' },
  { f: 'remind', n: '提醒', r: 'pages/remind/index', g: '查阅与设置' },
  { f: 'settings', n: '我的', r: 'pages/settings/index', g: '查阅与设置' },
]

const cards = []
for (const s of SCREENS) {
  const p = `${SHOTS}/${s.f}.png`
  if (!existsSync(p)) {
    console.error(`缺图：${p}`)
    process.exit(1)
  }
  cards.push({ ...s, src: 'data:image/png;base64,' + readFileSync(p).toString('base64') })
}

const now = new Date().toISOString().slice(0, 16).replace('T', ' ')

const TOKENS = `
  --ink:#15201a; --ink2:#34443b; --muted:#56625a; --faint:#7b857e;
  --line:#e4e1d8; --bg:#f4f2ec; --soft:#efede6; --card:#ffffff;
  --primary:#1b5a39; --warn:#7f4506; --warn-bg:#fbefd9;
  --r-card:16px; --r-sm:10px; --r-pill:999px;
  --shadow-phone:0 2px 6px rgba(21,32,26,.10), 0 16px 32px -14px rgba(21,32,26,.34);
  --ui:-apple-system,"PingFang SC","HarmonyOS Sans SC","MiSans","Noto Sans SC","Microsoft YaHei",sans-serif;
`

// ── 图片版：固定画布，1:1 排 5×2，无交互 ──
const imageHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>石榴生长识别 App · 全部页面</title>
<style>
:root{${TOKENS}}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{width:2684px;background:var(--bg);color:var(--ink);
     font-family:var(--ui);-webkit-font-smoothing:antialiased}
.head{padding:40px 20px 8px}
.head h1{margin:0 0 10px;font-size:40px;font-weight:800;letter-spacing:-.02em;line-height:1.1}
.head .sub{margin:0;font-size:17px;color:var(--ink2);line-height:1.5}
.head .sub b{color:var(--ink)}
.head .meta{margin:14px 0 0;font-size:15px;color:var(--muted)}
.rowlabel{margin:22px 20px 10px;font-size:20px;font-weight:800;color:var(--ink);
          display:flex;align-items:center;gap:12px}
.rowlabel::after{content:"";flex:1;height:1px;background:var(--line)}
.grid{display:grid;grid-template-columns:repeat(5,500px);gap:16px;padding:0 20px}
figure{margin:0;width:500px}
.shot{border-radius:var(--r-card);overflow:hidden;background:var(--card);
      box-shadow:var(--shadow-phone)}
.shot img{display:block;width:500px;height:861px}
figcaption{padding:10px 2px 0}
figcaption .nm{font-size:18px;font-weight:800;color:var(--ink);display:block;letter-spacing:-.01em}
figcaption .rt{font-size:13px;color:var(--faint);display:block;margin-top:1px;
               font-family:ui-monospace,"SF Mono",Menlo,monospace}
.foot{margin:26px 20px 0;padding:16px 20px;background:var(--warn-bg);
      border-left:4px solid var(--warn);border-radius:0 var(--r-card) var(--r-card) 0;
      font-size:16px;line-height:1.6;color:var(--warn)}
.foot b{color:var(--warn)}
.tail{padding:0 20px 36px}
</style></head>
<body>
<div class="head">
  <h1>石榴生长识别 App · 全部 ${cards.length} 屏</h1>
  <p class="sub">当前代码跑出来的<b>真实界面</b>，不是设计稿。每张抓自 <b>dist/build/h5</b> 构建产物，
     等 600ms 出场动画播完再拍。分组取自 <b>docs/前端设计.md</b> §1 页面清单。</p>
  <p class="meta">视口 390×844（2 倍图）｜ 构建 H5 · uni-app 3.0.0-alpha ｜ 截图 ${now}</p>
</div>
<div class="rowlabel">主流程与识别</div>
<div class="grid">
${cards.slice(0, 5).map(cardImage).join('\n')}
</div>
<div class="rowlabel">园与树 · 查阅与设置</div>
<div class="grid">
${cards.slice(5).map(cardImage).join('\n')}
</div>
<div class="foot">
  <b>看图时请对照两件事：</b>① 这是 <b>H5 端</b>，工程目前也只配了 H5（manifest.json 无 mp-weixin 键），
  小程序端会长什么样<b>未验证</b>；
  ② <b>正文字号仍有 70% 低于 18px</b>（docs/前端设计.md §5 要求 ≥18sp），这条还没修，
  是这些图里最该先解决的问题。
</div>
<div class="tail"></div>
</body></html>`

/**
 * 图片版里的一屏：图 + 标题 + 路由。
 * @param c SCREENS 里的一项（已被补上 base64 的 src）
 * @returns 一段 figure 标签字符串
 */
function cardImage(c) {
  return `  <figure>
    <div class="shot"><img src="${c.src}" alt="${c.n}" width="500" height="861"></div>
    <figcaption><span class="nm">${c.n}</span><span class="rt">${c.r}</span></figcaption>
  </figure>`
}

// ── 交互版：原来自适应 HTML 拼图（保留，供在线看细节） ──
const groups = [...new Set(cards.map((c) => c.g))]
const webHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>石榴生长识别 App · 全部页面拼图</title>
<style>
:root{${TOKENS}}
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--ink);font-family:var(--ui);font-size:18px;line-height:1.6;
     -webkit-font-smoothing:antialiased}
.wrap{max-width:1720px;margin:0 auto;padding:0 28px}
header{padding:56px 0 8px}
h1{font-size:44px;line-height:1.14;letter-spacing:-.02em;margin:0 0 16px;font-weight:800}
.lede{font-size:19px;color:var(--ink2);max-width:70ch;margin:0 0 24px}
.lede b{color:var(--ink)}
.meta{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 8px;padding:0;list-style:none}
.meta li{background:var(--card);border:1px solid var(--line);border-radius:var(--r-sm);
         padding:8px 14px;font-size:15px;color:var(--ink2)}
.meta b{color:var(--ink)}
h2{font-size:26px;font-weight:800;margin:52px 0 6px;display:flex;align-items:center;gap:12px}
h2 .gno{background:var(--primary);color:#fff;font-size:15px;font-weight:700;
        padding:3px 12px;border-radius:var(--r-pill);white-space:nowrap}
h2::after{content:"";flex:1;height:1px;background:var(--line)}
.board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:38px 26px;
       padding-bottom:56px;justify-items:center}
@media (max-width:1100px){.board{grid-template-columns:repeat(2,minmax(0,1fr))}}
figure{margin:0;width:100%;max-width:390px}
figcaption{font-size:19px;font-weight:800;margin:0 0 12px}
figcaption .rt{display:block;font-size:14px;color:var(--faint);font-weight:400;
               font-family:ui-monospace,"SF Mono",Menlo,monospace;word-break:break-all}
.phone{position:relative;width:100%;aspect-ratio:390/844;border:1px solid var(--line);
       border-radius:var(--r-card);overflow:hidden;background:var(--card);box-shadow:var(--shadow-phone)}
.phone img{position:absolute;inset:0;display:block;width:100%;height:100%}
</style></head>
<body><div class="wrap">
<header>
  <h1>${cards.length} 屏，看整体</h1>
  <p class="lede">当前代码跑出来的<b>真实界面</b>，不是设计稿。抓自 <b>dist/build/h5</b>，
     等 600ms 出场动画播完再拍。</p>
  <ul class="meta"><li>构建：<b>H5（uni-app 3.0.0-alpha）</b></li>
  <li>视口：<b>390×844</b></li><li>截图：<b>${now}</b></li></ul>
</header>
${groups
  .map((g, i) => {
    const items = cards.filter((c) => c.g === g)
    return `<h2><span class="gno">${i + 1}</span>${g}</h2>
<div class="board">
${items
  .map(
    (c) => `  <figure>
    <figcaption>${c.n}<span class="rt">${c.r}</span></figcaption>
    <div class="phone"><img src="${c.src}" alt="${c.n}"></div>
  </figure>`,
  )
  .join('\n')}
</div>`
  })
  .join('\n')}
</div></body></html>`

if (IMAGE_MODE) {
  writeFileSync('/tmp/board-image.html', imageHtml)
  console.log('已生成 /tmp/board-image.html（固定画布 2684 宽，供截图）')
} else {
  writeFileSync('prototype/all-pages-board.html', webHtml)
  console.log('已生成 prototype/all-pages-board.html')
}
