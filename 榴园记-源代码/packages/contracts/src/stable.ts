/**
 * 确定性序列化（键排序的 JSON）。**唯一出处**。
 *
 * ⚠️ 为什么要确定性：签名的是**字节**。同一份内容两次序列化出不同字节的话，
 *    "端上验签"就变成了看运气 —— 而它俩分别在**两个程序**里发生
 *    （发布在后端、打包脚本在构建机、验签在手机上）。
 *
 * ⚠️ 原来这份只写在 `scripts/build-kb.mjs` 里。发布搬到后端之后，
 *    必须让两处用**同一份** —— 各写一份的话，哪天有人加个字段，
 *    一边排进了键序、一边没有，症状是"某些条目端上拒收"，
 *    而错误信息只有一句 `bad_signature`。
 */
/**
 * 把任意值序列化成**键有序**的 JSON 字符串（签名口径）。
 * @param v 要序列化的值 —— 通常是整份 KbPackage，或包内某一段；递归处理数组与对象
 * @returns 确定性字符串；打包端拿它算签名，端上拿**同一份**字符串验签
 * @sideEffect 无（纯函数），不读全局、不写库
 */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v && typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`
  }
  // ⚠️ `undefined` 统一写 `null`：JSON.stringify(undefined) 是 `undefined`（不是字符串），
  //    直接拼进模板会变成字面量 `undefined`，那**不是合法 JSON**
  return JSON.stringify(v ?? null)
}
