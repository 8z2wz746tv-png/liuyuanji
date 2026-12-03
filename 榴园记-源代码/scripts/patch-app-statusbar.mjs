/**
 * 离线打包产物补丁（在 `cli publish app-android` 之后跑）：状态栏 + 编译版本号。
 *
 * ⚠️ `manifest.json` 里 `plus.statusbar.immersed` 恒被构建写成 `supportedDevice`
 *    （实测），在安卓上等于沉浸式 —— 时间/电量压在页眉上。只能在产物上改成 false。
 * ⚠️ `compilerVersion` 也对齐到 SDK 主版本：不一致时 App **每次冷启动**都弹英文
 *    版本警告，演示很出戏。已在这套 SDK 上实测登录/知识库/上传/识别/布局正常。
 *
 * 用法：node scripts/patch-app-statusbar.mjs <appid>
 */
// 什么时候跑：cli publish app-android 之后、发演示包之前，手动带 appid 跑一次。
// 输入：unpackage/resources/<appid>/www/manifest.json；产出：就地改写同一文件（状态栏非沉浸 + 编译版本号）。
// 失败：缺 appid 时打用法并 exit 1；文件不存在时 JSON.parse 直接抛错，不会静默跳过。
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const appid = process.argv[2]
if (!appid) {
  console.error('用法：node scripts/patch-app-statusbar.mjs <appid>')
  process.exit(1)
}
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const file = join(root, 'unpackage/resources', appid, 'www/manifest.json')
const m = JSON.parse(readFileSync(file, 'utf8'))
m.plus = m.plus ?? {}
m.plus['uni-app'] = { ...(m.plus['uni-app'] ?? {}), compilerVersion: '5.26' }
m.plus.statusbar = {
  ...(m.plus.statusbar ?? {}),
  immersed: false,
  // ⚠️ 底色必须显式给：产物默认是纯黑，在米色界面上是一条很扎眼的黑边
  background: '#EEF1EC',
  // 深色图标（浅底配白字看不见）
  style: 'dark',
}
writeFileSync(file, JSON.stringify(m, null, 2) + '\n')
console.log(`  状态栏已改为非沉浸式（${appid}）`)
