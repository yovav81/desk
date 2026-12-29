-- Rollback of 015: drops the five feed indexes. The feed goes back to full
-- table scans (and to timing out) — only for undoing a bad build.
drop index if exists public.ix_news_sec_date;
drop index if exists public.ix_news_category_date;
drop index if exists public.ix_emails_sec_date;
drop index if exists public.ix_emails_macro;
drop index if exists public.ix_filings_sec_date;
