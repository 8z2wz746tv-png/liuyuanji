# 02 · 数据模型与业务约束

本文件定义持久化语义；HTTP 字段精确拼写/枚举见 openapi.json。实现时生成 migration、类型和 Schema，不以 `unknown[]`、任意 JSON 存整座果园代替关系建模。

## 1. 全局规则

- 新业务 ID 使用客户端生成 UUIDv7，接收合法 UUIDv4/v7（离线不请求服务器发号）。服务端也用 UUID；禁止 Date.now() 当唯一 ID。历史非 UUID 只在迁移映射中存在。
- 业务时间：`occurredOn` 为真实作业日，DATE；`occurredTime` 可空，为当地 HH:mm。`createdAt/updatedAt` 是服务端 UTC RFC3339 时间，TIMESTAMPTZ；不能用创建日替代作业日。首版 farm 固定 Asia/Shanghai、CNY，不允许改时区/币种。
- 作业日期 1900-01-01 至果园当地今天；未来工作用 task，不冒充已完成农事。离线设备时钟错误时服务器拒收并保留本地草稿。
- 金额用 NUMERIC(11,2)，范围0.01—999999999.99，API 十进制字符串且恰好两位小数；不得 JS 浮点计算、不收负金额，用 direction 区分收支。
- 物料数量/重量用 NUMERIC(12,3)，范围0.001—999999999.999，API 恰好三位小数字符串；面积 NUMERIC(10,3)，范围0.001—1000000.000（上界另加 CHECK）。重量统一 kg；页面可显示斤，但保存前以十进制精确转换，1斤=0.5kg。
- null=未知/未填，0=实测为0，[] = 确实没有成员/结果。SQL NULL 与空字符串不混用。输入字符串 trim，空的可选文本规范化为 null；Schema 格式校验后还要做跨字段校验。
- 核心可同步行有 `id,farm_id,version INT>=1,created_at,updated_at,deleted_at nullable`。创建 version=1，每次成功替换/删除/恢复 +1；仅服务端能赋值。不能依赖客户端 updatedAt 决定覆盖。
- 所有跨业务关联均用 `(farm_id,id)` 复合唯一键/FK；单 UUID FK 不足以阻止跨账号关联。所有普通读默认 `deleted_at IS NULL`。
- 物理外键默认 RESTRICT，不级联删除用户账本。软删除、回收站、隐私清除是三种不同路径。

## 2. 表清单与索引

字段未特别写 nullable 的都 NOT NULL。created_at 缺省 now()，时间统一由注入 Clock 产生。除真正自由文本外，不用 JSONB 存可查询业务字段。

### 2.1 身份与果园

| 表 | 核心列与约束 |
|---|---|
| users | id PK；phone_ciphertext TEXT；phone_hmac BYTEA UNIQUE；status active/deletion_pending；terms_version/privacy_version TEXT；consented_at TIMESTAMPTZ；created_at |
| otp_challenges | id PK；phone_hmac；otp_hmac；expires_at；attempts 0..5；consumed_at NULL；provider_message_id NULL；request_key UUID UNIQUE；发送状态及失败码。手机号限额使用独立 bucket，不能靠读取日志 |
| auth_sessions | id PK；user_id FK；platform h5/app；device_label≤80；expires_at；revoked_at NULL；created_at；last_seen_at。索引 user_id,revoked_at |
| refresh_tokens | token_hash BYTEA PK；session_id FK；expires_at；consumed_at NULL；replaced_by_hash NULL。旧 hash 保留至 session 过期以检测重用 |
| refresh_replays | session_id + request_key PK；old_token_hash；response_ciphertext；expires_at≤120秒。仅此处允许短期可解密 token 回执 |
| user_settings | user_id PK/FK；version；notifications_enabled false默认；text_size standard/large默认large；updated_at。权限同意与“希望收到通知”不是一回事 |
| farms | id PK；owner_user_id FK；timezone='Asia/Shanghai'；currency='CNY'；sync_epoch UUID；change_seq BIGINT默认0；created_at。索引 owner_user_id,id |
| scopes | id PK；farm_id FK；kind plot/block/tree/fruit；parent_id NULL；label≤80；cultivar≤80 NULL；note≤2000 NULL；lat/lon NUMERIC NULL；area_mu NULL；planted_on DATE NULL；planting_precision day/month NULL；traits TEXT[]最多12；reported_health normal/needs_attention/unknown NULL；archived BOOLEAN默认false；observation_id NULL；fruit_index INT NULL；公用版本列。UNIQUE(farm_id,id)，parent 的复合FK。结构规则见下 |

