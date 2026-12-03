# 01 · 架构与运行

## 1. 固定技术路线

| 层 | 选择 | 约束 |
|---|---|---|
| 客户端 | 保留 Vue 3 + uni-app + TypeScript | 不重写 UI 框架；先 H5，再 Android 真机 |
| 服务端 | Node 24 LTS、TypeScript、Fastify 5 | 严格模式；按模块组织，不拆微服务 |
| API Schema | TypeBox、Ajv、@fastify/swagger | 运行时 Schema 生成 OpenAPI 3.1 与客户端类型；按插件支持配置 Ajv 方言，不能把 OpenAPI 文档直接喂默认校验器 |
| 数据访问 | Kysely + pg，SQL migration | 不引第二套 ORM；金额 NUMERIC，服务端十进制计算用 decimal.js |
| 主库 | PostgreSQL 17 | UTF-8、UTC；事务、约束、索引，不用 JSON 文件主存储 |
| 队列 | pg-boss（独立 schema）+ 应用 jobs 表 | PostgreSQL 持久任务，worker 可重启；job 状态不是只放内存 |
| 照片/附件 | S3 兼容私有桶；开发 MinIO | 生产选一家已验证供应商，不一开始适配全部云 |
| 图像处理 | sharp（锁定Node24兼容版本） | 限像素/字节/并发，去EXIF并实际解码，不能只看扩展名 |
| HTTP 安全 | @fastify/{helmet,cors,rate-limit,cookie,jwt} | JWT/OTP/session 规则见下；生产白名单 CORS，不能拿 CORS 代替鉴权 |
| 日志 | Fastify Pino JSON + requestId | 不记 token、验证码、手机号全文、照片 URL、备注正文 |
| 测试 | node:test、Fastify inject、Testcontainers 或固定 Compose PG、Playwright、k6 | 数据库集成用 PostgreSQL，不用 SQLite 替代 |
| 部署 | Docker + Caddy，API/worker 两服务 | 生产托管 PG/对象存储；不在容器可写层放用户数据 |

表里的版本是兼容主版本路线，不是经过安装验证的 lockfile。实施开始核对插件兼容/安全公告，固定精确版本并提交 package-lock.json，CI 用 npm ci。不要为“最新”无理由升级现有 uni-app。

## 2. 数据流

```text
Vue/uni-app → 本地持久库 + outbox → HTTPS /api/v1 → Fastify 模块化单体 → PostgreSQL
                         ↑                │                    │
                 拉变更/冲突处理          └→ 私有对象存储       └→ pg-boss → worker
                    Service Worker(H5)                        导出/图片处理/快照
```

单体中每个模块只管自己的表。依赖方向：routes → application services → repositories/ports → DB/provider adapters；contracts 不依赖数据库或客户端；禁止 services 直接调用别的模块 routes。跨模块通过 service 函数完成并共用事务。

## 3. 目标目录（不要现在批量搬迁）

```text
backend/
  package.json / package-lock.json / tsconfig.json / Dockerfile
  src/app.ts                  # 可注入依赖，不监听端口，给测试使用
  src/main.ts                 # API 启动/优雅退出
  src/worker.ts               # worker 启动/优雅退出
  src/config.ts               # 严格环境变量校验
  src/plugins/                # auth/db/errors/request-id/schema
  src/modules/
    auth/ farms/ scopes/ operations/ ledger/ harvests/
    tasks/ observations/ media/ sync/ jobs/ weather/ content/ privacy/
  src/shared/                 # Decimal、时钟、事务、cursor、审计，不做万能工具库
  migrations/                 # 递增 SQL，已发布文件不可改
  test/{unit,integration,contract}/
packages/contracts/           # TypeBox Schema、词表、生成的客户端类型
src/services/{api,repository,sync,storage}/  # 客户端新增边界
infra/compose.yaml / Caddyfile / .env.example
e2e/                          # 浏览器业务闭环
```

新目录先登记 src/layers.ts / 分层扫描器，再写实现。迁移原 domain 时只提取纯类型与事实词表；Vue store、原生 API 不进入后端包。根工程当前无 npm workspace 时，可以使用本地 file: 依赖；不得顺带重建整个前端构建系统。

