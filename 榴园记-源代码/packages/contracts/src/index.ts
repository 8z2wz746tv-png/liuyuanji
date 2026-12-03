/**
 * 共享契约包。**Schema、词表、格式的唯一出处**（规格决策 E）。
 *
 * ⚠️ 这个包**不依赖数据库、不依赖客户端框架、不依赖 Fastify** ——
 *    它就是纯数据形状。backend 和前端都从这里拿，
 *    这样"字段改名只改一处"，而不是两边各留一份迟早漂移。
 */
export * from './vocab.ts'
export * from './format.ts'
export * from './errors.ts'
export * from './fieldErrors.ts'
export * from './adviceLint.ts'
export * from './stages.ts'
export * from './advice.ts'
export * from './knowledge/local.ts'
export * from './stable.ts'
export * from './kb.ts'
export * from './kbKey.ts'
export * from './vision.ts'
export * from './risk.ts'
