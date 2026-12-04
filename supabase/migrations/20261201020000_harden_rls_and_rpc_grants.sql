-- ==============================================================================
-- RLS PERFORMANCE & PRIVILEGE HARDENING MIGRATION
-- Target Project: zvjqpigduyvczidzafus
-- Objectives:
--   1. Fix all 18 auth_rls_initplan warnings by ensuring auth.uid() and
--      current_setting(...) are evaluated as scalar InitPlan subqueries:
--      ((SELECT auth.uid())::text) and ((SELECT current_setting(...))::json).
--   2. Consolidate shadowed SELECT policies on public.profiles to eliminate
--      multiple_permissive_policies without altering effective visibility.
--   3. Revoke anon/authenticated EXECUTE from gateway-only rpc_rymon_check_status
--      (requires edge gateway secret validation), trigger functions, and
--      unauthenticated maintenance/promo helpers.
-- ==============================================================================

BEGIN;

-- 1. public.addresses (4 auth_rls_initplan fixes)
DROP POLICY IF EXISTS "addresses_select_own" ON public.addresses;
CREATE POLICY "addresses_select_own" ON public.addresses
FOR SELECT TO authenticated
USING (user_id = ((SELECT auth.uid())::text));

DROP POLICY IF EXISTS "addresses_insert_own" ON public.addresses;
CREATE POLICY "addresses_insert_own" ON public.addresses
FOR INSERT TO authenticated
WITH CHECK (user_id = ((SELECT auth.uid())::text));

DROP POLICY IF EXISTS "addresses_update_own" ON public.addresses;
CREATE POLICY "addresses_update_own" ON public.addresses
FOR UPDATE TO authenticated
USING (user_id = ((SELECT auth.uid())::text))
WITH CHECK (user_id = ((SELECT auth.uid())::text));

DROP POLICY IF EXISTS "addresses_delete_own" ON public.addresses;
CREATE POLICY "addresses_delete_own" ON public.addresses
FOR DELETE TO authenticated
USING (user_id = ((SELECT auth.uid())::text));

-- 2. public.daily_reports (3 auth_rls_initplan fixes)
DROP POLICY IF EXISTS "daily_reports_select_staff" ON public.daily_reports;
CREATE POLICY "daily_reports_select_staff" ON public.daily_reports
FOR SELECT TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = ANY (ARRAY['admin'::text, 'seller'::text])
    )
);

DROP POLICY IF EXISTS "daily_reports_insert_admin" ON public.daily_reports;
CREATE POLICY "daily_reports_insert_admin" ON public.daily_reports
FOR INSERT TO authenticated
WITH CHECK (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = 'admin'::text
    )
);

DROP POLICY IF EXISTS "daily_reports_update_admin" ON public.daily_reports;
CREATE POLICY "daily_reports_update_admin" ON public.daily_reports
FOR UPDATE TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = 'admin'::text
    )
)
WITH CHECK (true);

-- 3. public.notifications (2 auth_rls_initplan fixes)
DROP POLICY IF EXISTS "notifications_insert_staff" ON public.notifications;
CREATE POLICY "notifications_insert_staff" ON public.notifications
FOR INSERT TO authenticated
WITH CHECK (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = ANY (ARRAY['admin'::text, 'seller'::text])
    )
);

DROP POLICY IF EXISTS "notifications_select_public" ON public.notifications;
CREATE POLICY "notifications_select_public" ON public.notifications
FOR SELECT TO anon, authenticated
USING (
    (user_id IS NULL)
    OR (user_id = 'all'::text)
    OR (
        user_id = COALESCE(
            (((SELECT current_setting('request.jwt.claims'::text, true))::json) ->> 'phone'::text),
            ''::text
        )
    )
);

-- 4. public.order_items (1 auth_rls_initplan fix)
DROP POLICY IF EXISTS "order_items_delete_authenticated" ON public.order_items;
CREATE POLICY "order_items_delete_authenticated" ON public.order_items
FOR DELETE TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = ANY (ARRAY['admin'::text, 'seller'::text])
    )
);

