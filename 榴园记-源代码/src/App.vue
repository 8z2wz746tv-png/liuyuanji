<script setup lang="ts">
/**
 * 应用入口。uni-app 约定：App.vue 不写视图元素，页面由 pages.json 决定。
 *
 * ⚠️ 启动时**先渲染、恢复会话在后台跑**，不阻塞首屏。
 *    例外：access token 只在内存，不恢复的话每次刷新都被当成没登录、踢回登录页。
 * ⚠️ 「配了后端但没登录 → 清空演示数据」那一步是**同步**的，
 *    不能等网络，否则那几百毫秒里显示的是假数据。
 */
import { onLaunch } from '@dcloudio/uni-app'

import { refreshKb } from '@/store'
import { ensureEndpoint } from '@/services/backend/endpoint'
import { restoreSessionOnLaunch } from '@/store/session'


onLaunch(() => {
  /**
   * ⚠️ **启动就先探一次后端地址**（不 await，首屏不等网络）。
   *    App 里的地址是构建时写死的，现场换 Wi-Fi / 路由器换网段就过期了；
   *    这一步会依次试「上次的地址 → 构建时的地址 → 10.0.2.2 → 127.0.0.1」，
   *    把通的那个记下来，后面所有请求都用它。
   */
  void ensureEndpoint()

  // ⚠️ 恢复会话失败会自己把 `sessionState` 置成 anonymous，页面据此显示"去登录"
  void restoreSessionOnLaunch()

  /**
   * ⚠️ **知识库在 `onLaunch` 拉，不在页面里**。原来两头都断：后端没有 `/api/v1/kb`
   *    路由、也没有任何地方调 `refreshKb()` —— 农户看到的永远是包里那几条。
   *
   *    ⚠️ 不放页面 `onShow`：它**不需要登录**（包是公开已签名的），
   *       而首页压根没调 `refreshAndReload`（那个有登录门槛），放页面里会漏。
   *       放 `refreshAndReload` 里实测**一次都没跑到**。
   *    ⚠️ **不 await**：拿不到不该拖住首屏（P0-5）。失败时 `store.kb.status` 写原因，
   *       页面照旧用包里那份 —— 那是降级，不是"没有建议"。
   */
  void refreshKb()
})
</script>

<style>
/* ── 设计令牌的唯一出处。改这里，全局跟着变。 ──
   每一对"字色 × 底色"的对比度都用 WCAG 公式算过（docs/前端设计.md §12），
   改色值必须重算，不许凭眼睛：户外强光下看着够的颜色，算出来常常不到 4.5:1。 */
/**
 * 全局底图。两层：`::before` 铺图（透明度 0.22）+ `::after` 盖白（0.55），
 * 都 `pointer-events: none` 不挡点击，`fixed` 让它不跟着滚。
 * ⚠️ 页面根 `.page` 必须透明，否则不透明的 `var(--surface)` 会把底图整个盖住 ——
 *    只改页面根，弹窗和输入框不动。
 */
page::before {
  content: '';
  position: fixed;
  inset: 0;
  background-image: url('/static/bg.jpg');
  background-size: cover;
  background-position: center;
  /* ⚠️ 2026-10-14 换成真正的底图（image/底图.png）后用 0.88。
     那张是**专门画的背景**：回纹边框 + 祥云 + 石榴枝 + 梯田，
     中间大片留白就是给内容留的 —— 所以不需要压太狠，压狠了边框和梯田就白画了。
     ⚠️ 这层 opacity 和下面 ::after 的白是**叠乘**的（0.22 × 0.45 ≈ 10%，实测看不见）。 */
  opacity: 0.88;
  /* ⚠️ 2026-10-14 用户要求"加一点点模糊"：1.5px 就够了 ——
     再大底图上的回纹边框和梯田就糊成一片，等于白画。 */
  filter: blur(1.5px);
  pointer-events: none;
  /* ⚠️ 必须是 -1：写 0 的话这个 fixed 伪元素会**压在内容上面**
     （页面内容是普通流、没有定位），实测整页被糊住看不清。 */
  z-index: -1;
}
page::after {
  content: '';
  position: fixed;
  inset: 0;
  /* 白滤镜：底图本身已经够淡，这里只压 0.15 提一点文字底 */
  background: rgba(255, 255, 255, 0.15);
  pointer-events: none;
  z-index: -1;
}

/**
 * 标题首字下划线。
 *
 * 用法：`<text class="h2"><text class="h2-f">主</text>要功能</text>`
 *
 * ⚠️ **用绝对定位的 ::after，不是 border-bottom** —— 用户明确要求"不能影响布局"。
 *    border-bottom 会给行盒加高度，标题所在的 flex 行会被顶下去；
 *    ::after 脱离文档流，占位为零。
 */
.h2-f {
  position: relative;
}
.h2-f::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -4px;
  height: 3px;
  border-radius: 2px;
  background: var(--primary);
}

