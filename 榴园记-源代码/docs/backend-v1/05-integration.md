# 05 · 接入现有工程与外部服务

## 1. 不能只把内存数组换成整份PUT

本机文件存档可以用于救急/迁移，但长期服务不能让设备A整份上传覆盖设备B昨天的记录。新服务只接受03的逐条版本命令；旧 `/v1/farm` 不保留双写/失败回退。切换前先导出旧数据并确认，切换后旧文件只读保留供人工恢复，不能静默继续写。

实施前重新 `git status`、阅读现有 server/store 最终字节，确认当前是否已有他人修复；本方案写作时这些文件有其他写者。只在明确归属后改动重叠处。

## 2. 客户端接入映射

| 当前位置/行为 | 新实现要求 |
|---|---|
| src/services/config.ts 中固定127.0.0.1:8787 | H5同域 `/api/v1`；App构建注入HTTPS域名。生产检测localhost拒绝打包 |
| src/store/index.ts 的reactive数组 | 页面只看本地repository的响应式投影；IndexedDB/SQLite是离线数据源，不能启动就用演示数组盖回 |
| nextId(prefix) | UUIDv7实体ID；operationId单独UUID；旧ID由迁移映射 |
| addOperation/addTree/addBlock/updateTree等同步写 | 改成await repository事务，完成本地落库后提示状态，网络同步后台执行 |
| renamePlot/renameBlock | scope replace + expectedVersion，不再上传整座果园 |
| removeTree/removeBlock | 按依赖约束拒绝或回收；不级联删历史账本 |
| scopeParent/recordsAt/operationsAt | 复用同一层级词表/祖先算法；查询明确exact/祖先/subtree并标继承 |
| ShotRecord/Scan/FruitScan | 适配ObservationData；原始结果与人工更正分开，不让疾病分类器伪造果实框 |
| capture临时图片路径 | 先转本地持久媒体→上传→ready后关联；无网也不丢临时照片 |
| 首页/天气/果实各自的天气值 | 一个weather repository快照，显示同一snapshotId/时间；不在页面写默认晴天 |
| OpSheet只填备注 | 根据02补日期、材料、数量单位；不把所有字段强制必填；单独“记支出” |
| v2-garden现有“保存” | POST /farms原子建园+默认片区，或scope replace修改，不能点击仅弹成功框 |
| v2-tree-create字段 | 只保留能持久化字段；种植年月保留精度，不把填入树龄硬当精确种植日 |
| v2-mine通知开关 | /me/settings版本写入+回读；只表示偏好，push未接时明示“推送尚不可用” |
| v2-news搜索/更多 | 接articles的q/kind/region分页；无内容有空态，无接口的入口关闭/说明，不假跳转 |

不得将page直接绑SDK到数据库；所有写操作经过repository/outbox。业务字段迁移后原类型/旧键整段移除并更新引用，不永久保留双类型兜底。

H5 Service Worker部署要考虑Vite/uni-app的hash路由：缓存不带hash的壳路径，导航离线回缓存壳；新旧资源清单原子更新，不能让老JS加载新数据库结构。IndexedDB schema升级用显式版本迁移，升级失败保留旧库和草稿，禁止清库解决；多tab升级要通知旧tab关闭连接。

## 3. 旧数据迁移（不能把演示当真账）

迁移输入只能是用户明确选中的旧farm.json/合法旧导出，或有来源证明的本地数据。DEMO_SEED、示例图、演示灌水天数、静态假订单/行情**不导入生产账号**。缺来源的样本进入“待确认清单”，不自动判为真实。

legacy importer步骤：