scopes 的权威树：plot → block → tree（可选）；fruit 的 parent 是它所属 observation 的 block/tree，而不是另外一张图里的 fruit。根 plot 的 id 等于 farm.id；果园名称只存在 scopes.label，farms 不再复制名称。创建 farm 必须在一个事务内创建根 scope 和至少一个 block。

必须实现的约束（能用 CHECK/FK 的放数据库，跨行关系用约束触发器或同事务 service + 数据库测试）：

1. plot.parent=null 且 id=farm_id；每 farm 恰好一个活 root。block.parent 为同 farm plot；tree.parent 为同 farm block；fruit.parent 为同 farm block/tree。其他边一律拒绝，禁止环。
2. 任一已创建 scope 的 kind/parentId 不可改；迁移地块、合并树不在 v1。历史记录不因移动祖先而被重新解释。
3. lat/lon 同时为空或同时有效，WGS84 范围；高德 GCJ-02 不能直接当 WGS84 保存，客户端转换失败就留空说明。
4. tree 才能填 plantedOn/plantingPrecision/traits/reportedHealth；month 精度用当月1日落库但 API 仍保留 precision，不能展示成“1日确切种植”。不得反推树龄替代实际栽植日。

   plantedOn与precision同空或同非空，不超过当地今天；month精度必须为当月01日。非tree的traits=[]，其余树专属字段null。areaMu仅plot/block可填；fruit的cultivar/lat/lon/areaMu/树专属字段均null或空集合，label由“本次第N个”生成，不能手填为永久果号。ScopeData的所有可空字段在完整replace时显式带null，避免部分更新暗藏旧值。
5. fruit 只能由 observation 事务创建，observation_id/fruit_index 必填，其他 kind 必为空；UNIQUE(farm_id,observation_id,fruit_index)。fruit 不允许直接手工新增，不承诺物理果身份。
6. tree 的 label 在同 block 内活跃记录中大小写归一后唯一；block label 在同 root 中同理。建库用部分唯一索引，不只做先查后插。
7. plot 不可删；删除 block/tree 前必须无任何活跃子 scope，且无直接关联的业务行/历史记录（含回收站记录）。有历史时通过archived=true归档，不假删除。v1 不实现批量级联删除。
8. scopes 的 deleted_at 只用于“空档案误建”的回收；最后一个活 block 不得删除。恢复时重做唯一性/父级状态检查。
9. archived只允许block/tree；plot/fruit必须false。任一祖先已归档时禁止往该分支新建记录/档案，但允许查询、纠错现有记录和解除归档；报表仍包括未删除的历史。新记录要求作用域整条祖先链未删除/未归档。归档不改parentId、不复制历史。

### 2.2 农事与钱粮台账

| 表 | 核心列与约束 |
|---|---|
| operations | 公用版本列；scope_id复合FK；kind；custom_label≤12 NULL；occurred_on DATE；occurred_time TIME NULL；note≤2000 NULL；worked_area_mu NULL；irrigation_volume_m3 NULL；duration_minutes INT 1..10080 NULL。索引(farm_id,occurred_on DESC,id DESC)、(farm_id,scope_id,kind,occurred_on) |
| operation_materials | operation_id + ordinal PK；farm_id；product_name≤120；registration_no≤80 NULL；quantity NUMERIC(12,3)；unit；water_volume_l NUMERIC NULL；label_pre_harvest_interval_days INT 0..365 NULL；label_reference≤500 NULL。同操作≤20项；整组随 operation 版本替换 |
| ledger_entries | 公用版本列；scope_id复合FK；direction expense/income；category；amount NUMERIC(11,2)>0；occurred_on/time；counterparty≤120 NULL；related_operation_id NULL；related_harvest_id NULL；note≤2000 NULL。索引(farm_id,occurred_on DESC,id DESC)、(farm_id,direction,category,occurred_on) |
| harvests | 公用版本列；scope_id（限plot/block/tree）；occurred_on/time；weight_kg NUMERIC(12,3)>0；grade≤40 NULL；note≤2000 NULL。索引(farm_id,occurred_on DESC,id DESC) |
| tasks | 公用版本列；scope_id（限plot/block/tree/fruit）；title≤80；due_on DATE；status open/done/cancelled；completed_at NULL；related_operation_id NULL；note≤2000 NULL。索引(farm_id,status,due_on,id) |
| record_media | farm_id；entity_type operation/ledger_entry/harvest/task/observation；entity_id；media_id；ordinal；复合PK(entity_type,entity_id,media_id)。必须通过实体服务验证目标/媒体同属farm且active，不直接开放此表的写API |

农事 kind 复用当前 src/domain/operation.ts 的标识；非 custom 的 customLabel 必为 null，custom 必须非空。irrigation 才能写灌水量/时长；spray/fertilize 才能有 materials。用量缺失时材料列表可以为空，不强迫农户编一个数。填写一项材料则名称、quantity、unit 都必须完整。