/**
 * ⚠️ 2026-10-14 隐藏滚动条。
 *    起因：用户截图里页眉右上角的圆按钮"伸出去了"，跟内容区右边缘不齐。
 *    量下来**两边都是 16px** —— 真正的原因是**浏览器滚动条占了约 15px**：
 *    内容区被挤窄，而页眉按钮按窗口算，于是看起来突出一截。
 *    手机上本来也不该有滚动条，直接隐藏，两端就都对齐了。
 */
::-webkit-scrollbar {
  width: 0;
  height: 0;
  display: none;
}

page {
  /* ⚠️ 滚动条隐藏**必须写在这个块里** —— 不能另起一个 `page { }`：
     check-contrast.mjs 拿正则匹配**第一个** `page { ... }` 当令牌块读色值，
     多一个空的它就读不到，守门直接抛错崩掉（实测）。 */
  scrollbar-width: none;
  -ms-overflow-style: none;

  /* ══════════════════════════════════════════════════════════════
     配色
     ⚠️ 规格里两个色**按原值用不够对比度**，各压暗了一档（色相不变）：
        · 白字 on #26C37B = 2.29:1（正文要 4.5）→ 按钮底改 #14874F = 4.56:1
        · #8E8E93 on 白   = 3.26:1（正文要 4.5）→ 次要文字改 #6B6B70 = 5.30:1
     其余原值保留。每一对都由 scripts/check-contrast.mjs 守门。
     ══════════════════════════════════════════════════════════════ */

  /* ── 两个绿，分工不能混 ──
     守门要求 `--primary` **既能当白底上的字、又能当白字的底**（两头都要 ≥4.5:1），
     那就只能是深绿 —— 规格里的 #26C37B 太亮，白字压上去只有 2.29:1。
     所以拆成：
       --brand    亮绿。**只做背景和装饰**，配深色文字。
       --primary  动作绿。按钮底（配白字）、白底上的绿字、绿底上的图标。
       --primary-d 更深的，给需要 7:1 的地方（拍照页模式按钮）。
     `--brand` 就是规格里的"主品牌绿"，只是不再拿去当按钮底。 */
  --brand: #26c37b;
  --brand-d: #14874f;
  --primary: #0f6b3e;
  --primary-d: #0a5230;
  --primary-s: #e6f8ef;
  /* 浅薄荷：天气图标、浅色装饰 */
  --mint: #a7f0cd;

  /* 头部渐变：斜向 155°，左上亮绿 → 右下深绿。**值由用户指定，照抄**。
     ⚠️ 白字在这条渐变上的对比度（实测计算）：
        #24c27a 2.31:1 ❌ · #1aab68 2.97:1 ❌（大字线是 3.0，差一点）· #14874f 4.56:1 ✅
     也就是说**只有最暗那一段够**。所以白字配了描影（--hd-shadow）——
     描影能提升**观感**上的可读性，但**不改变 WCAG 的对比度数值**，别拿它当达标。
     真要在任何位置都达标，得把渐变上端压到 #14874f 一档。 */
  --hd-grad: linear-gradient(155deg, #24c27a 0%, #1aab68 56%, #14874f 100%);
  /* 白字 + 描影（标准做法：亮底上的白字靠这层暗边拉开） */
  --hd-ink: #ffffff;
  --hd-ink2: #ffffff;
  --hd-shadow: 0 1px 3px rgba(0, 40, 20, 0.45);

  /* 位置示意图的底色 */
  --map-bg: linear-gradient(180deg, #f3f6ef, #e7eee0);

  /* 页面底色与卡面 */
  --bg: #faf5e9;
  --card: #fffdf7;
  --soft: #f4efe2;
  --line: #ededed;
  --line2: #f2f2f2;

  /* 文字 */
  --ink: #333333;
  --ink2: #4a4a4a;
  --muted: #6b6b70;
  /* 只给图形用，不许写字 */
  --faint: #8a8a8f;

  /* 功能块的三个装饰色（照规格） */
  --tile-blue: #5d8fea;
  --tile-amber: #f7b647;
  --tile-violet: #a968e8;
  /* 三者的浅底：装饰色太饱和，直接当底会压不住图标 */
  --tile-blue-bg: #eaf0fc;
  --tile-amber-bg: #fdf3e2;
  --tile-violet-bg: #f4ebfc;
  /* 砖上的图标色。**比规格的底色深一档** —— 规格那三个是"块底色"，
     直接当图标色压在浅底上只有 1.4:1 左右，图形要 ≥3:1。 */
  --tile-blue-ink: #2f57ad;
  --tile-amber-ink: #8a5510;
  --tile-violet-ink: #7a3fc0;

  /* 资讯页广告位。**都是背景，上面压白字** ——
     所以进令牌表，由守门按"白字 on 它 ≥4.5:1"查，写死的背景守门看不见。 */
  --ad-1: linear-gradient(135deg, #0f766e, #134e4a);
  --ad-2: linear-gradient(135deg, #c2410c, #9a3412);
  --ad-3: linear-gradient(135deg, #1d4ed8, #1e3a8a);

  /* ── 功能宫格的渐变底 ──
     照参考 App：**渐变填充 + 白色图标**，比原来的"浅底 + 深色线性图标"厚实。
     ⚠️ 每一档的**最亮端**都按"白图标 ≥3:1"选过（图形线）：
        绿 #34d488 只有 1.92:1、橙 #f7b647 只有 1.79:1 —— 参考 App 那两档其实不达标，
        这里各压暗了一档，色相不变。已进守门。 */
  --tile-1: linear-gradient(145deg, #1a9e63, #0f6b3e);   /* 绿 */
  --tile-2: linear-gradient(145deg, #c0304a, #8a1529);   /* 石榴红 */
  --tile-3: linear-gradient(145deg, #c9861a, #9c5f10);   /* 橙 */
  --tile-4: linear-gradient(145deg, #8b4fcc, #6b2fa8);   /* 紫 */

  /* 品牌与拍照（沿用石榴红：产品叫石榴，拍照键是它） */
  --garnet: #c53c2e;
  --garnet-d: #a83226;
  --garnet-s: #fdf0ee;
  --garnet-hi: #d94b3d;

  --warn: #7f4506;
  --warn-bg: #fbefd9;
  --warn-line: #efd3a2;
  --danger: #9c2a1c;
  --danger-bg: #fbe9e5;
  --attn: #c1720c;
  --demo-bg: #fffaf0;

  /* 拍照页是暗底，字色单独一组 */
  --cam-bg: #121814;
  --cam-bg2: #1f2a23;
  --cam-ink: #ffffff;
  --cam-ink2: #e9efe9;
  --cam-muted: #b9c6bc;
  --cam-err-bg: #f6d9a8;
  --cam-err-ink: #4d2a02;

  /* 期别色：跟主品牌绿是两套 —— 期别色只做色点和色带，不做字色 */
  --stage-dormant: #8c7b6b;
  --stage-dormant-s: #f1ede9;
  --stage-bud_burst: #7fa94b;
  --stage-bud_burst-s: #eef4e6;
  --stage-squaring: #d4893a;
  --stage-squaring-s: #fbf0e3;
  --stage-flowering: #dc5530;
  --stage-flowering-s: #fbe9e3;
  --stage-fruit_set: #a9ad34;
  --stage-fruit_set-s: #f4f4e1;
  --stage-fruit_growth: #3f8f53;
  --stage-fruit_growth-s: #e6f2e8;
  --stage-coloring: #cf5d69;
  --stage-coloring-s: #f9e7e9;
  --stage-ripe: #9b1c31;
  --stage-ripe-s: #f6e3e6;
  --stage-leaf_fall: #c3922a;
  --stage-leaf_fall-s: #f8f0dc;

  /* ══════════════════════════════════════════════════════════════
     新前端设计系统
     ⚠️ 主色压暗了一档：#0D9488 配白字只有 3.74:1（正文要 4.5）。
        改用 #0F766E —— **不是另造的颜色，是它自己配置里的 primary.hover**，
        同一个 teal 色系下一档。白字 5.47:1 ✓
     ══════════════════════════════════════════════════════════════ */
  --primary: #456b43;
  --primary-hi: #5a8257;
  --primary-soft: #e8efe4;
  --primary-dark: #2f4a2e;

  /* CTA（橙）。原值 #EA580C 白字 3.56:1 不达标，用它的 hover 值 */
  --cta: #c53c2e;
  --cta-hi: #d94b3d;

  /* 面色 */
  --surface: #faf5e9;
  --card: #ffffff;

  /* 文字 */
  --ink: #343d2d;
  --ink2: #4a5343;
  /* ⚠️ 原值 #64748B 在 #F0FDFA/#F2F2F2 上只有 4.44/4.25 —— 压到 #5B6B7F */
  --muted: #6e6c64;
  /* ⚠️ 原值 #94A3B8 在白上只有 2.56（图形要 3）—— 压到 #7C8CA3 */
  --faint: #909085;

  /* 线 */
  --line: #e9e0cf;
  --line2: #f2ecdd;

  /* Soft UI 阴影：带 teal 色偏，不是中性灰 */
  --shadow-soft: 0 4px 6px -1px rgba(13, 148, 136, 0.1), 0 2px 4px -1px rgba(13, 148, 136, 0.06);
  --shadow-soft-lg: 0 10px 15px -3px rgba(13, 148, 136, 0.1), 0 4px 6px -2px rgba(13, 148, 136, 0.05);
  --shadow-float: 0 20px 25px -5px rgba(13, 148, 136, 0.15), 0 10px 10px -5px rgba(13, 148, 136, 0.04);
  /* ── 石榴农事主题 ──
     ⚠️ 三个值按对比度压暗过，色相没动：
        石榴红 #D94B3D → #CF4132（白字 4.18 → 4.71）
        次级文字 #89877C → #6E6C64（3.55 → 5.17）
        鼠尾草绿 #8AA078 → #7F966C（图形 2.80 → 3.19）
     ⚠️ **丰收金 #F3B75D 保持原值，但只能当底色配深字**：
        白字压上去只有 1.79:1；配主文字 #343D2D 是 6.34:1。
        所以它是 --accent（底），不是 --cta（字/按钮）。 */
  --accent: #f3b75d;
  --accent-soft: #fdf1dc;
  --sage: #7f966c;
  --sage-soft: #edf1e7;

  --r-soft: 12px;

  /* ── 布局尺寸（照规格原文，单位用 rpx 让它跟屏宽走） ── */
  --page-padding: 16px;
  /**
   * ⚠️ 视觉间距 = **标题 margin + 相邻卡片的 padding**，两个都要从同一处来 ——
   *    只统一标题 margin 没用（两页都写 11/5，观感却差一倍）。
   *    调间距改 `--sec-title-gap` 和 `--card-pad-y`，别再去各页改数字。
   */
  /**
   * ⚠️ 页眉高度只写这一处：`.nav` 的高度、`.body` 的 `padding-top`、
   *    以及"内容穿过页眉"的视觉基准三处联动。
   */
  --nav-h: 56px;
  /**
   * ⚠️ 状态栏那一段的留白。
   *
   *    实测：App 端 `navigationStyle: custom` 且**沉浸式**时，页面从屏幕最顶上开始画，
   *    时间/电量会压在 logo 上。先试过"启动时把状态栏高度写进 CSS 变量"——
   *    **App 端不生效**：逻辑层（app-service）和页面渲染层是两个上下文，
   *    在逻辑层改 `document.documentElement` 传不到页面。
   *
   *    所以改成 **非沉浸式状态栏**（manifest `app-plus.statusbar.immersed=false`）：
   *    系统自己把页面推到状态栏下方，这里恒为 0 —— 这套 padding 留给 H5 和
   *    将来真要沉浸式时用，不影响布局。
   */
  --safe-top: 0px;
  /**
   * ⚠️ **这个变量以前从来没定义过**。
   *
   *    `v2-orchard` 里两处写的是 `var(--accent-ink, #8a5510)` ——
   *    带兜底值，所以**一直用的是兜底色**，看着没坏。
   *    但同一个色值写了两遍，而且这个"变量"是个空壳：
   *    **改主题色时改不动它**，改完还在用旧的兜底色。
   *    补上定义，色值只留这一处。
   */
  --accent-ink: #8a5510;
  --sec-title-gap-up: 11px;
  /**
   * ⚠️ 各页写法一样、观感却不同：`.head` 的 box 高度不同（有的 center 有的 baseline），
   *    同样的 `margin-bottom` 落点就不一样。所以给足到 19，让
   *    「标题文字底 → 下一块顶边」≈ 果园页的 24。
   */
  /**
   * ⚠️ 值 15 是实测标定的（口径"标题文字底 → 下一块顶边"：给 5 → 首页 5/果园 24；
   *    给 19 → 首页 19/果园 38，都太开）。
   * ⚠️ 三页不可能完全相等：果园页和资讯页的 `.head` 里还有右侧控件
   *    （「记一笔」「更多」）把盒子撑高，多出来的那几像素不是"标题间距"。
   *    没有右侧控件时三页落点一致。
   */
  --sec-title-gap-down: 15px;
  --card-pad-y: 18px;
  --header-height: 540rpx;
  --card-radius: 20px;
  --feature-card-radius: 24px;
  --feature-icon-size: 72px;
  --banner-height: 242rpx;
  --tabbar-height: 100rpx;

  /* 圆角规则 */
  --r-card: 20px;
  --r-feature: 24px;
  --r-btn: 14px;
  --r-sm: 10px;
  --r-pill: 999px;

  --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.04), 0 6px 18px rgba(0, 0, 0, 0.05);
  --shadow-float: 0 6px 16px rgba(122, 20, 38, 0.32), 0 2px 4px rgba(122, 20, 38, 0.2);

  /* 动效令牌。
   ⚠️ 删令牌**必须同时删引用**：`var()` 解析不到值时整条声明作废，
      `animation` 简写会退化成 `animation-name: none`，动画完全不跑
      （不是 0s 跑完，是被丢弃）。check-motion.mjs 有死变量检查。 */

  /* 三档时长管三件不同的事，不要合并：
       按压 120ms     按下→抬起，必须跟手
       状态 200–280ms 列表增减、页面导航、空态↔有数据，必须快
       出场 600ms     元素出现、变形、无缝衔接，**要能被看见**，所以比状态切换长
     为什么不能只有一档：实测 250ms 的出场动画在用户看到内容之前就播完了
     ——「有动效」和「看得出有动效」不是一件事。 */
  --dur-stagger: 40ms;
  --dur-tap: 120ms;
  --dur-state: 200ms;
  --dur-state-lg: 280ms;
  --dur-enter: 600ms;
  /* 退场专用：**退场比进场快，且换曲线**。出处 transitions.dev
     03-notification-badge 的实测默认值（进场 500ms/弹跳、退场 180ms/干脆）。
     退场慢了界面会显得黏。 */
  --dur-exit: 180ms;
  /* ⚠️ 这个值**同时被 JS 读**：`components/motion.ts` 的 `cssMs('--dur-exit', 180)`
     拿它决定几毫秒后卸载弹层节点。改这里要连带改那边的兜底 180，否则卸载时机和动画时长会错位。 */
  /* 循环动画（spinner）：不属上面三档 —— 循环动画没有「结束」这个概念 */
  --dur-loop: 1s;

  /* 三条缓动。主曲线与 transitions.dev 的 --ease-smooth-out、
     beautifului.dev 的 --ease-out-strong 基本同一条，两个独立来源互相印证 */
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
  --ease-tap: ease-out;
  --ease-exit: cubic-bezier(0.4, 0, 0.2, 1);

  /* 位移：按「元素越大、位移越小」分档 */
  --move-tap: 1px;
  --move-card: 12px;
  --move-enter: 18px;

  /* ⚠️ 透明 —— 底图是 page::before（z-index:-1），
     这里要是留 var(--bg) 这种不透明底色就会把它整个盖住（实测过）。 */
  background: transparent;
  color: var(--ink);
  font-family: -apple-system, 'PingFang SC', 'HarmonyOS Sans SC', 'MiSans', 'Noto Sans SC',
    'Microsoft YaHei', sans-serif;
  /* 正文 18px 起：老年可用性硬指标（docs/前端设计.md §5） */
  font-size: 18px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.page {
  /* 高度写死 100vh：scroll-view 必须有确定高度才滚得动 */
  height: 100vh;
  width: 100%;
  /* 兜底：任何一处忘了 min-width:0 都不该让整页横向溢出 */
  overflow-x: hidden;
  background: var(--bg);
  display: flex;
  flex-direction: column;
}

/* 可滚动区域。页面内容一律放这里面 */
.scroll {
  flex: 1;
  overflow: hidden;
}

/* 应用栏（结构在 components/AppBar.vue，这里只留页面会往插槽里放的 .action） */
.appbar .action {
  min-width: 48px;
  min-height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font-size: 18px;
  color: var(--ink2);
  border-radius: var(--r-pill);
}
.appbar .action:active {
  background: var(--line2);
}
/* 按压反馈一律带过渡：原来这几处是 0 帧硬切，等于"闪一下"而不是"按下去" */
.appbar .action {
  transition: background 120ms ease-out;
}

.body {
  flex: 1;
  padding: 8px 16px 28px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  /* 页面出场：内容区升起。
     为什么不加在 .page 根节点：.page 是 height:100vh 的滚动容器，
     外来 animation 会引入 transform 上下文并遮住 fixed 子元素（拍照 FAB），
     滚动与定位都可能被带歪。加在内容区既看得见，又不碰滚动。 */
  animation: enterRise var(--dur-enter) var(--ease) 40ms backwards;
}

/* ── 卡片：**例外，不是默认** ──
   2026-10-12 去"AI 味"改动。原来每一段都套一个白盒子（40 处），
   页面变成"卡片流"——那是通用仪表盘的长相，不是农事记录本的长相。

   现在的规矩：
     · **默认用 `.sect`**（无盒，靠间距 + 一条细线分层）
     · `.card` 只给真的需要"浮起来"的东西：主结论、可点的一组列表
     · 需要强调但不需要浮起的，用 `.sect.tint`（浅底，无阴影无圆角盒感） */
.card {
  background: var(--card);
  border-radius: var(--r-card);
  padding: 16px;
  box-shadow: var(--shadow-card);
}
.card.soft {
  background: var(--soft);
  box-shadow: none;
}

/* 段：无卡分层。**这是现在的主手段** */
.sect {
  padding: 2px 0;
}
.sect + .sect {
  border-top: 1px solid var(--line);
  padding-top: 18px;
}
/* 浅底段：要一点块面感但不要盒子 */
.sect.tint {
  background: var(--soft);
  border-radius: var(--r-sm);
  padding: 14px;
  border-top: none;
}
.sect.tint + .sect {
  border-top: none;
}

/* 段头：一行小字 + 一条把剩下空间填满的细线，像笔记的分栏 */
.sect-head {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 18px;
  font-weight: 700;
  color: var(--muted);
  letter-spacing: 0.04em;
  margin-bottom: 10px;
}
.sect-head::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--line);
}
/* 列表卡：左右留白，上下交给 .li 自己撑 */
.card.list {
  padding: 2px 16px;
}
.sec-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 18px;
  font-weight: 700;
  color: var(--muted);
  letter-spacing: 0.04em;
  margin: 6px 2px -4px;
}

/* 文字层级 */
/* 大字号 CJK 要**收紧**字距，不然字缝会散（原来写的是 +0.01em，方向反了） */
.big {
  font-size: 36px;
  line-height: 1.35;
  font-weight: 800;
  letter-spacing: -0.02em;
}
.mid {
  font-size: 24px;
  line-height: 1.35;
  font-weight: 800;
  letter-spacing: -0.01em;
}
.h {
  font-size: 18px;
  font-weight: 700;
}
/* 次级标题：18px 以下靠 700↔800 分不出来，补 500/600 */
.h-sub {
  font-size: 18px;
  font-weight: 600;
}
.sm {
  font-size: 18px;
  line-height: 1.55;
}
.xs {
  font-size: 18px;
  line-height: 1.5;
}
.muted {
  color: var(--muted);
}
/* 数字等宽：天数、个数对齐不跳。
   **默认就给所有数字开**，不靠每个页面记得加 .num —— 漏一处就会跳。 */
page,
.num {
  font-variant-numeric: tabular-nums;
}

/* 按钮：点击区 ≥48px（老年可用性）。
   ⚠️ 2026-10-15 统一：**默认就是绿实心 + 白字**。
      理由：全项目 8 个页面里有 6 个在本地 `.btn` 里重复写 `background: var(--primary); color: #fff;`
      —— 既然是绝大多数按钮的样子，就该是默认值，而不是每页抄一遍。
      页面现在只剩「外边距 / flex / gap」这类真正专属的东西。
      要别的颜色再用变体类（`.btn-s` 描边 / `.btn-q` 浅灰 / `.btn-g` 石榴红 / `.btn-soft` 浅绿）。 */
.btn {
  min-height: 54px;
  border-radius: var(--r-btn);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 18px;
  font-weight: 700;
  width: 100%;
  box-sizing: border-box;
  background: var(--primary);
  color: #fff;
}
.btn-p {
  background: var(--primary);
  color: #fff;
}
.btn-g {
  background: var(--garnet);
  color: #fff;
}
.btn-s {
  background: var(--card);
  color: var(--primary);
  border: 1.5px solid var(--primary);
}
.btn-q {
  background: var(--soft);
  color: var(--ink2);
}
/* 浅绿底 + 深绿字的次按钮。
   ⚠️ 2026-10-15 新增：原来它在 `v2-garden` 里**占用了 `.btn-g` 这个名字**，
      而全局 `.btn-g` 是**石榴红**（`--garnet`，给拍照/危险动作用）。
      同一个类名两种完全不同的颜色，是"看名字猜颜色"的陷阱 —— 按语义归位到 `.btn-soft`。 */
.btn-soft {
  background: var(--primary-soft);
  color: var(--primary-dark);
}

/* 输入框：**自带外观的独立输入框**（不依赖外层 .field 给样式）。
   ⚠️ 2026-10-15 统一：这段原来在 v2-orchard / v2-tree-create / v2-garden 里各复制了一份，
      三份**逐字节相同**（md5 一致），所以直接提到全局，三处删掉。
      为什么放全局而不是抽组件：它是裸 `class="input"`，没有变体类可依赖 ——
      和 .btn 同样的道理（页面各自重定义才会各长各的）。
   ⚠️ `init/*` 那三页的 `.input` 是**另一种模式**，不要再往这里并：
      它们是 `<input>` 套在 `.field` 里，`.input` 只负责 `flex:1 + 字号`，
      外观（高 51 / 圆角 26 / 边框）由 `.field` 给。两种都合法，但别混用。 */
.input {
  width: 100%;
  box-sizing: border-box;
  min-height: 48px;
  padding: 0 14px;
  border-radius: 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 16px;
  color: var(--ink);
}
.btn {
  transition: opacity 120ms ease-out, transform 120ms ease-out;
}
.btn:active {
  opacity: 0.86;
  transform: translateY(1px);
}

/* ── 按压反馈 ──
   实测：56 个点击交互里只有 4 处有反馈，12 个是零反馈（按下去到页面切换之间屏幕是死的）。
   这里给「共用类」补上，页面不用各写一遍。

   为什么用显式 `.tappable` 而不是给 `.card`/`.li` 无条件加 :active：
   这两类在本项目里既当可点列表项、又当纯展示行。
   给不可点的行加 :active 是骗人 —— 按下去有反应，松手什么也不发生。
   所以规矩是：**可点才挂 .tappable**。 */
.tappable {
  transition:
    transform var(--dur-tap) var(--ease-tap),
    background-color var(--dur-tap) var(--ease-tap),
    border-color var(--dur-tap) var(--ease-tap),
    opacity var(--dur-tap) var(--ease-tap);
}
.tappable:active {
  transform: scale(0.98);
  background-color: var(--soft);
}

/* 选择片：按下时要看得出被按住，选中态的 .on 优先 */
.chip {
  transition:
    transform var(--dur-tap) var(--ease-tap),
    border-color var(--dur-state) var(--ease),
    background-color var(--dur-state) var(--ease),
    color var(--dur-state) var(--ease);
}
.chip:active {
  transform: scale(0.97);
}

/* 列表行可点时的按下反馈：只改底色，不做缩放 ——
   整行缩放会让相邻行看起来在动，列表里不合适 */
.li.tappable:active {
  transform: none;
  background-color: var(--soft);
}

/* 按压反馈。用 hover-class（uni-app 官方的跨端点击态机制），不用 :active ——
   `:active` 不在官方支持的选择器清单里，加小程序端会一次性归零。

   .pressed        整行/整卡。只改底色不缩放（整行缩放会让相邻行看起来在动）
   .pressed-shrink 小控件。轻微缩放才有"按到了"的手感
   ⚠️ 选择器写 `page .pressed` 是为了压过 `.card` 的 background（单体类特异性不够）。
   ⚠️ 对老年用户用 hover-start-time=0，确认要快。 */
page .pressed,
page .pressed-shrink {
  background-color: var(--soft);
  transform: scale(var(--press-scale, 1));
}
.pressed-shrink {
  --press-scale: 0.96;
}
/* 按压类也要有过渡，否则是 0 帧硬切 */
.appbar .action,
page .pressed,
page .pressed-shrink {
  transition:
    background-color var(--dur-tap) var(--ease-tap),
    transform var(--dur-tap) var(--ease-tap);
}

/* 徽标 */
.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--r-pill);
  font-size: 18px;
  font-weight: 700;
  white-space: nowrap;
  box-sizing: border-box;
}
.b-ok {
  background: var(--primary-s);
  color: var(--primary-d);
}
.b-warn {
  background: var(--warn-bg);
  color: var(--warn);
}
.b-danger {
  background: var(--danger-bg);
  color: var(--danger);
}
.b-garnet {
  background: var(--garnet-s);
  color: var(--garnet);
}
.b-line {
  background: var(--card);
  color: var(--muted);
  border: 1px solid var(--line);
}

/* 行与列表：每行 ≥56px */
.row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.li {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 56px;
  padding: 12px 0;
  border-bottom: 1px solid var(--line2);
}
.li:last-child {
  border-bottom: 0;
}
.li .t {
  flex: 1;
  min-width: 0;
  font-size: 18px;
  line-height: 1.5;
}
.li .t .sub {
  display: block;
  font-size: 18px;
  color: var(--muted);
  margin-top: 2px;
  font-weight: 400;
}
.chev {
  color: var(--faint);
  font-size: 18px;
  flex: none;
}
.divider {
  height: 1px;
  background: var(--line2);
  margin: 12px 0;
}

/* 选择片：建档选品种、设置页演示开关共用，只此一份 */
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.chip {
  min-height: 48px;
  padding: 0 16px;
  border-radius: var(--r-btn);
  border: 1.5px solid var(--line);
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 18px;
  color: var(--ink2);
  background: var(--card);
  box-sizing: border-box;
}
.chip.on {
  border-color: var(--primary);
  background: var(--primary-s);
  color: var(--primary-d);
  font-weight: 700;
}

/* 提示条 */
.tip {
  border-radius: var(--r-btn);
  padding: 12px 14px;
  font-size: 18px;
  line-height: 1.55;
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.tip-warn {
  background: var(--warn-bg);
  color: var(--warn);
}
.tip-danger {
  background: var(--danger-bg);
  color: var(--danger);
}
.tip-info {
  background: var(--primary-s);
  color: var(--primary-d);
}

/* 出场动画。
   跨端约束：Vue 的 <transition> 在 App 和微信小程序都不支持，**不能当跨端方案** ——
   一律用「CSS class + @keyframes」，且只动 transform / opacity（合成层，不重排）。

   用法：元素加 `.enter`；列表逐级出现套 `.enter-list` 让子元素错峰。 */
@keyframes enterRise {
  from {
    opacity: 0;
    transform: translateY(var(--move-enter)) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
/* 弹层出场。两个分开做：遮罩只淡入（它是背景，动位移反而怪），
   面板从屏幕下沿推上来。
   ⚠️ 面板用 280ms 不是 600 —— 600ms 的整屏滑动会显得拖沓。
   ⚠️ 用 `transform` 不用 `bottom`/`height`：后者触发布局重排（守门列为禁动）。 */
@keyframes maskIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
@keyframes sheetUp {
  from {
    transform: translateY(100%);
  }
  to {
    transform: none;
  }
}
@keyframes exitFall {
  from {
    opacity: 1;
    transform: none;
  }
  to {
    opacity: 0;
    transform: translateY(6px) scale(0.99);
  }
}

.enter {
  animation: enterRise var(--dur-enter) var(--ease) backwards;
}
/* 页面级：整块内容进场，比单个元素晚一点起步，免得同时开跑 */
.enter-page {
  animation: enterRise var(--dur-enter) var(--ease) 40ms backwards;
}
/* 离场：**比进场快得多，且换曲线**（见 --ease-exit 的注释）。要离场的元素挂上它 */
.exit {
  animation: exitFall var(--dur-exit) var(--ease-exit) forwards;
}

/* 弹层的遮罩：只淡入 */
.sheet-mask-in {
  animation: maskIn var(--dur-state) var(--ease-tap) backwards;
}
/* 弹层的面板：从屏幕下沿推上来。
   ⚠️ `backwards` 不能省 —— 没有它的话，动画开始前的那一帧
      面板会先以**最终位置**闪一下，反而比不动更难看。 */
.sheet-in {
  animation: sheetUp 280ms var(--ease) backwards;
}
/* 居中对话框：淡入 + 轻微上浮放大。
   ⚠️ **不要用 `sheet-in`** —— 那条是从**屏幕下沿**推上来的，只有底部面板才那样。
      居中框从下面飞上来会很怪，它该是"原地轻轻浮起"。 */
.dialog-in {
  animation: enterRise 280ms var(--ease) backwards;
}

/**
 * 整页内容入场：`.page` 里的 `.body` 统一上浮淡入。
 *
 * ⚠️ 写在全局而不是每页各挂一个类 —— 12 个页面的内容容器都叫 `.page .body`，
 *    一处覆盖比抄 12 遍可靠（加一页就漏一页）。
 * ⚠️ 用 600ms：这是"页面出来了"要让人看清；280 那档留给弹层和状态切换。
 * ⚠️ 挂 `.body` 不挂 `.page` —— 整页一起动会显得廉价。
 * ⚠️ `backwards` 不能省：没有它动画开始前那一帧会先以最终位置闪一下。
 */
.page .body {
  animation: enterRise var(--dur-enter) var(--ease) backwards;
}

/**
 * **展开出来的内容**（点片区展开树、点树展开果、切到"其他"输入）。
 * ⚠️ 用 200ms（`--dur-state`）不用整页的 600ms：展开是**状态切换**，
 *    要跟手；600ms 那档留给"页面/弹层出来了"。
 * ⚠️ 这是**入场**。收起仍然是硬切（`v-if` 一假节点就没了）——
 *    列表收起的动画远不如展开显眼，先没做，`useExit.ts` 里有同一套做法可复用。
 */
.expand-in {
  animation: enterRise var(--dur-state) var(--ease) backwards;
}
/**
 * **收起**。⚠️ 方向跟出场**相反**：出场上浮落位（从下方 18px 来），
 * 收起就往**上方**退 6px + 淡出 —— 收起来的东西"缩回去"才符合直觉，
 * 用同一个方向会像是又弹出来一次。
 * ⚠️ 位移比出场小（6 对 18）：收起是"我不要了"，动作要干脆、不要抢戏。
 * ⚠️ `forwards` 不能省，不然动画一完元素会弹回原位再被卸载（闪一下）。
 */
@keyframes expandOut {
  from {
    opacity: 1;
    transform: none;
  }
  to {
    opacity: 0;
    transform: translateY(-6px);
  }
}
.expand-out {
  animation: expandOut var(--dur-exit) var(--ease-exit) forwards;
}

/* ── 离场──
   ⚠️ 跟出场**成对**：模板里用三元挂互斥的类
      （`leaving ? 'sheet-out' : 'sheet-in'`），不要两个都挂 ——
      它们都设 `animation`，同时挂就变成看 CSS 先后顺序，改一处顺序静默失效。
   ⚠️ `forwards` 不能省：不留住最终状态的话，动画一播完元素会**弹回原位**
      再被卸载（闪一下）。卸载由 `useExit` 的定时器负责，时间跟 `--dur-exit` 对齐。
   ⚠️ 离场比出场短（180 对 280/600）：离场是"我想关掉它"，
      要跟手；出场才需要让人看清。这是 Material 那条 motion 规矩。 */
@keyframes maskOut {
  from {
    opacity: 1;
  }
  to {
    opacity: 0;
  }
}
@keyframes sheetDown {
  from {
    transform: none;
  }
  to {
    transform: translateY(100%);
  }
}
@keyframes dialogOut {
  from {
    opacity: 1;
    transform: none;
  }
  to {
    opacity: 0;
    transform: scale(0.96);
  }
}
.sheet-mask-out {
  animation: maskOut var(--dur-exit) var(--ease-exit) forwards;
}
.sheet-out {
  animation: sheetDown var(--dur-exit) var(--ease-exit) forwards;
}
.dialog-out {
  animation: dialogOut var(--dur-exit) var(--ease-exit) forwards;
}

/**
 * ⚠️ `prefers-reduced-motion`：开了这个开关的用户（前庭敏感、晕动症）
 *    要能一次关掉所有出场动画。
 * ⚠️ 用 `!important` —— 这些类各自带 `animation` 简写，不压会被盖掉。
 * ⚠️ 按压反馈不关：那是功能性反馈，不是装饰。
 */
@media (prefers-reduced-motion: reduce) {
  .enter,
  .enter-page,
  .enter-list > *,
  .sheet-in,
  .sheet-mask-in,
  .dialog-in,
  .sheet-out,
  .sheet-mask-out,
  .dialog-out,
  .expand-out {
    animation: none !important;
  }
}
/* 列表逐级出现。节奏 40ms —— 和 transitions.dev 的 --duration-stagger 一致 */
.enter-list > * {
  animation: enterRise var(--dur-enter) var(--ease) backwards;
}
.enter-list > *:nth-child(1) { animation-delay: calc(var(--dur-stagger) * 1); }
.enter-list > *:nth-child(2) { animation-delay: calc(var(--dur-stagger) * 2); }
.enter-list > *:nth-child(3) { animation-delay: calc(var(--dur-stagger) * 3); }
.enter-list > *:nth-child(4) { animation-delay: calc(var(--dur-stagger) * 4); }
.enter-list > *:nth-child(5) { animation-delay: calc(var(--dur-stagger) * 5); }
.enter-list > *:nth-child(n + 6) { animation-delay: calc(var(--dur-stagger) * 6); }

/* 减小动效：出场与离场降级为瞬时。
   **按压反馈不降级** —— 它是功能性反馈（"我按到了"），不是装饰。
   只在 CSS 里做：uni-app 的 matchMedia 在小程序端不可靠，而媒体查询本身一直生效。 */
@media (prefers-reduced-motion: reduce) {
  .enter,
  .enter-page,
  .enter-list > *,
  .exit,
  .body {
    animation: none !important;
  }
}
</style>
