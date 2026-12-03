import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

/**
 * 后台管理前端。**独立的应用，不是 uni-app**。
 *
 * ⚠️ 为什么独立（见 docs/后台管理系统清单.md §九 分叉 A）：
 *    ① 后台是给农技专家**在电脑上**用的，而 uni-app 是移动优先 ——
 *       它的组件在 1440px 屏上很别扭
 *    ② 塞进现有 H5 的话，**管理接口的名字和参数会随用户包一起被下载到**
 *       —— 虽然服务端还验权，但没必要把管理接口清单交出去
 *
 * ⚠️ 开发时把 `/api` 代理到后端，**跟生产同源**（生产由 nginx 反代）。
 *    本地开发就跨域的话，那类问题只会在上线时才暴露。
 */
export default defineConfig({
  plugins: [vue()],
  /**
   * ⚠️ **构建产物挂在 `/admin/` 下**（生产由 nginx 一起服务，见 infra）。
   *    不设的话 Vite 默认按根路径发 `/assets/xxx.js`，而那个路径被 H5 占了 ——
   *    后端管理页会去加载主应用的 js，症状是白屏 + 报一堆不相干的错。
   *    开发时 `npm run dev` 仍从 `/` 起，不受影响。
   */
  base: '/admin/',
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 4398,
    // ⚠️ 端口被占时明确失败，别静默换号 —— 换了号启动脚本仍报 4398，
    //    打开的会是别的服务（跟 H5 那边同一个理由）
    strictPort: true,
    // ⚠️ 跟生产同源：开发也用相对路径 `/api/...`，由这里转发。
    //    这样前端代码里**没有一处写死后端地址**。
    proxy: {
      '/api': {
        target: process.env.BACKEND_ORIGIN ?? 'http://127.0.0.1:18090',
        changeOrigin: false,
      },
    },
  },
})