单位不自动猜：“袋”不能无包装重量换成“公斤”。材料中 labelPreHarvestIntervalDays 是**用户抄录的标签信息**，不是系统认证结果；非空必须有 labelReference。缺任意药剂间隔或用药历史不完整时，不得推出“安全可采收”。v1 不自动生成剂量、不自动判断农药合法性，不阻止农户记录事实。

ledger category 的 direction 白名单由 OpenAPI 定义：expense 允许 fertilizer/pesticide/labor/water/equipment/transport/other；income 允许 fruit_sale/subsidy/other。关联 operation 只能 expense；关联 harvest 只能 income/fruit_sale；不允许同时关联两者。被引用实体软删除时仍保留历史链接；读端显示“关联记录已删除”，不能级联删钱。

**一笔农事和一笔支出是两条不同事实。** operation 不存 cost，防止汇总双算；快捷录入“施肥+支出”通过两条 mutation 发送，前一条成功后一条失败时明确显示“农事已记，支出待处理”，不谎称整批原子成功。v1 批处理是逐命令事务，不对整批承诺原子性。

采收重量不等于销售重量；收入金额是用户实际到账/记入的金额，v1 不实现应收应付账期，不自动按重量×报价生成收入。修改关联记录不自动修改已入账金额。

任务只有计划，不混入已完成农事。完成任务不自动生成 operation；用户可在确认后另记农事并建立关联。completedAt 由服务端按状态转换设置，不能由客户端伪造。

### 2.3 照片、识别与内容

| 表 | 核心列与约束 |
|---|---|
| media | id PK；farm_id；object_key UNIQUE；original_name≤120；declared_sha256；actual_sha256 NULL；byte_size BIGINT；mime_type；state awaiting_upload/processing/ready/rejected/deleted；failure_code NULL；processed_object_key NULL；created_at；expires_at NULL；version。索引(farm_id,state,id) |
| observations | 公用版本列；scope_id限block/tree；captured_at TIMESTAMPTZ；media_id复合FK NULL（人工判断可无图）；task phenology_detection/disease_classification/manual_stage；source device_model/manual；model_id/model_version NULL；status accepted/abstained；stage NULL；confidence NULL；disease_class NULL；reason≤500 NULL；supersedes_observation_id NULL。必须是同farm observation；禁止循环；索引(farm_id,scope_id,captured_at DESC,id DESC) |
| observation_items | scope_id（fruit）PK/FK；farm_id；observation_id复合FK；fruit_index>=1；stage NULL；confidence 0..1；box_x/y/w/h 0..1；size_grade NULL；diameter_mm NULL；defects JSONB NULL。UNIQUE(observation_id,fruit_index)。仅检测任务有项目 |
| weather_cache | location_key PK（WGS84两位小数，不混坐标系）；snapshot_id UUID；payload JSONB；fetched_at；provider_time NULL；expires_at；provider TEXT。上游响应严格验证后入缓存 |
| kb_releases | version BIGINT PK；payload_object_key；signature；sha256；generated_at；status published/retracted。签名对象原始字节不可改；更正发更高版本 |
| articles | id UUID PK；kind article/policy；title≤120；summary≤500；body纯文本段落JSON；source_name；source_url；published_at；region_code NULL；valid_until NULL；rights_note；status draft/published/withdrawn；updated_at。只读公共已发布内容，v1 内容发布走受控CLI而非公网管理员接口 |

识别原始输出与人工判断不混：device_model 是设备自报结果，不是服务器验证过的模型准确率；不信任客户端上报作为医疗/农药结论。phenology_detection 的 stage/类别来自当前实际模型词表；disease_classification 只有整图一个标签，**不得创建一颗“全图框假果”或输出期别**；manual_stage 的 confidence/model 字段必须为 null。低置信/拒答有单独 status/reason，不写 healthy 冒充成功。观察创建后内容不可修改，只可撤回(软删除)或新增人工更正并 supersedes。

水果检测 items 每次照片独立；数量叫“该次检出数”，累计照片检出数不是当前产量，历史混合也不是当前成熟度。照片果实 id 使用新 UUID，旧 `<shotId>:<index>` 由迁移映射，UI序号只在当前 observation 内有效。没有参照物，diameterMm 必为 null；v1 不收 diameterMm，留数据库 NULL，避免 AI顺手造绝对直径。

media只有 ready 才可附到业务记录。没有 ready 的照片时农事正文仍可先同步，图片显示待上传；一旦上传完成，以新版本替换 mediaIds。业务 API 不保存临时路径/blob URL/永久公开 URL。

### 2.4 同步、审计与后台工作

