# 03 · HTTP 接口与变更契约

精确路径、Schema、枚举和必填项见 [openapi.json](openapi.json)。本文件只解释调用语义。统一前缀 `/api/v1`，生产同域 HTTPS。`/health/*` 在站点根，非 /api/v1。

## 1. 通用响应

成功：`{ "ok": true, "data": ..., "requestId": "..." }`。

失败示例（HTTP409）：

```json
{
  "ok": false,
  "code": "VERSION_CONFLICT",
  "message": "这条记录已在其他设备修改",
  "hint": "查看最新内容，选择保留哪一份后重新保存",
  "details": { "entityId": "019a0000-0000-7000-8000-000000000003", "currentVersion": 3 },
  "requestId": "req-example"
}
```

字段校验错误 details.fieldErrors 为 `{path,message}` 数组。未知服务端错误返回 INTERNAL，不泄漏 SQL、密钥、堆栈。响应带 `X-Request-Id`；有前端传入的 traceId 必须校验，不能信任任意日志内容。

| HTTP | code与意义 |
|---|---|
| 400 | VALIDATION_FAILED、INVALID_CURSOR、INVALID_STATE |
| 401 | UNAUTHENTICATED、TOKEN_EXPIRED、OTP_INVALID |
| 403 | FORBIDDEN（如已知自身操作受限，跨账号资源不用它） |
| 404 | NOT_FOUND（含别人的资源） |
| 409 | VERSION_CONFLICT、IDEMPOTENCY_CONFLICT、DUPLICATE_LABEL、DEPENDENCY_MISSING、HAS_DEPENDENTS |
| 410 | SYNC_RESET_REQUIRED、RECORD_PURGED、ARTIFACT_EXPIRED |
| 413/415 | PAYLOAD_TOO_LARGE / UNSUPPORTED_MEDIA_TYPE |
| 422 | BUSINESS_RULE_VIOLATION（跨字段/日期/关联的业务校验） |
| 423 | ACCOUNT_DELETION_PENDING |
| 429 | RATE_LIMITED；必须带 Retry-After |
| 500/503 | INTERNAL / SERVICE_UNAVAILABLE、PROVIDER_UNAVAILABLE |

补充业务码：MEDIA_NOT_READY/MEDIA_REJECTED 对应409；QUOTA_EXCEEDED对应422；SNAPSHOT_TOO_LARGE作为job失败码（异步任务状态失败），不能截断文件后仍ready。

OpenAPI Error.code 是唯一枚举；上表为分组说明，不在控制器再造一套错误字典。500的日志 requestId 必须能关联服务端堆栈，但日志本身不含正文或凭证。

媒体/业务配额与请求体超限分别按上表返回，不以HTTP200+空数组掩盖。记录层IDEMPOTENCY_CONFLICT在mutation结果rejected里表达，整请求幂等key冲突才是HTTP409；两者共享同code语义但层次不同。

## 2. 接口范围

| 模块 | 入口 | 行为 |
|---|---|---|
| 登录 | /auth/otp、/auth/verify、/auth/refresh、/auth/logout | 发码、登录/首次建号、轮换、退出 |
| 设备 | /auth/sessions、/auth/sessions/{sessionId} | 查已登录设备、踢设备 |
| 自己 | /me、/me/settings、/me/deletion-requests | 资料、偏好、注销申请/取消 |
| 果园 | /farms、/farms/{farmId} | 列表、创建、详情；首版不开放删除果园 |
| 核心写入 | /farms/{farmId}/mutations | scope/operation/ledger_entry/harvest/task/observation 的创建、整条替换、软删除、恢复 |
| 查询 | /farms/{farmId}/scopes、operations、ledger-entries、harvests、tasks、observations | 日期/作用域/类型筛选与keyset分页 |
| 单条/回收站 | /farms/{farmId}/entities/{entityType}/{entityId}、/trash | 读最新实体（含可恢复软删状态）、回收站 |
| 修订轨迹 | /farms/{farmId}/entities/{entityType}/{entityId}/revisions | 本账号记录365天内的变更前后快照，version倒序分页 |
| 汇总 | /farms/{farmId}/summary | 已记录收支/采收，绝不是利润/产量预测 |
| 同步 | /farms/{farmId}/sync/bootstrap、/sync/changes | 全量一致快照、增量游标 |
| 图片 | /farms/{farmId}/media/uploads、/media/{mediaId}、/complete、/download | 创建上传会话、状态、校验处理、私有临时下载 |
| 导出/任务 | /farms/{farmId}/exports、/jobs/{jobId}、/artifact | CSV/完整JSON/全量同步快照；异步任务 |
| 现有配套 | /farms/{farmId}/weather、/kb、/articles | 统一天气、签名知识库、公开资料 |
| 功能发现 | /capabilities | 明确 enabled/unavailable，不返回假行情/聊天 |

