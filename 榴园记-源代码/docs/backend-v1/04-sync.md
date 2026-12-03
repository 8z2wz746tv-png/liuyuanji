# 04 · 离线、多设备与数据完整性协议

## 1. 客户端必须一起实现的部分

后端不能单独修复“没网不能打开/记录丢失”。H5 使用 IndexedDB，实体与 outbox 在**同一个本地事务**提交；Service Worker缓存版本化应用壳/静态资源，不缓存认证API到公共缓存。原生 App 使用已验证 SQLite adapter及持久照片目录。没有SQLite插件实机证据时，不声称Android离线已完成。

本地库至少有 entities、outbox、sync_state、drafts、local_media、conflicts、jobs_cache。每个账号独立命名空间。deviceId=一次安装生成的UUID，不是安全身份；重装生成新值。

UI的“保存”顺序：

1. 校验→生成entityId与operationId→同事务写本地实体/outbox。
2. 本地事务成功才显示“已存本机，待同步”；失败保留草稿，提示空间/权限问题。
3. 网络可用且认证有效时发队列；服务端回执落本地后显示“已同步”。
4. 临时图片先复制到持久目录/IndexedDB Blob，再允许离开拍摄流程。不能只留临时路径。

浏览器缓存清理、设备丢失、卸载可能永久丢失未同步内容；申请 persistent storage不保证浏览器永不回收。界面要显示最后同步时间和待同步数量，不能把“已存本机”说成“云备份成功”。首次未在线安装/未缓存壳时不承诺离线打开。

退出时若有pending/blocked outbox，不得自动清库：提供继续同步、取消退出、明确确认后隔离保留本地数据三选项；新账号不能看到上个账号的库。安全退出清access/refresh；已保护的离线台账不因token过期自动删除。公共/共享设备不允许不经提示留下可读账本，首版可禁止在有未同步数据时完成普通退出，另提供“丢弃本机未同步内容”二次确认。

## 2. 命令生命周期

outbox state=pending/sending/acked/conflict/rejected；网络失败回pending；进程重启将旧sending回pending。operationId在重试中不变。发送前以entity为单位串行，不把同一实体多个版本并发提交。

一条尚未发送的create可在本地合并后续修改；一旦发过，内容和operationId冻结。离线连续修改的后续命令在前序ack后再赋正确expectedVersion。冲突/rejected的实体暂停后续命令，不能继续刷请求。依赖项先排：block→tree→业务记录；media ready后才能作为mediaIds依赖。

重试：网络/503用指数退避1/2/4/8/…最高60秒加随机抖动；429遵守Retry-After；401单飞refresh，失败要求重新登录但保留队列；422/409不能自动换ID重试覆盖。最多连续10次后暂停后台自动重试并显示“点此重试”，网络恢复/用户操作可再启动，不无限刷上游。

## 3. 服务端逐命令事务（关键算法）

所有写核心实体的代码，包括后台任务/迁移，必须复用此事务服务：

```text
BEGIN
  验证当前 session/user，锁对应 farm 行 FOR UPDATE，并校验 owner/status
  按 (farmId,operationId) 查 receipt
  已有：hash相同→读原回执，COMMIT返回duplicate；若正文已因物理清理擦除则RECORD_PURGED；hash不同→409，不改库
  create还须查entity_tombstones，禁止复用已清理ID
  校验 action + expectedVersion + 当前实体 + 跨行约束/父级/媒体/日期
  create 或 WHERE id/farm/version 的 UPDATE；任何一步失败整个命令回滚
  农事materials/关联表一起写；observation的items/fruit scopes一起写
  更新 farm.change_seq = change_seq + 1，取出 seq
  插 record_revision、change_log完整公开快照/墓碑、receipt
COMMIT
  才能返回applied
```

hash是RFC8785规范化JSON的SHA256，覆盖entityType/entityId/action/expectedVersion/data，不包含requestId/发送时刻。不要用普通 JSON.stringify键顺序当跨平台规范。operationId唯一约束作为并发最后防线。

首版每farm串行写，换取简单明确的提交序号，不能使用bigserial/nextval当同步水位：那会有“序号大者先提交，游标跳过后提交的小序号”问题。farm锁、序号、业务数据、日志在同一事务，保证可见seq严格按提交顺序。未持锁的写路径必须由集成测试判红。

一条observation可产生多个fruit子实体，每个可同步实体各占连续seq；事务末seq是该命令changeSequence。只向客户端返回全部原子提交结果，不暴露一半创建的果实。farm级锁串行成本在负载测试中测，不因“以后会扩展”提前拆分。

数据库错误不能变成普通rejected继续掩盖：不可恢复事务异常使请求5xx，记录requestId；前面已提交命令保留，客户端重放防重。业务rejected不写成功receipt；用户修正输入必须用新的operationId。

## 4. 冲突解决

客户端expectedVersion落后→返回conflict/currentEntity，绝不按updatedAt最后写入获胜。界面展示“你本机的修改”和“服务器最新内容”。

- 采用服务器版本：保留本机草稿/必要审计，丢弃被拒命令及依赖链，更新本地。
- 保留本机版本：用户明确选择后，以当前server version及**新operationId**重发完整replace。
- 两边都保留：仅在有业务意义时复制为新记录/新ID，提示可能重复记账；默认不建议金额记录这样处理。

