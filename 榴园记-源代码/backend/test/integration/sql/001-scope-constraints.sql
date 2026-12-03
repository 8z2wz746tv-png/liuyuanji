--@case setup
-- 001 迁移的约束验证。**每条都期望被拒**（除了标"应通过"的）。
-- 跑法见 test/integration/db-constraints.test.ts。
-- ⚠️ 这不是"文档说它有约束"——是**实际插进去看数据库拒不拒**。

BEGIN;

INSERT INTO users (id, phone_ciphertext, phone_hmac, terms_version, privacy_version, consented_at)
  VALUES ('00000000-0000-7000-8000-0000000000f1', 'enc', '\xf1'::bytea, 'v1', 'v1', now());
INSERT INTO farms (id, owner_user_id, sync_epoch)
  VALUES ('11111111-1111-7111-8111-1111111111f1', '00000000-0000-7000-8000-0000000000f1', gen_random_uuid());
INSERT INTO scopes (id, farm_id, kind, label)
  VALUES ('11111111-1111-7111-8111-1111111111f1', '11111111-1111-7111-8111-1111111111f1', 'plot', '约束测试园');

--@case ① 只有 lat 没有 lon
SAVEPOINT s1;
INSERT INTO scopes (id, farm_id, kind, label, lat)
  VALUES (gen_random_uuid(), '11111111-1111-7111-8111-1111111111f1', 'plot', 'x', 34.37);
ROLLBACK TO s1;

--@case ② month 精度但不是当月 1 日
SAVEPOINT s2;
INSERT INTO scopes (id, farm_id, kind, parent_id, label, planted_on, planting_precision)
  VALUES (gen_random_uuid(), '11111111-1111-7111-8111-1111111111f1', 'block',
          '11111111-1111-7111-8111-1111111111f1', 'b', '2020-03-15', 'month');
ROLLBACK TO s2;

--@case ③ fruit 缺 observation_id
SAVEPOINT s3;
INSERT INTO scopes (id, farm_id, kind, parent_id, label)
  VALUES (gen_random_uuid(), '11111111-1111-7111-8111-1111111111f1', 'fruit',
          '11111111-1111-7111-8111-1111111111f1', '第 1 个');
ROLLBACK TO s3;

--@case ④ plot 设 archived
SAVEPOINT s4;
INSERT INTO scopes (id, farm_id, kind, label, archived)
  VALUES (gen_random_uuid(), '11111111-1111-7111-8111-1111111111f1', 'plot', 'p2', true);
ROLLBACK TO s4;

--@case ⑤ 合法的 block（**应通过**）
INSERT INTO scopes (id, farm_id, kind, parent_id, label, area_mu)
  VALUES ('22222222-2222-7222-8222-2222222222f1', '11111111-1111-7111-8111-1111111111f1', 'block',
          '11111111-1111-7111-8111-1111111111f1', '东片区', 12.500);

--@case ⑥ 同 block 内 tree 重名
-- ⚠️ 自己建 block，不依赖上一个 case —— 每个 case 独立回滚，依赖会断
INSERT INTO scopes (id, farm_id, kind, parent_id, label)
  VALUES ('55555555-5555-7555-8555-5555555555f1', '11111111-1111-7111-8111-1111111111f1', 'block',
          '11111111-1111-7111-8111-1111111111f1', '重名测试片区');
INSERT INTO scopes (id, farm_id, kind, parent_id, label)
  VALUES ('33333333-3333-7333-8333-3333333333f1', '11111111-1111-7111-8111-1111111111f1', 'tree',
          '55555555-5555-7555-8555-5555555555f1', '第 01 株');
INSERT INTO scopes (id, farm_id, kind, parent_id, label)
  VALUES (gen_random_uuid(), '11111111-1111-7111-8111-1111111111f1', 'tree',
          '55555555-5555-7555-8555-5555555555f1', '第 01 株');

--@case ⑦ 每 farm 第二个活 root plot
SAVEPOINT s7;
INSERT INTO scopes (id, farm_id, kind, label)
  VALUES (gen_random_uuid(), '11111111-1111-7111-8111-1111111111f1', 'plot', '第二个根');
ROLLBACK TO s7;

--@case ⑧ 跨 farm 的 parent
SAVEPOINT s8;
INSERT INTO users (id, phone_ciphertext, phone_hmac, terms_version, privacy_version, consented_at)
  VALUES ('00000000-0000-7000-8000-0000000000f2', 'enc2', '\xf2'::bytea, 'v1','v1', now());
INSERT INTO farms (id, owner_user_id, sync_epoch)
  VALUES ('44444444-4444-7444-8444-4444444444f1', '00000000-0000-7000-8000-0000000000f2', gen_random_uuid());
INSERT INTO scopes (id, farm_id, kind, parent_id, label)
  VALUES (gen_random_uuid(), '44444444-4444-7444-8444-4444444444f1', 'block',
          '11111111-1111-7111-8111-1111111111f1', '跨园父级');
ROLLBACK TO s8;

--@case ⑨ version = 0
SAVEPOINT s9;
INSERT INTO scopes (id, farm_id, kind, parent_id, label, version)
  VALUES (gen_random_uuid(), '11111111-1111-7111-8111-1111111111f1', 'block',
          '11111111-1111-7111-8111-1111111111f1', 'v0', 0);
ROLLBACK TO s9;

ROLLBACK;
