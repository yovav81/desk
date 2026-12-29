-- 015: indexes for the dashboard feed (2026-12-29).
--
-- The feed died in production with "canceling statement due to statement
-- timeout". MEASURED with desk/feed_probe.py: every one of its queries was a
-- full table scan plus a sort. Nothing matched their filter (sec_id / category)
-- and the three date indexes that exist are ASC NULLS LAST, which cannot serve
-- ORDER BY <date> DESC NULLS LAST. With emails at 93k rows one scan took
-- 1.5-5 s, the dashboard sends 14 at once, and the API role is cut at 8 s.
--
-- Each index leads with the column the query filters on and carries the date
-- in the order the query asks for, so a scope reads only its own rows:
--   sec_id scopes (own watchlist, baskets, each list)  -> (sec_id, date)
--   macro news   (category = 'macro')                  -> (category, date)
--   macro emails (sec_id is null and not single-stock) -> its own partial
--                  index. `sec_id IS NULL` does not make the leading column of
--                  (sec_id, date) a constant for the planner, so that index
--                  answers it only with a sort over every unattributed mail.
--
-- Plain CREATE INDEX (not CONCURRENTLY: desk/migrate.py runs a file as one
-- transaction). It blocks writes to a table while its index builds, which is
-- seconds at this size; collectors simply wait.
-- Idempotent. Rollback: 015_feed_indexes_rollback.sql.

create index if not exists ix_news_sec_date on public.news (sec_id, published_at desc nulls last);
create index if not exists ix_news_category_date on public.news (category, published_at desc nulls last);
create index if not exists ix_emails_sec_date on public.emails (sec_id, received_at desc nulls last);
create index if not exists ix_emails_macro on public.emails (is_single_stock, received_at desc nulls last) where sec_id is null;
create index if not exists ix_filings_sec_date on public.filings (sec_id, published_at desc nulls last);

analyze public.news;
analyze public.emails;
analyze public.filings;