1. 保全原文件及SHA256，不修改原件；版本/形状不认识就报错，不加“尽量猜”分支。
2. 预检plot/blocks/trees/shots/scans/operations的引用完整性，给原始数量、可迁移数量、拒绝明细；任何漏记必须显式。
3. 持久化 legacySourceHash+oldType+oldId→newUUID 的映射；不能每次跑随机新ID造成重复导入。
4. Plot→farm/root scope；Block→block scope；Tree→tree scope；Operation.scope逐层映射。旧at毫秒按Asia/Shanghai拆真实日期/时间，保留原at作迁移证据。
5. Shot/Scan按真实任务能力转换；无法分辨示例/真实或旧结构冲突时进入待确认，不制造stage/disease。旧fruit `<shotId>:index` 转为该observation的fruit scope UUID，并映射果实级农事。
6. 明确核对后恢复到新farm，不覆盖生产原farm；idempotent importPlan保证同文件确认重跑不多建。
7. 验收逐类型数量、日期、金额（旧结构没有就null/无账目，不能补0）、媒体缺失和所有层级归属；留原文件只读副本及迁移报告。

首次登录生产账号无数据就展示空果园引导，绝不自动restoreDemoData。演示模式使用独立库/账号命名空间、持续明显标记，不能有按钮把演示静默同步到真实farm。

## 4. 照片流程与安全限制

流程：客户端持久化→create upload→直传staging私有对象→complete→worker检测/解码/去EXIF→ready→记录mediaIds。

- uploadUrl 10分钟有效，随机object key归属由服务端生成，不采用用户文件路径。签入所需Content-Type/checksum头；供应商无法约束上传大小时必须靠桶限额、HEAD与worker二次校验，不能只相信声明byteSize。
- complete仅标processing并幂等入队。worker读真实字节算SHA256，检查声明hash、魔数、8MiB、图像可解码、≤4000万像素、防解压炸弹；拒SVG/HTML/动画，多帧图片不默默截首帧。
- 纠正EXIF方向、去除所有EXIF/GPS后生成可展示图；输出统一静态WebP（quality92、最长边≤6000，保持比例）。Media ready时mime/byteSize/hash代表处理后文件；declared字段保留原上传校验依据，下载artifact使用处理后SHA256。不声称保存了原始无损文件。
- 原staging只用于处理，成功后24小时内清理；失败对象24小时清理，上传未完成2小时清理。未被业务引用的ready媒体7天清理。删除/关联/GC同farm锁下核对引用，避免“刚绑定就被清理”。
- 客户端媒体待处理不阻塞文字农事本机保存。用mutation附图失败时保持待关联状态，不能丢图并显示完全同步。
- 私有桶跨账号测试包含猜mediaId、替换farmId、拿别人jobId。URL发放再次认证，不在业务行保存公开URL。
- 同照片用于台账不等于允许训练。v1训练回流端点不存在，不设置默认true。

导出、备份和系统恢复需要区分：台账JSON含媒体manifest，不自动打包全部照片；服务器媒体备份负责照片字节。还原到新farm时先复制/核验对象，缺失则生成明确missingMedia报告，不能建立指向别人farm的媒体引用。

## 5. 识别结果归档，不升级成云端诊断

端侧输出经schema校验后归档，模型id/version来自经过发布的模型清单，不让用户任意指定“官方审定”。manual_stage不需要media，可只有人工期别；device_model必须有ready media，不接受只上传一份无图“模型结论”。

严格跨字段矩阵：

| task/status | 必须满足 |
|---|---|
| manual_stage/accepted | source=manual；stage非空；confidence/modelId/modelVersion/diseaseClass/reason全null；items=[] |
| phenology_detection/accepted | source=device_model；modelId/version非空；items至少1，index从1连续且ID唯一；items.stage仅实际物候模型支持类别；diseaseClass=null；汇总stage按多数，打平null；confidence为items confidence平均；defects=null |
| disease_classification/accepted | source=device_model；modelId/version非空；diseaseClass非空；confidence满足该发布模型阈值；stage=null；items=[]；不能给假全图果 |
| 模型任务/abstained | source=device_model；reason非空；stage/diseaseClass=null；items=[]；confidence可为null或真实数值；保存拒答记录 |

