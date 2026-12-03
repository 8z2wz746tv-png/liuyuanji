# 规格交付校验记录

日期：2026-10-14。校验对象：本目录设计文件，**不是运行中的后端**。

## 本次实际通过

- Redocly CLI 2.8.0、minimal规则：`Your API description is valid`，0错误、2警告。
- 两条警告均为 `no-unused-components`：SnapshotFile、BackupFile通过异步任务的私有文件下载，不直接作为HTTP JSON响应，因此不在响应引用图里；它们是故意保留的文件格式Schema，不是漏接接口。
- Ajv 2020-12编译全部78个Schema；开启日期/时间/UUID格式验证。
- 25个正反样例断言通过，包括正常农事、创建/修改/删除的版本约束、错误实体分支、未知字段、非法日期、金额格式/零值、批量上限、任务只读完成时间、汇总超过单笔上限。
- 全部本地Markdown链接、OpenAPI引用、路径参数、operationId唯一性检查通过。
- 验收表AC01—AC52共52条、编号唯一；这是“定义完成”，不是执行通过。

静态检验曾发现响应组件与Schema混淆，已修正并重新运行真实OpenAPI校验；没有通过ignore配置隐藏结构错误。

## 复跑

依赖没有安装到业务package.json。校验工具缓存在项目的 `output/backend-spec-validation/npm-cache/`，不是业务后端依赖。

```bash
npm --cache ./output/backend-spec-validation/npm-cache exec --yes --package=@redocly/cli@2.8.0 -- redocly lint docs/backend-v1/openapi.json --extends=minimal --format=summary
```

运行Schema样例/链接校验：

```bash
node docs/backend-v1/validate-spec.mjs /Users/husky/项目/uniapp/output/backend-spec-validation/npm-cache/_npx/9e0110c27c07f30d/node_modules
```

第二条参数是含ajv与ajv-formats的node_modules绝对目录，缓存变化时按实际目录替换；校验脚本缺参会明确报错，不在后台偷偷安装依赖。以上命令仅用于本规格；实施后将同等检查迁到后端CI并使用锁定的开发依赖。

## 未执行，不能宣称通过

没有实现新的Fastify服务、迁移数据库或改造客户端；没有运行52项业务验收、性能负载、真实短信/对象存储、真机离线与灾备恢复。没有估算开发工期、采购资源或做生产部署。

本目录是可执行实现的基线，不保证其他AI无需判断、无需外部账号即可上线。文档已把需要人提供的凭证、人工确认和未实现范围单列。
