/**
 * 文章封面：**真照片**，打包在 `static/covers/` 里（离线可用，不是外链）。
 *
 * ⚠️ 以前用 `static/news/g*.jpg` 那几张 AI 示例图，看起来像"这篇的实拍"，
 *    所以我把它们换成了按标签生成的版式。但版式在窄屏下会压住标题，
 *    而且"轮播图没有真图"本身也不好看 —— 现在换成**有明确许可证的真照片**。
 * ⚠️ 许可证与作者在 `static/covers/CREDITS.md` 里记着；`cracked.jpg` 是
 *    CC BY-SA 4.0（**要求署名**），所以文章详情页底部要显示"封面：作者/许可"。
 * ⚠️ 选图规则：**先看标题关键词**（裂果就配裂果实拍），再看标签，最后按标题散开 ——
 *    只按标签的话，所有"种植技巧"都会长一样。
 */

export interface CoverInfo {
  /** 静态路径。H5 构建后就是 `/static/covers/xxx.jpg` */
  file: string
  /** 详情页底部要显示的署名。`null` = 免署名（CC0 / 公有领域） */
  credit: string | null
}

const COVERS: Record<string, CoverInfo> = {
  // 树上的裂果 —— 配"裂果 / 控水"最贴
  cracked: { file: '/static/covers/cracked.jpg', credit: 'DGtal / CC BY-SA 4.0' },
  // 夕阳下的石榴园
  orchard: { file: '/static/covers/orchard.jpg', credit: null },
  // 石榴花
  bloom: { file: '/static/covers/bloom.jpg', credit: null },
  // 果园喷灌
  irrig: { file: '/static/covers/irrig.jpg', credit: null },
  // 花与果同在
  flowerfruit: { file: '/static/covers/flowerfruit.jpg', credit: null },
}

/** 标题关键词 → 用哪张。⚠️ 顺序有意义：越具体的放前面 */
const BY_TITLE: { re: RegExp; key: string }[] = [
  { re: /裂果|控水|水分|遇雨/, key: 'cracked' },
  { re: /灌溉|浇水|水肥|施肥|施氮|氮肥/, key: 'irrig' },
  { re: /花|花期|授粉|坐果/, key: 'bloom' },
  { re: /分级|果个|采收|包装|卖价/, key: 'flowerfruit' },
]

/** 标签 → 兜底用哪张 */
const BY_TAG: { re: RegExp; key: string }[] = [
  { re: /病虫|害|预警/, key: 'flowerfruit' },
  { re: /政策|产业|品牌|园区|基地|文件/, key: 'orchard' },
  { re: /水肥|灌溉|土/, key: 'irrig' },
  { re: /种植|技术|栽培|修剪/, key: 'cracked' },
  { re: /市场|行情|价格|购销/, key: 'flowerfruit' },
]

/** 标签/标题都没命中时按标题散开，避免所有文章一张图 */
const ALL = Object.keys(COVERS)
function hash(text: string): number {
  let h = 0
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) % 997
  return h
}

/**
 * 给一篇内容挑封面。
 *
 * @param tag   内容标签（可能为空）
 * @param title 标题。⚠️ 必传：关键词优先于标签
 * @returns { file, credit }：file 直接喂给 `<image src>`；
 *   credit 非空时文章详情页底部必须显示署名（CC BY-SA 的许可条件）
 */
export function coverOf(tag: string | null | undefined, title: string): CoverInfo {
  const t = title ?? ''
  // 三档依次退：标题关键词 → 标签 → 按标题散开（同一标题永远落到同一张，不会每次刷新都变）
  const byTitle = BY_TITLE.find((r) => r.re.test(t))
  if (byTitle !== undefined) return COVERS[byTitle.key]!
  const byTag = BY_TAG.find((r) => r.re.test(tag ?? ''))
  if (byTag !== undefined) return COVERS[byTag.key]!
  return COVERS[ALL[hash(t) % ALL.length]!]!
}