上述accepted模型任务reason必须null。capturedAt允许历史但不超过serverTime+5分钟；超过拒收保留草稿。模型权重、量化与阈值的事实只来自现有 models.ts/迁移后的共享词表，不能从旧技术文档猜。阈值未验证的来源说明继续保留。

观察删除时，若派生fruit scope已有农事/任务等引用，拒绝HAS_DEPENDENTS；否则同事务墓碑化所有派生fruit。恢复时同事务恢复派生scope并重新验证父级。软删不物理抹去原结果。人工更正用新observation+supersedesObservationId，不更新原模型输出；最新有效观察排除被活跃更正引用的旧项，但历史列表可追溯全部。删除更正后旧结果重新成为有效候选，UI明确日期，不叫当前。

## 6. 天气：同位置、同快照、同单位

WeatherProvider接口只做已验证一家供应商；现有Open-Meteo adapter可复用映射逻辑，但生产商业使用授权/可用区域由负责人确认，不能默认免费接口可商用。密钥只在服务端。

坐标优先使用请求block已填坐标，否则果园root坐标，响应warnings说明继承；两者都无→unavailable/missing_coordinates/snapshot=null，不回xx默认坐标。缓存key使用同坐标系的两位小数位置；TTL30分钟。

上游超时3秒、最多一次请求；无有效缓存就unavailable/provider_error；存在≤6小时旧缓存可stale返回并明确时间，超过6小时不再作为天气快照使用。上游失败不缓存一小时空值；负缓存最多60秒。并发相同key单飞防刷。

fresh必须reason=null且snapshot非空；stale必须snapshot非空且provider_error；unavailable必须snapshot=null。current.tempC不混成daily.maxC；逐小时RFC3339带时区，daily日期Asia/Shanghai；单位只用C/kmh/mm/%。缺字段保留null，并给warnings，不把缺雨量变0。未来48小时点不足/任一点雨量未知时，任何“48h不会下雨”结论都必须未知。

首页、详情、单果共享同weather snapshot，UI显示“更新时间/来源/旧缓存”。本版只提供气象事实和现有可解释规则，不用LLM拍脑袋推荐用药天气。

## 7. 知识库、资料与不做的东西

- `/kb`保留现有payload base64 + sig，Ed25519签原始字节；客户端先验签再看单调版本；无crypto/验签失败拒收，继续已验证包。修正发更高版本，不原地替换签名版本。
- 用药正文/剂量分离、审定/来源校验复用现有advice与build-kb守门。后台发布CLI必须先lint再签名，不能给“AI生成”的内容自动标expert-approved。
- 资料articles仅发布有来源、日期、内容使用权的正文；v1段落纯文本，不允许HTML/未经解析的Markdown上屏。政策validUntil=null表示有效期未知，不推断仍可申请；公开展示来源链接、地区与日期。
- 未有真实内容源时列表为空并说明，不回内置样例假装在线。价格、聊天、支付、自动成熟预测、云端识别、多人协作、训练回流、短信提醒/系统推送均不在v1实现范围；capabilities对应unavailable。
- notificationsEnabled持久化的是偏好，不是系统通知授权/推送接通。v1任务在应用内展示，不能宣传离线定时推送已完成。

## 8. 迁移切换与文档同步

旧 `/v1/weather,/v1/kb,/v1/farm` 到新 `/api/v1/*` 是明确契约升级；更新客户端一次切换，移除旧响应工厂/字段，旧实现不留运行时fallback。切换前维护窗口备份、迁移预检与版本告知；带旧未同步outbox的客户端先完成导出/对账，不能强刷导致丢数据。

实现后运行原typecheck、build:h5、现有tests与分层/路由守门，新代码新进程验证。新增docs入口索引、正式ADR台账按本方案决策登记；若工程有文档生成/同步脚本需按实际脚本跑并核产物，没有脚本则注明“未发现”，不编一个已完成同步结果。
