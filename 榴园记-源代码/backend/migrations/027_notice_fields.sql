-- 027：政策 / 资讯要用的字段
--
-- ⚠️ 背景：`content_items` 从 019 起就支持 `kind = 'policy' | 'article'`，
--    但**只有农事建议那条路走过**（界面、发布都只做 advice）。而 App 里
--    「农事资讯」4 篇和「地方政策」3 条现在是**写在代码里的示例数据**
--    （`src/domain/news.ts` 的 ARTICLES、`v2-home` 的 POLICIES），页面上只能标"示例"。
--    要换成真数据，先得让这类内容**存得下**。
--
-- ⚠️ 只补三个字段，**不新建表**：三种内容共用一张表是 019 就定下的
--    （守门/流程/发布是同一套）。分表的话发布逻辑要写三遍。
--
-- ⚠️ **正文不拆成段落数组**：`body` 仍然是 TEXT，段落用空行分隔，
--    发布时切。存数组只能上 JSONB 或 TEXT[]，而"按段落查"根本不是需求 ——
--    多一个字段就多一处要同步的地方。

ALTER TABLE content_items ADD COLUMN summary TEXT;
-- 列表/轮播上的标签：种植技巧 / 政策解读 / 市场动态……
ALTER TABLE content_items ADD COLUMN tag TEXT;
-- 文件日期 / 发布日。⚠️ 跟 `source_date` 不是一回事：
--    source_date 是"这份资料什么时候出的"，published_on 是"这条通知什么时候发的"
ALTER TABLE content_items ADD COLUMN published_on DATE;

-- 政策/资讯必须有摘要和日期；建议不需要（它们是"一句话讲清"，另有一套必填字段）
ALTER TABLE content_items ADD CONSTRAINT content_items_notice_required_ck CHECK (
  (kind = 'advice') OR (summary IS NOT NULL AND summary <> '' AND published_on IS NOT NULL)
);

-- 摘要不能是纯空串（同 content_items_source_ck 的口径：空串不算"有"）
ALTER TABLE content_items ADD CONSTRAINT content_items_summary_ck CHECK (
  summary IS NULL OR summary <> ''
);
