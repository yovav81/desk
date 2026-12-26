-- ===========================================================================
-- DESK / GOLD — 012 (Phase 29): system lists (EQ / CORP).
-- Applied by `python -m desk.migrate` (migrate.yml) or pasted into the SQL
-- editor. Idempotent — safe to re-run. Rollback: 012_list_members_rollback.sql
-- ===========================================================================

-- Who is on each list, and whether the daily sync could place them. Written
-- only by desk.collect_lists (table owner). The dashboard reads it to build the
-- EQ / CORP news tabs; META reads it to flag a company that was not placed.
create table if not exists public.list_members (
  list_key    varchar(16)  not null,
  source_key  varchar(64)  not null,
  sec_id      varchar(32)  references public.securities(sec_id),
  status      varchar(16)  not null,
  detail      varchar(255),
  checked_at  timestamptz  not null default now(),
  primary key (list_key, source_key)
);

-- RLS is the boundary. A non-admin gets an EMPTY result (not an error), so the
-- tabs simply never appear for them. The check reads the caller's OWN profiles
-- row (own-row select is allowed by sql/005), so it needs no function grant.
alter table public.list_members enable row level security;
drop policy if exists "admin read" on public.list_members;
create policy "admin read" on public.list_members
  for select to authenticated
  using (exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_admin));

revoke all on public.list_members from anon, authenticated;
grant select on public.list_members to authenticated;
grant all on public.list_members to service_role;

-- A copy of a personal watchlist taken right before the sync REPLACES it with
-- the lists (desk.collect_lists --replace-owner). Private: RLS on, no policy,
-- no grants — reachable only by the table owner. Restore = insert back from it.
create table if not exists public.watchlist_backup (
  backed_up_at  timestamptz  not null default now(),
  user_id       integer      not null,
  sec_id        varchar(32)  not null,
  added_at      timestamptz,
  position      integer
);
alter table public.watchlist_backup enable row level security;
revoke all on public.watchlist_backup from anon, authenticated;

notify pgrst, 'reload schema';