-- 5. public.orders (3 auth_rls_initplan fixes)
DROP POLICY IF EXISTS "orders_select_own_or_staff" ON public.orders;
CREATE POLICY "orders_select_own_or_staff" ON public.orders
FOR SELECT TO authenticated
USING (
    (user_id = ((SELECT auth.uid())::text))
    OR (phone = (((SELECT current_setting('request.jwt.claims'::text, true))::json) ->> 'phone'::text))
    OR (
        EXISTS (
            SELECT 1
            FROM public.profiles
            WHERE profiles.id = ((SELECT auth.uid())::text)
              AND profiles.role = ANY (ARRAY['admin'::text, 'seller'::text, 'rider'::text])
        )
    )
);

DROP POLICY IF EXISTS "orders_update_staff_only" ON public.orders;
CREATE POLICY "orders_update_staff_only" ON public.orders
FOR UPDATE TO authenticated
USING (
    (
        EXISTS (
            SELECT 1
            FROM public.profiles
            WHERE profiles.id = ((SELECT auth.uid())::text)
              AND profiles.role = ANY (ARRAY['admin'::text, 'seller'::text, 'rider'::text])
        )
    )
    OR (user_id = ((SELECT auth.uid())::text))
)
WITH CHECK (true);

DROP POLICY IF EXISTS "orders_delete_admin_only" ON public.orders;
CREATE POLICY "orders_delete_admin_only" ON public.orders
FOR DELETE TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = 'admin'::text
    )
);

-- 6. public.products (3 auth_rls_initplan fixes)
DROP POLICY IF EXISTS "products_insert_staff" ON public.products;
CREATE POLICY "products_insert_staff" ON public.products
FOR INSERT TO authenticated
WITH CHECK (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = ANY (ARRAY['admin'::text, 'seller'::text])
    )
);

DROP POLICY IF EXISTS "products_update_staff" ON public.products;
CREATE POLICY "products_update_staff" ON public.products
FOR UPDATE TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = ANY (ARRAY['admin'::text, 'seller'::text])
    )
)
WITH CHECK (true);

DROP POLICY IF EXISTS "products_delete_admin" ON public.products;
CREATE POLICY "products_delete_admin" ON public.products
FOR DELETE TO authenticated
USING (
    EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE profiles.id = ((SELECT auth.uid())::text)
          AND profiles.role = 'admin'::text
    )
);

-- 7. public.profiles (1 auth_rls_initplan fix + remove shadowed SELECT policies)
-- profiles_select_public (anon, authenticated -> USING (true)) already covers all SELECTs.
DROP POLICY IF EXISTS "profiles_read_own_authenticated" ON public.profiles;
DROP POLICY IF EXISTS "profiles_read_staff" ON public.profiles;

DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
CREATE POLICY "profiles_update_own" ON public.profiles
FOR UPDATE TO authenticated
USING (id = ((SELECT auth.uid())::text))
WITH CHECK (id = ((SELECT auth.uid())::text));

-- 8. Privilege Hardening for Gateway-Only, Trigger, & Maintenance SECURITY DEFINER Functions
-- rpc_rymon_check_status lacks p_secret and must only be invoked via Cloudflare Edge Gateway (service_role).
REVOKE ALL ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT) TO service_role;

-- Trigger functions never require direct anon/authenticated EXECUTE privileges.
REVOKE ALL ON FUNCTION public.trg_auto_hash_pin() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trg_auto_hash_pin() TO service_role;

REVOKE ALL ON FUNCTION public.prevent_profile_insert_escalation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prevent_profile_insert_escalation() TO service_role;

-- Internal/unauthenticated mutators should be restricted to service_role.
REVOKE ALL ON FUNCTION public.add_tfg_promo_coupons() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_tfg_promo_coupons() TO service_role;

REVOKE ALL ON FUNCTION public.admin_cleanup_non_owner_profiles() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_cleanup_non_owner_profiles() TO service_role;

REVOKE ALL ON FUNCTION public.purge_stale_ephemeral_data(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_stale_ephemeral_data(INT) TO service_role;

COMMIT;
