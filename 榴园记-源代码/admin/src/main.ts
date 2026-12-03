// 后台（Vue 3 + Vite）的入口：只做挂载，路由在 App.vue 里按 hash 自己分派，没有 vue-router。
// 页面构建产物与后端静态目录的关系见 scripts/build-h5.mjs 之后的打包脚本。
import { createApp } from 'vue'

import App from './App.vue'
import './style.css'

createApp(App).mount('#app')
