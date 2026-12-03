<script setup lang="ts">
/**
 * 后台外壳：登录态 + 侧栏 + 主区。
 *
 * ⚠️ **登录态只放内存**（见 api.ts 的说明）。所以刷新页面就要重新登录 ——
 *    挂载时先试一次 `/admin/me`，成了就直接进（比如从别的标签页带过来）。
 * ⚠️ 模块切换走 hash（见 nav.ts），刷新能停在原处。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'

import { hasToken, me, setToken, type AdminInfo } from './api'
import { CONTENT_KIND_OF, MODULES, currentModuleKey, moduleOf, type ModuleKey } from './nav'
import LoginView from './views/LoginView.vue'
import ContentView from './views/ContentView.vue'
import PublishView from './views/PublishView.vue'
import MarketView from './views/MarketView.vue'
import ObservationsView from './views/ObservationsView.vue'
import SourcesView from './views/SourcesView.vue'
import AuditView from './views/AuditView.vue'
import AdminsView from './views/AdminsView.vue'
import FarmersView from './views/FarmersView.vue'

const admin = ref<AdminInfo | null>(null)
const checking = ref(true)
const active = ref<ModuleKey>(currentModuleKey())

// hash 变了就换 active；侧栏用 <a href="#/x">，所以后退/前进/手改地址都会走到这里
function onHashChange(): void {
  active.value = currentModuleKey()
}

// 挂载时：先看本地有没有没过期的 token，有就打 /admin/me 确认；me 失败就清 token 回登录页
// 这段期间 checking=true，模板显示"正在检查登录状态…"；成不成都会把它置回 false
onMounted(async () => {
  window.addEventListener('hashchange', onHashChange)
  if (hasToken()) {
    const r = await me()
    if (r.ok) admin.value = r.data
    else setToken(null)
  }
  checking.value = false
})

onUnmounted(() => window.removeEventListener('hashchange', onHashChange))

/**
 * 各模块渲染哪个组件。
 * ⚠️ `shallowRef` 不是随手写的优化：组件对象带一堆内部字段，
 *    用 `ref` 会被 Vue 递归代理一遍，纯属浪费。
 */
const VIEWS: Record<string, unknown> = {
  publish: PublishView,
  market: MarketView,
  observations: ObservationsView,
  sources: SourcesView,
  audit: AuditView,
  admins: AdminsView,
  farmers: FarmersView,
}
const current = computed(() => moduleOf(active.value))
/** 内容类模块（建议/政策/资讯）共用 ContentView，只是 `kind` 不同 */
const contentKind = computed(() => CONTENT_KIND_OF[active.value] ?? null)

/**
 * LoginView 登录成功后回传账号信息。
 * @param a 来自 LoginView 的 login 响应（token 那边已经自己 setToken 过了）
 * @sideEffect 把 admin 填上，模板从登录页切到外壳
 */
function onLoggedIn(a: AdminInfo): void {
  admin.value = a
}

/**
 * 退出登录。
 * @sideEffect 清本地 token（sessionStorage 一起清）+ 清 admin，模板回到登录页
 */
function logout(): void {
  setToken(null)
  admin.value = null
}
</script>

