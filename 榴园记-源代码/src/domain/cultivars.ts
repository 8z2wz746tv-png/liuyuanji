/**
 * 石榴品种表。**唯一出处** —— 建株页和新建果园引导页都用它。
 *
 * ⚠️ 两组分开：前一组是本地本地的（净皮甜取自演示数据），
 *    后一组是原型里的通用品种，跟本地没关系。
 * ⚠️ 本地的品种**只认得净皮甜一个**，没往上编 —— 宁可少一个，不编一个。
 *    要补品种给我名字。曾尝试查证但两个政府/媒体源都没取到。
 */
export const CULTIVARS_LOCAL = ['净皮甜']

export const CULTIVARS_OTHER = [
  '突尼斯软籽',
  '红玛瑙',
  '白花玉石籽',
  '大青皮',
  '泰山红',
  // ⚠️ "其他"是**给用户兜底**的：真种了表里没有的品种时，
  //    总得让他能选点什么，而不是被迫选一个错的
  '其他',
]

/** 全部品种。**本地在前**（默认该选本地的） */
// 消费方：pages/init/create 的新建果园引导、pages/v2-tree-create 的建株选种（那边别名成 CULTIVARS_ALL）
export const CULTIVARS = [...CULTIVARS_LOCAL, ...CULTIVARS_OTHER]

/** 是不是本地本地品种。界面上标个「本地」小标，免得用户以为这些是一类 */
/**
 * @param name 品种名。来自建株页/新建果园页当前选中的那个选项
 * @returns true 表示是本地品种，界面据此决定要不要标「本地」小标；
 *   端上当前没有调用点
 */
export function isLocalCultivar(name: string): boolean {
  return CULTIVARS_LOCAL.includes(name)
}
