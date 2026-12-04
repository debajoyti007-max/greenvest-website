-- 2026-12-01: Fix remaining Supabase Database Linter WARN items
-- 1) Lock search_path on fn_rymon_prune_hwid_log(jsonb, bigint) (0011_function_search_path_mutable)
-- 2) Remove duplicate created_at index on rymon_activities (0009_duplicate_index)

ALTER FUNCTION public.fn_rymon_prune_hwid_log(jsonb, bigint)
  SET search_path = public;

DROP INDEX IF EXISTS public.idx_rymon_activities_created;
