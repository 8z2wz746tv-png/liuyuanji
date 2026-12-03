import type { IconName } from './icons'
import type { WeatherKind } from '@/domain/weather'

/**
 * 天气种类 → 图标名。**唯一出处**。
 *
 * ⚠️ 为什么放在组件层而不是 `domain/weather.ts`：
 * **domain 不该知道 UI 有哪些图标**（同一套分层，见 `opIcon.ts`）。
 * 语义在 domain，画什么符号在展示层 —— 这条线要守住。
 *
 * 图标本体（路径数据）在 `icons.ts`，来源 Lucide（ISC），那里有署名。
 */
const KIND_ICON: Record<WeatherKind, IconName> = {
  clear: 'w-clear',
  partly: 'w-partly',
  overcast: 'w-overcast',
  fog: 'w-fog',
  drizzle: 'w-drizzle',
  freezing: 'w-freezing',
  rain: 'w-rain',
  showers: 'w-showers',
  snow: 'w-snow',
  storm: 'w-storm',
  // 没拿到代码、或上游给了我们不认识的代码 —— 都画"不知道"。
  // **不许拿晴天顶上**：那是在替上游编结论。
  unknown: 'cloud-off',
}

/**
 * 取天气图标名。⚠️ 当前 src 内没有页面 import 本模块。
 * @param kind 天气种类，来自 `domain/weather.ts` 的 `WeatherKind`
 * @returns 图标名；认不出的种类一律 `cloud-off`，不拿晴天顶上
 */
export function weatherIcon(kind: WeatherKind): IconName {
  return KIND_ICON[kind] ?? 'cloud-off'
}
