# 07 · 复制给实施 AI 的任务

下面文本可以作为新AI的完整任务入口。**这是让它实施本方案的提示词，不是要求本轮已替你部署或改业务代码。**

---

你是本项目后端与客户端数据层实施工程师。工作目录为 `/Users/husky/项目/uniapp`。请实施 `docs/backend-v1/README.md` 及其链接的全部规格，将当前石榴种植演示应用升级成可靠的农户长期台账。

## 必须先做

1. 完整阅读项目AGENTS和本目录01—06、openapi.json。分清项目旧资料和本方案已明确替代的决策。不要自行改产品范围。
2. 先执行git status/diff，保护所有他人变更；检查server/main.ts、server/farm.ts、store是否已由其他人改造。遇到重叠写者先协调，不强行覆盖。
3. 输出实施分期与验收映射，建立 `implementation-status.md`（进度事实不写到ADR）。每个阶段必须有新代码运行证据，不能只交接口壳。
4. 校验Node/框架/插件兼容，选择修复过安全公告的精确版本并锁定。保留现有uni-app构建链，不随意换前端框架。

## 固定技术与业务范围

- Node24/TypeScript/Fastify5、TypeBox/Ajv、Kysely/pg、PostgreSQL17、pg-boss、私有S3桶，模块化单体。开发Compose，生产托管数据库/私有对象存储。不要擅自引入Redis/微服务/Kafka/K8s。
- 一个用户可拥有多园、同账号多设备、账号间严格隔离；v1不做成员邀请/多人协作。
- 核心：手机号OTP、档案、农事、支出收入、采收、应用内任务、查询/汇总、回收站、离线同步、照片、导出/恢复、运维备份与注销。
- 现有配套：统一天气快照、端侧识别归档、签名知识库、资料列表/详情/搜索。
- 不实现聊天交易、支付、云端推理、自动成熟/产量预测、训练回流、系统推送；capabilities明确不可用。不得用假数字或toast伪装已完成。

## 实施顺序与交付物

### M0：基础与可启动环境

- 创建backend独立构建和contracts共享包；登记分层规则，不改前端根type为module。
- PG migrations含02全部约束/索引/角色；配置、错误、requestId、健康检查、OpenAPI生成、Compose与.env.example。
- SMS provider与auth/session/OTP安全逻辑；测试使用显式注入provider，无生产万能码。
- 提交启动/构建/数据库迁移文档、版本锁和最小合同测试。

### M1：可靠台账

- 实现全部核心实体读与唯一mutation写入口、版本冲突、receipt、revision、change_log。
- 实现scope层级、日期/金额/数量、依赖、去重统计、修改/删除/恢复；跨账号关联硬拒绝。
- 不先写全部控制器再补业务：先用AC08—AC23做一条农事纵向闭环，再扩收支/采收/任务。

### M2：离线、图片与恢复

- H5 IndexedDB + Service Worker + 同事务outbox；Android SQLite/安全存储adapter须实机验证。
- 按04实现farm提交序锁、增量游标、bootstrap一致快照、冲突UI、失败重试和账号隔离本地库。
- 私有图片上传/处理/校验、后台任务、CSV/JSON导出、恢复CLI、备份/PITR与删除manifest演练。

### M3：替换演示路径

- 按05逐页接repository，不再启动时覆盖真实数据。
- 接统一天气/真实资料/签名知识库；归档端侧真实结果但不改推理架构。
- legacy迁移先预检、保全、人工确认后才导入新farm；演示和生产隔离。
- 新契约生效后删除旧写路径/旧字段，不留下“失败就回文件存档”的双写fallback。

### M4：验收与发布材料

- 完成06中AC01—AC52矩阵、负载、真机与真实恢复证据；缺账号/凭证或实机时明确标未测。
- 准备生产部署/升级/回滚边界/密钥轮换/备份恢复/注销说明，负责人确认后才能切生产数据。
- 未经明确授权，不买资源、不发真实短信给第三方、不执行生产迁移/覆盖/删除、不发布公网服务。

## 不可变的实现规则

1. 保存成功必须有真实持久化证据。客户端只存本机与服务器已同步分开；DB失败不能ok:true。
2. 每条变更operationId重试不变；expectedVersion冲突不最后写入覆盖；实体/日志/回执同事务。
3. 禁止nextval充当提交水位；所有业务写走同farm锁序号服务。
4. 金额/数量用十进制字符串和PG NUMERIC，不用JS浮点；作业日不是创建时间。
5. 园/片区/株层级继承可见但统计只记物理行一次；树可选；果实不跨照片认身份。
6. 不把未知当0/晴天/健康，不把检测累计当产量，不把已记现金流当利润。
7. 运行时Schema/词表是唯一出处，生成OpenAPI/客户端类型。冻结基线做语义diff；不复制两份枚举。
8. 代码/数据库/真实provider能力不一致时先修实现或报告失败，不通过放松测试/假响应凑通过。
9. 所有guard注入需在隔离副本证实会红，恢复比哈希；不破坏共享工作区。
10. 凭证/生产材料不足是明确上线限制，不影响先完成可测试的本地实现，但不能把dev模式写成上线完成。

## 必须提供的命令契约

以下是你要实现的目标命令，**不是声称当前仓库已有这些命令**：

```text
npm --prefix packages/contracts ci
npm --prefix packages/contracts run build
npm ci
npm --prefix backend ci
docker compose -f infra/compose.yaml up -d postgres minio
npm --prefix backend run db:migrate
npm --prefix backend run dev
npm --prefix backend run dev:worker
npm --prefix backend run typecheck
npm --prefix backend run test:unit
npm --prefix backend run test:integration
npm --prefix backend run test:contract
npm --prefix backend run openapi:check
npm run typecheck
npm test
npm run build:h5
npm run test:e2e
npm --prefix backend run test:load
npm --prefix backend run restore:check -- --file <backup.json> --owner <userId>
npm --prefix backend run restore:apply -- --plan <planId> --confirm <planSha256>
```

开发SMS/seed仅NODE_ENV=development/test且显式开关；生产禁演示seed。不要把真实密钥写进示例命令/仓库。恢复/负载命令必须要求隔离环境，误指向生产时默认拒绝。

## 每次阶段交付的格式

- 已完成：列具体AC编号和证据路径。
- 未完成/未测：原样列出阻塞原因，不用“基本完成”。
- 变更范围：实际文件、migration、API契约变化；需要人批准的生产动作单列。
- 验证：实际运行的commit/BUILD_SHA、命令、输出摘要、截图/SQL回读。
- 下一阶段：只列一份有顺序的清单；没有达到阶段验收就继续修复，不假交付。

先实现并验证一条“离线记施肥→同步→刷新→换设备→修改冲突→导出恢复”的完整链路，再扩展其他类型；完整交付应覆盖本方案全部必做范围。

---

## 给人类负责人的提示

不建议要求AI一次性生成所有文件后直接上线。可以让它持续实施，但应以M0—M4的证据作为检查点。你需要拍板/提供的主要是生产账号和合规材料，不是让它反复问每个字段怎么命名；这些已在规格里固定。
