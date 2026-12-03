/**
 * 把 `.env` 里的高德 key 注入 `src/manifest.json`（构建前跑）。
 *
 * ⚠️ uni-app 的 H5 构建**只从 `manifest.json` 读地图 key**，不认 `import.meta.env`
 *    （见 `uni-h5-vite` 的 manifestJson 插件），所以 key 非进 manifest 不可。
 * ⚠️ 但 manifest.json 是进仓库的，直接写等于提交 key ——
 *    所以做成构建期注入：仓库里那份恒为空，真 key 只在 `.env`（已 gitignore）。
 * ⚠️ 没配 key 时不报错：清空写回、构建照过，页面上会显示「还没配地图 key」。
 */
// 什么时候跑：构建前（build-h5.mjs 里自动调），也可手动。输入：.env 与环境变量，产物：就地改写 src/manifest.json。
// 失败：从不 exit 1 —— 没配 key 也照常写空值让构建继续；还原由 build-h5.mjs 用原文写回。
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const envPath = path.join(root, '.env')
const mfPath = path.join(root, 'src', 'manifest.json')

/** 极简 .env 解析。只认 KEY=VALUE，忽略注释与空行
 *  @param file .env 路径
 *  @returns 键值对；文件不存在时给空对象
 */
function readEnv(file) {
  if (!fs.existsSync(file)) return {}
  const out = {}
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const i = s.indexOf('=')
    if (i < 0) continue
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  return out
}

/**
 * ⚠️ **环境变量优先于 `.env` 文件**。
 *    本地开发两样都有（`.env` 在仓库根，gitignore 掉了）；
 *    但**镜像构建时只传环境变量**（`.env` 不进构建上下文 —— 里面有密钥）。
 *    只读文件的话，打出来的包里 key 是空的：地图显示"未配置"，
 *    而开发机上明明正常 —— 现场只会觉得"打包打漏了"。实测踩过。
 */
const env = { ...readEnv(envPath) }
for (const k of ['VITE_AMAP_KEY', 'VITE_AMAP_SECURITY']) {
  const v = process.env[k]
  if (typeof v === 'string' && v.trim() !== '') env[k] = v.trim()
}
const key = env.VITE_AMAP_KEY ?? ''
const security = env.VITE_AMAP_SECURITY ?? ''

const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'))
mf.h5 = mf.h5 ?? {}
mf.h5.sdkConfigs = mf.h5.sdkConfigs ?? {}
mf.h5.sdkConfigs.maps = mf.h5.sdkConfigs.maps ?? {}
mf.h5.sdkConfigs.maps.amap = {
  key,
  securityJsCode: security,
  serviceHost: '',
}
fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2) + '\n')

// ⚠️ 只打印有没有配，**不打印 key 本身**（密钥不进日志）
console.log(key ? '  地图 key：已注入 manifest（来源：环境变量或 .env）' : '  地图 key：没配（页面会提示未配置）')
