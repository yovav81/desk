-- Rollback for 012. The list users' watchlist rows are NOT removed here — delete
-- them deliberately if wanted: they are what keeps the collectors gathering.
-- watchlist_backup is kept on purpose (it may be the only copy of a list).
drop policy if exists "admin read" on public.list_members;
drop table if exists public.list_members;
notify pgrst, 'reload schema';