<template>
  <!-- 三种状态：检查登录中 / 未登录（渲染 LoginView）/ 已登录（侧栏 + 主区） -->
  <div v-if="checking" class="boot">正在检查登录状态…</div>
  <LoginView v-else-if="admin === null" @logged-in="onLoggedIn" />
  <div v-else class="shell enter">
    <aside class="side">
      <div class="brand">
        <!-- ⚠️ 图标是内联 SVG：后台是浏览器应用，没有 uni-app 那套
             "模板不保证认 <svg>"的限制，也不必引图标库 -->
        <svg class="mark" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="12.5" r="5.2" />
          <path d="M10 7.3V4.6M10 4.6l-2.6-1M10 4.6l2.6-1" />
        </svg>
        <span>石榴记账 · 后台</span>
      </div>

      <!-- 侧栏导航：由 MODULES 表循环生成，当前项靠 active 高亮 -->
      <nav>
        <!-- ⚠️ 用 <a href="#/xxx"> 而不是 `@click` + `go()`：hash 链接天然进历史、
             能中键新开、能复制地址，键盘也 Tab 得到 -->
        <a
          v-for="m in MODULES"
          :key="m.key"
          class="nav"
          :class="{ on: active === m.key }"
          :href="`#/${m.key}`"
          :title="m.hint"
        >
          {{ m.name }}
        </a>
      </nav>

      <!-- ⚠️ 账号块放**侧栏底部**：这是"我现在以谁的身份在改内容"的关键信息 -->
      <div class="who">
        <div class="who-n">{{ admin.displayName }}</div>
        <div class="who-e">{{ admin.email }}</div>
        <button class="link" @click="logout">退出登录</button>
      </div>
    </aside>

    <main class="main">
      <!-- ⚠️ 标题和说明由外壳统一渲染（模块表是唯一出处），页面里不再各写一遍 -->
      <header v-if="current !== null" class="hd">
        <h1>{{ current.name }}</h1>
        <p class="hd-sub">{{ current.hint }}</p>
      </header>

      <!-- 内容类模块共用列表 + 编辑界面，只是 kind 不同 -->
      <ContentView v-if="contentKind !== null" :kind="contentKind" />
      <component :is="VIEWS[active] ?? ContentView" v-else />
    </main>
  </div>
</template>

<style scoped>
  .boot {
    display: grid;
    place-items: center;
    height: 100vh;
    color: var(--ink2);
  }
  .shell {
    display: grid;
    /* ⚠️ 200px：侧栏现在有 10 个模块，太窄会折行 */
    grid-template-columns: 200px 1fr;
    min-height: 100vh;
  }
  .side {
    /* ⚠️ **吸住**：不吸的话页面一滚，底部账号块会跑到视口中段，看着像浮在内容上 */
    position: sticky;
    top: 0;
    align-self: start;
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow-y: auto;
    padding: 16px 0 14px;
    background: var(--card);
    border-right: 1px solid var(--line);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 16px 15px;
    font-size: 15px;
    font-weight: 700;
    color: var(--primary);
    border-bottom: 1px solid var(--line);
  }
  .mark {
    width: 18px;
    height: 18px;
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
  }
  nav {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 12px 10px;
  }
  .nav {
    display: block;
    padding: 8px 10px;
    border-radius: 8px;
    color: var(--ink2);
    font-size: 14px;
    text-decoration: none;
    transition: background var(--dur-state) var(--ease), color var(--dur-state) var(--ease);
  }
  .nav:hover {
    background: var(--bg);
    color: var(--ink);
  }
  .nav.on {
    color: var(--primary-dark);
    font-weight: 600;
    background: var(--primary-soft);
  }
  .who {
    padding: 12px 16px 0;
    border-top: 1px solid var(--line);
    font-size: 13px;
    color: var(--ink2);
  }
  .who-n {
    font-weight: 600;
    color: var(--ink);
  }
  .who-e {
    margin-bottom: 8px;
    word-break: break-all;
    font-size: 12px;
  }
  .link {
    padding: 4px 0;
    border: 0;
    background: none;
    color: var(--garnet);
    font-size: 13px;
  }
  .main {
    /* ⚠️ `min-width: 0` 不能少：grid 子项默认 `min-width: auto`，
       表格一宽就把整页撑出横向滚动条（实测 1024 宽时表格把页面顶宽了）。 */
    min-width: 0;
    /* ⚠️ 上限 1440：再宽的话一行文字太长，眼睛要横跨整屏 */
    max-width: 1440px;
    padding: 22px 26px 44px;
  }
  .hd {
    margin-bottom: 16px;
  }
  h1 {
    margin: 0 0 4px;
    font-size: 20px;
  }
  .hd-sub {
    max-width: 700px;
    margin: 0;
    font-size: 13px;
    color: var(--ink2);
  }
</style>