| 表 | 核心列与约束 |
|---|---|
| mutation_receipts | (farm_id,operation_id) PK；user_id；device_id；request_hash；entity_type/entity_id；entity_version；change_sequence；result JSONB NULL；created_at。只存已提交变更，无自动短TTL；相同ID不同payload冲突。实体物理清理时清result正文，保留最小防重元信息 |
| entity_tombstones | (farm_id,entity_type,entity_id) PK；last_version；purged_at。实体物理清理时写入，账号存续期间保留，阻止更换operationId后复用已清理的entityId；不含用户正文 |
| api_idempotency | (principal_key,route_key,request_key) PK；request_hash；state；response_status；result JSONB NULL；resource_id NULL；expires_at；created_at。供非mutation写入口使用；principal_key为userId或OTP号码HMAC，不能存手机号原文。登录/refresh敏感回执走独立加密表，不在此明文存token |
| change_log | (farm_id,seq BIGINT) PK；entity_type；entity_id；entity_version；action upsert/delete；payload JSONB NULL（upsert完整公开快照，delete不含正文）；committed_at。范围游标与保留见04 |
| record_revisions | id UUID PK；farm_id；entity_type/entity_id；version；actor_user_id/device_id；operation_id；action；before/after JSONB NULL；created_at。UNIQUE(farm_id,entity_type,entity_id,version)，普通app角色只insert/read；业务行不可无revision更新 |
| jobs | id PK；user_id；farm_id NULL；type export/bootstrap/account_deletion；state queued/running/ready/failed/expired；request_key UUID；request_hash；input JSONB；artifact_key NULL；artifact_sha256 NULL；byte_size NULL；snapshot_seq NULL；snapshot_epoch NULL；error_code/message NULL；created_at/started_at/finished_at/expires_at。UNIQUE(user_id,type,request_key) |
| rate_buckets | key HMAC PK；window_start；count；expires_at；多实例原子递增。不能保存手机号原文 |
| deletion_requests | id PK；user_id；confirmed_at；state cooling_off/purging/done；purge_after；completed_at NULL；外部删除manifest标识；账号解封/取消状态依据04 |

jobs 是对外业务状态；pg-boss 是运行调度。不用用户 job.id 当 pg-boss 内部表结构契约。创建 job 与发队列消息同事务；版本不支持共享事务则用 transaction outbox 表桥接，不做“先commit再发消息”的丢任务窗口。worker 至少一次执行，必须以 job.id 幂等；重复执行不得生成两份导出记录或再次发送外部动作。

## 3. 删除与长期保存

核心记录不自动到期删除；默认保存至用户主动删除或注销。普通软删除可恢复30天，正常列表/汇总立即排除；30天后清理业务正文和无引用附件。revision/change_log 可能仍保留历史正文至各自保留期，必须在隐私说明披露，不能声称30天物理全消失。

change_log 保留180天（过期设备走全量快照）；revision 保留365天；mutation_receipts 的 operationId/requestHash/必要结果元信息在账号存续期保留，避免延迟重放复活已物理清理的记录。实体清理时擦掉其receipt完整快照；旧命令再来返回rejected/RECORD_PURGED而非复活或编造旧实体。账号注销是特殊优先清除路径：在线业务/日志/回执/对象在7天冷静期后24小时内完成清除或法律要求的受限保留，备份最长35天自然淘汰，期间不得恢复上线已删除内容。

回收站恢复不是覆盖导入；恢复记录需 expectedVersion，重做父级、唯一性、关联存在性检查。不允许复活已超30天清理的数据；返回410/RECORD_PURGED。

## 4. 读取与统计口径

- 普通列表按 occurredOn DESC,id DESC 排序，稳定 keyset cursor；createdAt 不参与账本日期筛选。
- scope 查询支持 exact/self_and_ancestors/subtree，默认 exact。self_and_ancestors 用于单树看继承农事，返回 originScopeId/inherited；subtree 用于园子/片区汇总。不得把“继承可见”当成创建了多条记录。
- 汇总以物理记录 id 去重、仅未删除行；相同10元园级支出在100棵树视图里可见，果园总支出仍是10元。
- 汇总输出 expenseTotal、incomeTotal、netRecordedCashFlow=income-expense、harvestWeightKg；不得叫“净利润/真实产量/完整成本”。返回期间、口径、缺失说明。月底 DATE边界按 Asia/Shanghai；含 from/to 两端，数据库转换禁止服务器时区漂移。
- 不把不同单位的材料相加；不把采收重量当售出重量；不将模型检测数折算斤/公斤。
- 统计与数据列表同一权限过滤；不能为了快把别的账号总量带进缓存。缓存 key 至少有 farm_id+period+scope+最新业务变更序号。