有意不为每个业务模块再加一套 POST/PATCH/DELETE 写路由：**所有离线可同步实体只有一个 mutation 写入口**，免得在线页面和离线队列走两套幂等/版本逻辑。REST 查询保持独立、可读；后续新增快捷写接口必须复用同一命令服务且另做契约审查。

## 3. 农事写入示例

```http
POST /api/v1/farms/019a0000-0000-7000-8000-000000000001/mutations
Authorization: Bearer <access-token>
X-Device-Id: 019a0000-0000-7000-8000-000000000099
Content-Type: application/json
```

```json
{
  "commands": [{
    "operationId": "019a0000-0000-7000-8000-000000000010",
    "entityType": "operation",
    "entityId": "019a0000-0000-7000-8000-000000000003",
    "action": "create",
    "expectedVersion": null,
    "data": {
      "scopeId": "019a0000-0000-7000-8000-000000000002",
      "kind": "fertilize", "customLabel": null,
      "occurredOn": "2026-10-14", "occurredTime": null,
      "note": "东片区施肥", "workedAreaMu": "3.000",
      "irrigationVolumeM3": null, "durationMinutes": null,
      "materials": [{
        "productName": "有机肥", "registrationNo": null,
        "quantity": "25.000", "unit": "kg", "waterVolumeL": null,
        "labelPreHarvestIntervalDays": null, "labelReference": null
      }],
      "mediaIds": []
    }
  }]
}
```

HTTP200代表**整批已被处理**，不是每条都成功。data.results 每条是互斥结果之一：

- applied：本次提交成功，有 entity 和 changeSequence。
- duplicate：之前相同 operationId 已成功，返回原回执及序号；不再写入。若实体已物理清理、回执正文已擦除，则返回rejected/RECORD_PURGED，保留防重元信息，不再制造实体。
- conflict：expectedVersion 不符，返回 currentEntity（只允许本账号），由用户决定。
- rejected：该条校验/关联/唯一性失败，code/message/hint；不产生该条的半成品。

commands 按数组顺序执行，每条独立事务。请求结构/认证/权限不对，整批 HTTP错误不处理任何命令；命令级业务错误放 results；数据库/进程中断允许前几条已提交、后几条无回执，请求返回5xx/断线时客户端用**原 operationId**重放整批，不能重新发号。

create 要求 expectedVersion=null；replace/delete/restore 必须正整数；replace 必须给完整 data，缺字段拒绝，不做隐式 patch。delete/restore 的 data=null。ID 一经创建永久不可重用。observation 不支持 replace；fruit scope 由 observation 创建，不支持直接 mutation。

每个命令必须严格按 entityType 校验对应 data Schema，即使 JSON 的 oneOf 从形状上匹配另一类，也要拒绝。服务端字段 id/farmId/version/createdAt/updatedAt/deletedAt 不允许出现在 data 内。

## 4. 冲突、删除、回读

替换示例：将示例命令 action 改成 replace、expectedVersion=1，附完整 data，并生成**新的 operationId**。成功返回version=2。另一个设备还拿version=1会 conflict，不覆盖。

