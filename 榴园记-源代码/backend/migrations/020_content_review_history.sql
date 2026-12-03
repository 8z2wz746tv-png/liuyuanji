-- 020：让「审定记录」成为历史事实（修作废已审定内容必 500）
--
-- ⚠️ **实测 bug**：作废一条**已审定**的建议，接口 500。日志里是
--    `violates check constraint "content_items_review_ck"`。
--
--    根因是 019 的两条约束写成了「跟着**当前状态**走」：
--      review_ck : (status = 'expert_approved') = (review 非空)
--      dosage_ck : dosage 为空 OR status = 'expert_approved'
--    于是 `status` 一改成 `deprecated`，**保留下来的审定人和剂量立刻变成违规**。
--    也就是说：**越是认真审过的内容，越作废不了** —— 而它恰恰是最该能作废的那种。
--
--    浏览器点一遍才发现（后端那批用例里的作废用例作废的是一条草稿，草稿没有审定记录，
--    所以一直没露出来）。单测绿 != 界面绿。
--
-- ⚠️ 改法是**把判据从"当前状态"换成"有没有审定记录"**：
--    · `expert_approved` ⇒ 必须有审定人和审定时间（这条是硬的，不能松）
--    · 有剂量 ⇒ 必须有审定记录（"没出处的剂量不能给"）
--    · 反过来不要求：作废之后审定记录**留着** —— 出事要能追到人，
--      把签字抹掉等于把这条最要紧的规矩省了
--
-- ⚠️ 用 `<=`（Postgres 的布尔是全序：false < true）而不是 `=`：
--    要表达的是"前者成立则后者必须成立"，不是"两者同真同假"。

ALTER TABLE content_items DROP CONSTRAINT content_items_review_ck;
ALTER TABLE content_items ADD CONSTRAINT content_items_review_ck CHECK (
  (status = 'expert_approved') <= (review IS NOT NULL AND reviewed_at IS NOT NULL)
);

ALTER TABLE content_items DROP CONSTRAINT content_items_dosage_ck;
ALTER TABLE content_items ADD CONSTRAINT content_items_dosage_ck CHECK (
  dosage IS NULL OR review IS NOT NULL
);
