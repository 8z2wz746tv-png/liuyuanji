// 应用入口。uni-app 运行时按约定调用这里导出的 `createApp()`，拿 `{ app }` 去挂载。
// 这里只做两件事：先补老引擎的 polyfill，再按 SSR 兼容方式创建根组件（App.vue）。
// ⚠️ 页面路由与登录态守卫都不在这里 —— 在 `pages` 各自的 onLoad 里。

// ⚠️ 必须是第一行：补老引擎缺的 `Object.hasOwn`，晚于任何依赖加载就会白屏
import './polyfills'
import { createSSRApp } from 'vue'
import App from './App.vue'

/**
 * @returns `{ app }` —— uni-app 运行时拿它去挂载根组件（H5 与 App 走同一条路径）
 * @sideEffect 创建根组件实例（`createSSRApp`，SSR 与客户端共用这一套入口）
 *   这里**不做**路由与登录态判断 —— 那在 `pages` 各自的 `onLoad` 里
 */
export function createApp() {
  const app = createSSRApp(App)
  return { app }
}