删除示例：action=delete、expectedVersion=2、data=null；返回version=3/deletedAt非空，列表和统计排除。恢复用restore、expectedVersion=3。删除同样要幂等；已经删掉但用新的 operationId 再 delete，返回 INVALID_STATE，不假成功。

成功结果必须来自事务中的 `RETURNING` 并在同事务完成所有关联校验。正式验收再以独立请求/新连接回读、重启后核对；不能只测返回 JSON。与数据库串接的媒体和任务状态不可用内存伪造。

## 5. 列表、过滤与一致性

列表 data={items,nextCursor}，limit 默认50、范围1..200。实体列表items逐项为{entity,originScopeId,inherited}；scopes返回originScopeId=自己id/inherited=false。cursor不透明签名，绑定 farm、接口、过滤参数及排序；换过滤条件必须清cursor。普通列表是“实时列表”，并非跨页冻结快照；并发修改可能改变下一页内容，完整导出用一致快照任务。

排序固定：operations/ledger/harvest按occurredOn DESC,id DESC；tasks按dueOn ASC,id ASC；observations按capturedAt DESC,id DESC；scopes按createdAt ASC,id ASC；trash按deletedAt DESC,id DESC；farms按createdAt DESC,id DESC；articles按publishedAt DESC,id DESC。每种游标编码对应排序键；q匹配用户文本时转义SQL LIKE的%与_，不把它们当通配符。

通用业务筛选：from/to（包含两端）、scopeId、scopeMode、q（1..100纯文本包含检索，不当SQL/正则执行）；from/to须成对，范围≤3660天。kind/category/direction/status仅在对应接口有效；未知 query key 直接400，不静默忽略。scopeMode 非exact时必须有scopeId。pageCursor不与syncCursor混用。

single entity 可读仍在回收站的行，超期物理清理后410（有最小墓碑证明），从未存在404；禁止将“没查到”都当空白成功。

## 6. 其他写入口的幂等

创建果园、上传会话、完成上传、创建导出/全量快照、更新偏好都必须带 UUID `Idempotency-Key`，服务端以 user+route+key+规范化请求hash记录结果。相同key相同请求重放，改变请求409；并发相同key只能一个执行。业务任务key保留30天；创建果园/媒体资源的id唯一性继续防重。更新settings携带expectedVersion，采用同样乐观并发，但不进入farm变更流，由/me/settings单独回读。

OTP请求/verify/refresh用专用幂等规则，见01。退出/踢设备幂等，已撤销仍返回done=true，不重复生成审计事件。

## 7. 下载与任务

jobs type=export/bootstrap/account_deletion，状态 queued→running→ready 或 failed，已过期文件转expired。对外 errorCode/message 不暴露路径和provider凭证。worker崩溃后可重试，连续3次失败转failed并保留原因；任务状态跃迁使用行锁/版本。

任务完成字段completedAt由服务端设置，只有TaskStoredData响应包含，TaskData写入Schema不接受；open状态为null、首次转done取serverTime、done内改备注保留原完成时间、done转open/cancelled清null。任务创建允许open或done（补录已完成计划），创建cancelled拒绝。

ready artifact 下载前再次验证owner；返回有效期5分钟的私有URL、SHA256、byteSize、contentType、fileName。拿到URL的人在过期前可访问，所以不能放日志/分享；撤销会话后已签URL最多仍有效5分钟，不能承诺即时撤销。高敏场景可改认证代理下载，但不是v1默认。

导出过滤规则与列表一致，CSV使用UTF-8 BOM/CRLF便于中文Excel打开，防 `= + - @`、tab/CR开头单元格公式注入；对不可信文本前置单引号并标准CSV转义。JSON完整备份不修改用户文本。导出CSV面向查看，完整JSON包含manifest、结构版本、farm、所有实体/关联、媒体清单与校验和；对象本体备份仍由服务端运维保证，不假装JSON内已经打包所有照片。

**恢复导入不开放普通HTTP“覆盖全园”入口。** v1以受控CLI做预检→差异清单→人工明确确认→新farm导入→对账；不得覆盖原farm。恢复CLI的结构、幂等和验收见04/06。