本地有未确认修改时，拉取的远程实体放shadow_server，不覆盖本地草稿。收到重复旧回执时只ack相应命令；entity.version低于已知server version不可倒退覆盖。自己的已确认回执与后续changes也不能重复叠加统计。

## 5. 增量游标

GET sync/changes 需要cursor；不能用cursor=null猜全量。返回changes（升序）、nextCursor、hasMore、serverTime。每条含sequence/entityType/entityId/version/action/payload；delete的payload=null。页大小默认200，最大500。

cursor是HMAC签名的不可透明使用对象，内部含farmId、syncEpoch、lastSeq、issuedAt。BIGINT序号在JSON用数字字符串，避免JS 53位精度丢失。错误签名400，跨farm/epoch失效或已落后180天保留水位410/SYNC_RESET_REQUIRED。

有新更改时nextCursor到本页最后seq；空页不回退。hasMore按同一次查询取得的可见最高seq计算，后续新写入下一轮再读。每条应用和cursor前进必须在同一本地事务；中途崩溃重拉同页，依赖version幂等。

恢复后的数据库可能回到较早seq，因此任何生产DB PITR/逻辑恢复切换都必须更换每farm.sync_epoch并废弃旧游标，不能仅凭seq数字接着同步。客户端保留outbox，用新快照对账，未知已成功回执需要人工/恢复清单核查，不能自动重复记账。

epoch变化必须先保留**整个旧本地库只读副本**（不只outbox），与恢复快照比较已ack实体的缺失/版本倒退，生成待恢复清单。未经用户确认不能覆盖这份可能比服务器更新的数据；恢复候选以新operationId和当前服务器版本补入，必要时复制为新ID并明确去重依据。数据库RPO以内的损失必须报告，不能靠强制清客户端掩盖。

## 6. 首次/过期设备全量快照

POST sync/bootstrap →异步job。worker用**同一个 PostgreSQL REPEATABLE READ READ ONLY事务**读取farm.change_seq、sync_epoch及所有实体/关联；此一致MVCC快照的seq作为highWaterMark。不能先分页查实时数据，最后随便记一个最新seq。

事务不等客户端来下载；在worker生成JSON artifact，目标≤120秒，超过安全限制失败并告警。snapshot schemaVersion=1，含farmId/epoch/highWaterMark/generatedAt/entities/可恢复tombstones/media清单；不含凭证、手机号密文、服务器私钥或未授权训练数据。最大解压100MiB，超过返回SNAPSHOT_TOO_LARGE并人工升级方案，不能截断成功。

job ready后客户端校验SHA256与manifest，先写**临时数据库/影子表**，完整验证外键/数量后原子切换本地可见版本。快照自带由服务端签发的changesCursor（对应highWaterMark），切换后从它拉增量。快照生成期间的写入不会漏。

重置前保存本机outbox/草稿/未上传媒体；不能“清缓存重来”。如果同ID服务器已有行，按version/receipt对账；冲突展示。下载URL5分钟，artifact24小时；过期重新生成。分页快照不在首版实现，不能自己加一套缺少快照边界的分页API。

## 7. 回收站与恢复导入

删除是version+1墓碑，立即参与changes；30天回收站、180天日志的关系见02。离线删除与别处编辑冲突时要求用户选择；旧create重放命中receipt，不得复活已删/已清理实体。

完整导出ZIP不是v1要求；JSON schemaVersion=1包含实体快照+关联+媒体清单与SHA256，不含照片二进制。恢复工具命令约定：

```text
npm --prefix backend run restore:check -- --file <backup.json> --owner <userId>
npm --prefix backend run restore:apply -- --plan <planId> --confirm <planSha256>
```

check只读验证版本、大小、日期、ID/外键、金额、重复和来源，生成有期限的plan、计数和差异；apply只能恢复到**新farm**，重新映射所有ID与外键，保留import来源；同plan重复执行返回同一newFarmId。apply需受控运维身份和人类确认，不暴露公网接口。缺照片时列missingMedia并保留文字账本，绝不编一张占位照片假装恢复。

历史服务器farm.json用独立legacy importer转换，不假装与完整导出schema相同；先备份、预检、确认、不混演示数据。见05。

## 8. 账号注销与灾备删除清单

需同手机号新OTP（purpose=delete_account）确认申请。7天冷静期期间禁新业务写入，允许查看/导出和取消；其它已登录设备撤销。到期受控job在24小时内清除在线业务、照片、同步日志、回执与身份映射；有法律保留义务的数据隔离并告知范围，不默默保留可继续使用的账号。

删除完成前先把不可逆账号标识/清除时间写到独立受限“删除manifest”（无手机号原文），并可靠复制。灾备恢复后，**在开放流量前回放删除manifest**，再次清除被旧备份带回的账号/对象。备份最长35天滚动淘汰；不能宣称用户注销瞬间所有备份物理消失。

取消仅在cooling_off状态允许，必须当前用户且fresh OTP（purpose=cancel_deletion）；进入purging后不能恢复，返回INVALID_STATE。删除任务重复运行无额外副作用。没有真实执行清除和恢复回放测试，不可上线注销能力。
