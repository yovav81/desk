-- ===========================================================================
-- DESK / GOLD — 014 (Phase 29b): the push sender titles each notification with
-- the company name, so it reads `securities`. The service role normally has
-- this already; stated here so the sender never depends on a default.
-- Applied by `python -m desk.migrate` (migrate.yml). Idempotent. No rollback
-- needed (revoking would only make notifications fall back to the list name).
-- ===========================================================================
grant select on public.securities to service_role;

notify pgrst, 'reload schema';
