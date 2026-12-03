// uni-app（H5 / App）的 Vite 配置。只有两件事：装 uni 插件、把 `Object.hasOwn` 补丁塞到产物最前面。
// ⚠️ 这个文件里**既没有 dev 代理，也没有 `@` 别名**，别在这儿找：
//    · `@` 来自 `tsconfig.json` 的 `paths: {"@/*": ["src/*"]}`，由 uni 插件在构建时接上
//    · dev 代理只在 `admin/vite.config.ts`（`/api` → `BACKEND_ORIGIN ?? http://127.0.0.1:18090`）
//    · H5/App 直连后端，地址来自 `VITE_API_BASE` 或 `services/backend/endpoint.ts` 的探测
import { defineConfig } from 'vite'
import uni from '@dcloudio/vite-plugin-uni'

/**
 * ⚠️ **补丁必须在 bundle 最顶部**：App 端自带 V8 比较老，`Object.hasOwn`（ES2022）
 *    不存在，而依赖（`@noble/hashes`）在模块初始化阶段就会用它 —— 实测安卓 App
 *    一启动就白屏，logcat：`Uncaught TypeError: Object.hasOwn is not a function`。
 *    `import './polyfills'` 在 main.ts 里排第一个也不够：打包器会把依赖模块
 *    排在入口之前，补丁跑晚了。用 rollup 的 `banner` 才能真正抢到最前面。
 */
const HAS_OWN_SHIM =
  'if(typeof Object.hasOwn!=="function"){Object.hasOwn=function(o,k){return Object.prototype.hasOwnProperty.call(o,k)}};'

export default defineConfig({
  // uni 插件：条件编译、页面入口、`@/` 别名解析都靠它
  plugins: [uni()],
  /**
   * ⚠️ `strictPort` 不能省：5173 被别的项目占着时，Vite 默认会**静默**换到 5174，
   *    而启动脚本和用户都还在访问 5173 —— 打开的是别人的项目，最难查的一种"启动成功"。
   *    宁可当场失败并报"端口被占用"。
   */
  server: { port: 5173, strictPort: true },
  // 唯一的构建定制：给产物首行加 shim（原因见上面 `HAS_OWN_SHIM`）
  build: {
    rollupOptions: {
      output: { banner: HAS_OWN_SHIM },
    },
  },
})