## 4. 认证：手机号验证码，不做密码和微信登录

首版大陆手机号，输入统一规范化为 E.164。用户 ID 不等于手机号。短信服务通过 `SmsProvider.sendOtp`；生产发送失败返回 503/PROVIDER_UNAVAILABLE，不能声称已发送。

验证码：加密随机6位，5分钟有效；数据库只存 HMAC 摘要（pepper 在密钥系统），不可明文落日志。每号码60秒1条、每小时5条、每日10条；每 IP 每小时20条。每 challenge 最多5次错误，成功后一次性消耗；OTP verify 在行锁事务内避免并发重复消费。开发短信只允许 development/test，返回 dev 提示而非伪装真实发送。

登录verify携带Idempotency-Key；成功响应丢失时，原challenge+原key在120秒内返回同一session/token回执，回执使用和refresh相同的短时加密存储；不同key不能再次消费OTP。H5登录同样校验Origin。生产日志绝不输出验证码；自动化通过依赖注入的测试SMS inbox读取测试码，不增加公网“查验证码”后门。

`/auth/verify` 可首次创建账号，必须有当前 termsVersion/privacyVersion 的明确同意；旧账号遇新版协议通过 settings/隐私流程补确认，不能偷偷代同意。手机号用户枚举防护：一致的外部失败话术，内部原因进脱敏日志。

- Access JWT：15分钟，固定算法 EdDSA、issuer/audience，包含 sub/sid/jti/iat/exp；不把“知道 farmId”当访问权。每请求核验 session 未吊销，session 表索引保证查询成本。
- Refresh：32字节随机 opaque token，30天绝对有效，存 hash，不延长原 session 的绝对寿命；每次成功轮换。
- H5：refresh 仅 Secure/HttpOnly/SameSite=Strict cookie，Path=/api/v1/auth；access 只在内存。不放 localStorage。
- App：refresh 只能放已验证的系统安全存储，access 内存；不允许以 uni.setStorage 充当安全存储。
- cookie 驱动的 refresh/logout 仅接受精确白名单 Origin，必须带 `X-Client-Platform:h5`；拒绝缺 Origin、跨站和简单表单请求。App 走显式 body refreshToken，不依赖浏览器 cookie。平台字段不是授权依据。
- refresh 必带 UUID Idempotency-Key；相同旧 token + 相同 key 在120秒内重放同一轮换结果，服务端仅短时保存加密回执（密钥外置）。旧 token 换别的 key 再用即撤销该 session，防 token 重用。客户端单飞 refresh。
- logout 撤销当前 session 并清 cookie；session 列表/撤销允许主动踢掉遗失设备。改手机号、账号找回、微信授权不在 v1，不能留假的按钮。

默认 API 限流每 session 每分钟120次，突发30；mutation 每分钟60批，最多50命令/批。以上是初始配置，压测后调整但不可取消 OTP 防刷。多 API 实例时限流状态放 PostgreSQL 或经过验证的共享实现，不能继续用进程 Map。

## 5. 安全、隐私与权限

- 每条业务查询、变更、下载、导出都以已认证用户拥有的 farm 作为边界；跨账号一律404，不泄漏存在性。附属资源用 `(farm_id,id)` 关联校验；不可只查 UUID。
- 一个 farm 只有一个 owner。成员、邀请、代理登录不实施。技术支持不能默认看农户账本；应急访问需工单、限时权限、审计。
- 正常 API 数据库角色非 superuser/非 migration role；对 revision/idempotency 审计表无 UPDATE/DELETE。迁移、保留期清理和隐私清除使用独立受控角色。
- SQL 参数化；所有写入严格 Schema（unknown key 拒绝）、长度/字节限制；HTML 不作为用户备注执行；CSV 防公式注入；远程来源 URL 不允许服务器任意抓取，防 SSRF。
- 默认请求体512KiB，sync 单批2MiB，照片8MiB/张，单账号私有媒体配额2GiB（初始可配置）。上传/任务有 owner 检查。
- 媒体本身属于用户台账；**训练回流是另一份授权，默认关闭**。不得因为用户同步照片就认定可训练。v1 不做训练收集。
- 明文手机号需查询时做受控字段加密，另存 HMAC(phone) 唯一索引；备份和桶服务端加密，密钥不随备份放同位置。
- HTTPS、CSP、严格 CORS、私有桶、最小 IAM；外部流量只到 Caddy443，数据库和 MinIO 管理端不公网暴露。
- 隐私/账号注销按 04 的保留/清除规则实施。法规适用、备案、短信/内容合规须由负责人核查，本文不是法律意见。

