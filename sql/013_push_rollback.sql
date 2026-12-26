-- Rollback for 013. Dropping push_config discards the VAPID keys: every device
-- must subscribe again after a re-apply.
drop table if exists public.push_subscriptions;
drop table if exists public.push_state;
drop table if exists public.push_config;
notify pgrst, 'reload schema';
