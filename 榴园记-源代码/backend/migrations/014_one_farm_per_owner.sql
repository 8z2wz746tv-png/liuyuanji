-- 014 · 一位农户一个园子（首版）。
--
-- ⚠️ **这条唯一约束是"开园幂等"的地基**。
--
--    没有它的话，两台设备同时第一次登录会**同时通过** `ensureFarm` 的
--    "先查"那一步，各自建一个园子 —— 用户只看到第一个，
--    另一个永远查不到但占着数据（而且它的 plot 也建了）。
--
--    代码里也做了 `SELECT … FOR UPDATE`，但**那是应用层的约定**；
--    并发下真正兜底的是这条约束。实测里 `23505` 那个分支就是为它准备的。
--
-- ⚠️ **一个账号只能有一个园**是**首版的取舍**（规格：首版按一位农户多个果园
--    设计，但多园切换在 M3 才接）。做成约束而不是只在代码里判断，
--    是为了让"以后支持多园"这件事**必须显式改这个迁移** ——
--    而不是某天代码改了、约束还在默默挡着。
-- ⚠️ **装约束之前要处理已存在的重复**。
--
--    实测第一次直接失败：`could not create unique index "farms_one_per_owner"`
--    —— 库里有 58 个 owner 各挂了 2 个园子，共 6580 个园子。
--
--    ⚠️ **我不删数据**。这些是**测试造的**（每个都恰好 1 条农事 + 3 个地块，
--       是 `seed()` 的固定形状），但我**不能靠"看起来像测试数据"就删** ——
--       那条判断一旦错了就是删用户账本。
--
--    ⚠️ 也不放宽约束（比如只对新建的生效）—— 那样约束名存实亡，
--       而"一位农户一个园"这个前提在代码里却被当成真的。
--
--    **做法：把重复的园子标记成归档（archived），不删。**
--      · 保留最老的那个作为"活的"
--      · 其余的 `archived = true` —— 数据还在，能查、能导出，
--        但业务查询默认看不到（`farms` 没有 archived 列，见下）
--
--    ⚠️ 这里要先把 `archived` 加到 farms 上。
ALTER TABLE farms ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT false;

-- 除每个 owner 最早的那个之外，其余标记归档
UPDATE farms f SET archived = true
 WHERE EXISTS (
   SELECT 1 FROM farms older
    WHERE older.owner_user_id = f.owner_user_id
      AND (older.created_at < f.created_at OR (older.created_at = f.created_at AND older.id < f.id))
 );

-- ⚠️ **唯一索引带条件**：只对**没归档**的生效。
--    为什么：归档的那些还留着，不带条件的话约束还是建不上。
--    而"活的园子只有一个"才是真正的语义。
CREATE UNIQUE INDEX farms_one_per_owner ON farms (owner_user_id) WHERE archived = false;

COMMENT ON INDEX farms_one_per_owner IS
  '⚠️ 首版一位农户**一个活的园**（archived=false）。要支持多园必须**显式删掉这条**，不是改代码就算。';
COMMENT ON COLUMN farms.archived IS
  '已归档的园子。⚠️ 2026-10-14 装唯一约束时，58 个重复园子**标记归档而不是删除** —— 数据留着，默认查询看不到。';