## 6. 部署与配置

生产建议：同地域 API/worker 与托管 PG，另一个故障域存备份；私有对象存储。开发 Compose 含 API、worker、PG17、MinIO、Caddy。开发不等于生产 HA；单台 API 故障仍会短暂停服，离线本地记录不能因此停用。

必须校验的环境变量：`NODE_ENV,PORT,DATABASE_URL,APP_ORIGIN,ALLOWED_ORIGINS,JWT_PRIVATE_KEY,JWT_PUBLIC_KEY,JWT_ISSUER,JWT_AUDIENCE,REFRESH_REPLAY_KEY,OTP_HMAC_KEY,PHONE_ENCRYPTION_KEY,PHONE_INDEX_KEY,CURSOR_HMAC_KEY,S3_ENDPOINT,S3_REGION,S3_BUCKET,S3_ACCESS_KEY,S3_SECRET_KEY,SMS_PROVIDER,SMS_CREDENTIALS,BUILD_SHA`。仅开发允许 SMS_PROVIDER=dev；生产不能有 localhost/API、默认密钥或公开桶。KB 签名由**受控发布任务**取密钥，不把私钥发给 API/客户端 —— 落地成：`KB_SIGNING_KEY` **只配给 worker**（compose 里只有 worker 服务有这一项），API 只往 `kb_publish` 队列投任务；`main.ts` 发现 API 上有它会告警。它不进启动校验（不配也能起，只是点发布会失败，原因写进 `content_publish_jobs.error`）。

Secrets 从宿主 secret manager/文件挂载注入；`.env.example` 只写假值与解释。JWT 与加密密钥要有 keyId 和轮换预案；加密老 key 保留至数据重加密完，不能只换环境变量导致旧数据不可读。

健康检查：`/health/live` 只表示进程活着；`/health/ready` 检查数据库及 schema 版本，失败503。对象存储/短信异常不使所有记账 API失去 readiness，但对应能力必须报错并告警。

优雅退出：摘流→停接新任务→等待在途事务最多30秒→未完成任务可重试→关连接。应用发版不自动执行破坏性迁移；独立 migration job 先做 schema，再发兼容此 schema 的新服务。发生破坏性契约切换时在维护窗口一次升级客户端/API，不保留两套旧字段双写。

## 7. 运维目标与演练

目标非实测：月度核心 API 可用性99.5%；普通查询/写入 p95≤500ms（不含网络、短信、图片上传和导出）；错误率<0.5%（排除预期4xx）。测量方法和数据量在验收文件。

数据库启用托管 PITR，**业务行 RPO≤15分钟、RTO≤4小时**；每日快照保留30天、异地加密副本。照片异地备份 **RPO≤24小时**，与数据库目标不同，恢复报告必须列缺失照片，不能宣称全数据15分钟恢复。任务文件/导出可重新生成，不混同原始照片。

每月向隔离环境做一次真实恢复，恢复后禁外发短信/推送，核对数量、金额、外键、附件清单，回放账号删除清单再开放访问。上线前必须做一次。数据库 volume 存在、pg_dump 退出0或“云服务开了备份”都不是恢复证明。

监控：API延迟/5xx、DB连接/锁等待/磁盘、任务队列最老等待、sync冲突/失败、对象处理失败、最后成功备份时间、复制落后。建议阈值：5xx>1%持续5分钟、DB可用空间<20%、关键备份超过24小时未成功、worker队列最老>10分钟。告警发给真实负责人，日志保留30天，不含用户正文。
