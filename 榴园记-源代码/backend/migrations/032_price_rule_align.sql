-- 行情价格的正则与 `@shiliu/contracts` 的 `MONEY_RE` 对齐。
--
-- ⚠️ 028 里 CHECK 写的是 `^(0|[1-9][0-9]{0,5})\.[0-9]{2}$`（整数位 0–5），
--    而 contracts 的 `MONEY_RE` 是 0–8 位、且 `isValidMoney` **拒绝 0.00**。
--    两处各自成立，但同一件事写了两份规则 —— 迟早漂。
--    这里把库里的规则改成同一份口径（并补上"不许 0.00"）。
--
-- ⚠️ 价格是"元/公斤"，实际值不会超过 6 位整数；放宽到 8 位只是为了让两边一致，
--    真正拦住垃圾输入的是路由层的 `minLength/maxLength` 与界面。
ALTER TABLE market_prices DROP CONSTRAINT market_prices_price_ck;
ALTER TABLE market_prices
  ADD CONSTRAINT market_prices_price_ck
  CHECK (price ~ '^(?:0|[1-9]\d{0,8})\.\d{2}$' AND price <> '0.00');
