-- ============================================================================
-- Migration: Fix Remaining Audit Findings (Locks, Caps, Ban-Pause & Purge Guards)
-- Date: 2026-12-03
-- ============================================================================
-- Addresses remaining CodeRabbit & security audit findings:
--   1. Shared fn_rymon_plan_interval helper (used consistently by extend + verify RPCs)
--   2. Revalidate fn_rymon_resolve_session + actor status AFTER acquiring FOR UPDATE locks
--      and enforce 365-day cumulative cap on WAITING (expires_at IS NULL) keys before billing
--   3. Preserve status='PAUSED' cleanly through rpc_rymon_ban_unban even when is_paused=false
--   4. Whitelist filter types in rpc_rymon_bulk_delete_keys and restrict 'all' key purges
--      strictly to Root Owner ('debajoyti' / role='owner') in both delete RPCs
--   5. Re-lock and revalidate legacy rymon_streamer_controls rows AFTER inserting/locking
--      rymon_licenses during v_needs_repair (preventing lock inversion and stale repairs)
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_rymon_plan_interval(p_plan_duration TEXT)
RETURNS INTERVAL
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $function$
DECLARE
    v_plan  TEXT := COALESCE(NULLIF(TRIM(p_plan_duration), ''), '1 Day');
    v_units INT  := 1;
BEGIN
    IF v_plan ILIKE '%hour%' THEN
        v_units := COALESCE(NULLIF(SUBSTRING(v_plan FROM '([0-9]+)'), '')::INT, 2);
        RETURN (GREATEST(1, v_units) || ' hours')::INTERVAL;
    ELSIF v_plan ILIKE '%month%' THEN
        v_units := COALESCE(NULLIF(SUBSTRING(v_plan FROM '([0-9]+)'), '')::INT, 1);
        RETURN (GREATEST(1, v_units) * 30 || ' days')::INTERVAL;
    ELSIF v_plan ILIKE '%year%' THEN
        v_units := COALESCE(NULLIF(SUBSTRING(v_plan FROM '([0-9]+)'), '')::INT, 1);
        RETURN (GREATEST(1, v_units) * 365 || ' days')::INTERVAL;
    ELSE
        v_units := COALESCE(NULLIF(SUBSTRING(v_plan FROM '([0-9]+)'), '')::INT, 1);
        RETURN (GREATEST(1, v_units) || ' days')::INTERVAL;
    END IF;
END;
$function$;

-- 1. Single Key Extend: post-lock session/status check + 365-day WAITING & active cap
CREATE OR REPLACE FUNCTION public.rpc_rymon_extend_key(
    p_license_key    TEXT,
    p_days           INT  DEFAULT 1,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor        public.rymon_accounts%ROWTYPE;
    v_lic          public.rymon_licenses%ROWTYPE;
    v_clean_key    TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_now          TIMESTAMPTZ;
    v_new_exp      TIMESTAMPTZ;
    v_base_exp     TIMESTAMPTZ;
    v_frozen_rem   INTERVAL;
    v_cost         NUMERIC := 0;
    v_devices      INT := 1;
    v_unit_cost    NUMERIC := 0;
    v_is_owner     BOOLEAN := FALSE;
    v_days         INT := GREATEST(1, LEAST(30, COALESCE(p_days, 1)));
    v_max_fit_days INT := 0;
    v_max_exp      TIMESTAMPTZ;
    v_new_plan     TEXT;
    v_is_vip       BOOLEAN := FALSE;
    v_is_paused    BOOLEAN := FALSE;
    v_new_bal      NUMERIC;
    v_plan_int     INTERVAL;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;

    -- Consistent cross-table lock order: rymon_accounts BEFORE rymon_licenses
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Session revoked or account banned.');
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE license_key = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'License key not found: ' || v_clean_key);
    END IF;
    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Cannot extend a revoked/banned license.');
    END IF;

    v_now := clock_timestamp();
    v_max_exp := v_now + INTERVAL '365 days';

    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));
    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF LOWER(COALESCE(v_lic.creator_username, '')) = 'debajoyti' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_lic.creator_username, true) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Cannot extend keys outside your downline.');
        END IF;
    END IF;

    v_is_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');
    IF v_lic.expires_at IS NULL THEN
        v_plan_int := public.fn_rymon_plan_interval(v_lic.plan_duration);
        IF (v_plan_int + (v_days || ' days')::INTERVAL) > INTERVAL '365 days' THEN
            v_max_fit_days := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (INTERVAL '365 days' - v_plan_int)) / 86400)::INT);
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Extension of +' || v_days || 'd exceeds the 365-day maximum validity cap (max +' || v_max_fit_days || ' day(s) fit on this waiting plan).'
            );
        END IF;
    ELSE
        IF v_is_paused THEN
            v_frozen_rem := GREATEST(INTERVAL '0', v_lic.expires_at - COALESCE(v_lic.paused_at, v_now));
            v_base_exp := v_now + v_frozen_rem;
        ELSE
            v_base_exp := GREATEST(v_lic.expires_at, v_now);
        END IF;

        IF (v_base_exp + (v_days || ' days')::INTERVAL) > v_max_exp THEN
            v_max_fit_days := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_max_exp - v_base_exp)) / 86400)::INT);
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Extension of +' || v_days || 'd exceeds the 365-day maximum validity cap (max +' || v_max_fit_days || ' day(s) fit right now).'
            );
        END IF;
    END IF;

    v_devices := GREATEST(1, COALESCE(v_lic.devices_max, 1));
    v_is_vip := (v_lic.plan_duration ILIKE '%VIP%');
    IF v_is_owner THEN
        v_cost := 0;
    ELSE
        v_unit_cost := public.fn_rymon_get_key_unit_cost(v_actor.username, CASE WHEN v_is_vip THEN '[VIP]' ELSE '' END, v_days);
        v_cost := v_unit_cost * v_devices;
        IF v_cost > 0 THEN
            UPDATE public.rymon_accounts
            SET balance = balance - v_cost, updated_at = v_now
            WHERE id = v_actor.id AND balance >= v_cost
            RETURNING balance INTO v_new_bal;
            IF NOT FOUND THEN
                RETURN jsonb_build_object('success', false, 'error', 'Insufficient wallet balance! Extending ' || v_clean_key || ' costs ₹' || v_cost || ', balance is ₹' || v_actor.balance);
            END IF;
            v_actor.balance := v_new_bal;
        END IF;
    END IF;

    v_new_plan := public.fn_rymon_add_plan_days(v_lic.plan_duration, v_days);

    IF v_lic.expires_at IS NULL THEN
        v_new_exp := NULL;
        UPDATE public.rymon_licenses
        SET plan_duration = v_new_plan,
            updated_at = v_now
        WHERE id = v_lic.id;
        UPDATE public.rymon_streamer_controls
        SET plan_duration = v_new_plan,
            expires_at = NULL,
            updated_at = v_now
        WHERE license_key = v_lic.license_key;
    ELSIF v_is_paused THEN
        v_new_exp := v_base_exp + (v_days || ' days')::INTERVAL;
        UPDATE public.rymon_licenses
        SET expires_at = v_new_exp,
            paused_at = v_now,
            is_paused = true,
            plan_duration = v_new_plan,
            status = 'PAUSED',
            updated_at = v_now
        WHERE id = v_lic.id;
        UPDATE public.rymon_streamer_controls
        SET expires_at = v_new_exp,
            paused_at = v_now,
            is_paused = true,
            plan_duration = v_new_plan,
            is_active = true,
            updated_at = v_now
        WHERE license_key = v_lic.license_key;
    ELSE
        v_new_exp := v_base_exp + (v_days || ' days')::INTERVAL;
        UPDATE public.rymon_licenses
        SET expires_at = v_new_exp,
            plan_duration = v_new_plan,
            status = 'ACTIVE',
            updated_at = v_now
        WHERE id = v_lic.id;
        UPDATE public.rymon_streamer_controls
        SET expires_at = v_new_exp,
            plan_duration = v_new_plan,
            is_active = true,
            updated_at = v_now
        WHERE license_key = v_lic.license_key;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Key Extended', 'KEY_EXTEND', 'Extended ' || v_lic.license_key || ' by +' || v_days || 'd • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_cost END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'new_expires_at', v_new_exp, 'remaining_balance', v_actor.balance, 'cost', v_cost, 'plan_duration', v_new_plan);
END;
$function$;

-- 2. Bulk Extend Keys: post-lock session/status check + 365-day WAITING & active cap
CREATE OR REPLACE FUNCTION public.rpc_rymon_bulk_extend_keys(
    p_days           INT  DEFAULT 1,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_creator_filter TEXT DEFAULT NULL,
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor       public.rymon_accounts%ROWTYPE;
    v_is_owner    BOOLEAN := FALSE;
    v_days        INT := GREATEST(1, LEAST(30, COALESCE(p_days, 7)));
    v_total_cost  NUMERIC := 0;
    v_count       INT := 0;
    v_lic         RECORD;
    v_unit_cost   NUMERIC := 0;
    v_key_cost    NUMERIC := 0;
    v_now         TIMESTAMPTZ;
    v_max_exp     TIMESTAMPTZ;
    v_base_exp    TIMESTAMPTZ;
    v_new_exp     TIMESTAMPTZ;
    v_frozen_rem  INTERVAL;
    v_new_plan    TEXT;
    v_is_vip      BOOLEAN := FALSE;
    v_is_paused   BOOLEAN := FALSE;
    v_new_bal     NUMERIC;
    v_filter      TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_locked_ids  BIGINT[] := ARRAY[]::BIGINT[];
    v_target_ids  BIGINT[] := ARRAY[]::BIGINT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Valid session required.');
    END IF;

    -- Consistent cross-table lock order: rymon_accounts BEFORE rymon_licenses
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Session revoked or account banned.');
    END IF;
    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));

    SELECT ARRAY_AGG(id ORDER BY id) INTO v_locked_ids
    FROM (
        SELECT id
        FROM public.rymon_licenses
        WHERE status IN ('ACTIVE', 'PAUSED', 'WAITING')
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        ORDER BY id
        FOR UPDATE
    ) AS locked_candidates;

    IF COALESCE(array_length(v_locked_ids, 1), 0) = 0 THEN
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', 'No active, paused, or waiting keys found to extend.');
    END IF;

    v_now := clock_timestamp();
    v_max_exp := v_now + INTERVAL '365 days';

    FOR v_lic IN
        SELECT id, license_key, creator_username, devices_max, plan_duration, expires_at, is_paused, paused_at, status
        FROM public.rymon_licenses
        WHERE id = ANY(v_locked_ids)
        ORDER BY id
    LOOP
        IF public.fn_rymon_is_expired(v_lic.status, v_lic.is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
            CONTINUE;
        END IF;

        v_is_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');
        IF v_lic.expires_at IS NULL THEN
            IF (public.fn_rymon_plan_interval(v_lic.plan_duration) + (v_days || ' days')::INTERVAL) > INTERVAL '365 days' THEN
                CONTINUE;
            END IF;
        ELSE
            IF v_is_paused THEN
                v_base_exp := v_now + GREATEST(INTERVAL '0', v_lic.expires_at - COALESCE(v_lic.paused_at, v_now));
            ELSE
                v_base_exp := GREATEST(v_lic.expires_at, v_now);
            END IF;
            IF (v_base_exp + (v_days || ' days')::INTERVAL) > v_max_exp THEN
                CONTINUE;
            END IF;
        END IF;

        v_target_ids := array_append(v_target_ids, v_lic.id);
        v_is_vip := (v_lic.plan_duration ILIKE '%VIP%');
        IF NOT v_is_owner THEN
            v_unit_cost := public.fn_rymon_get_key_unit_cost(v_actor.username, CASE WHEN v_is_vip THEN '[VIP]' ELSE '' END, v_days);
            v_key_cost := v_unit_cost * GREATEST(1, COALESCE(v_lic.devices_max, 1));
            v_total_cost := v_total_cost + v_key_cost;
        END IF;
        v_count := v_count + 1;
    END LOOP;

    IF v_count = 0 THEN
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', 'No eligible keys within 365-day cap found to extend.');
    END IF;

    IF NOT v_is_owner AND v_total_cost > 0 THEN
        UPDATE public.rymon_accounts
        SET balance = balance - v_total_cost, updated_at = v_now
        WHERE id = v_actor.id AND balance >= v_total_cost
        RETURNING balance INTO v_new_bal;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Insufficient wallet balance! Bulk extending ' || v_count || ' key(s) costs ₹' || v_total_cost || ', balance is ₹' || v_actor.balance);
        END IF;
        v_actor.balance := v_new_bal;
    END IF;

    FOR v_lic IN
        SELECT id, license_key, expires_at, is_paused, paused_at, status, plan_duration
        FROM public.rymon_licenses
        WHERE id = ANY(v_target_ids)
        ORDER BY id
    LOOP
        v_new_plan := public.fn_rymon_add_plan_days(v_lic.plan_duration, v_days);
        v_is_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');

        IF v_lic.expires_at IS NULL THEN
            UPDATE public.rymon_licenses
            SET plan_duration = v_new_plan, updated_at = v_now
            WHERE id = v_lic.id;
            UPDATE public.rymon_streamer_controls
            SET plan_duration = v_new_plan, expires_at = NULL, updated_at = v_now
            WHERE license_key = v_lic.license_key;
        ELSIF v_is_paused THEN
            v_frozen_rem := GREATEST(INTERVAL '0', v_lic.expires_at - COALESCE(v_lic.paused_at, v_now));
            v_new_exp := v_now + v_frozen_rem + (v_days || ' days')::INTERVAL;
            UPDATE public.rymon_licenses
            SET expires_at = v_new_exp,
                paused_at = v_now,
                is_paused = true,
                plan_duration = v_new_plan,
                status = 'PAUSED',
                updated_at = v_now
            WHERE id = v_lic.id;
            UPDATE public.rymon_streamer_controls
            SET expires_at = v_new_exp,
                paused_at = v_now,
                is_paused = true,
                plan_duration = v_new_plan,
                is_active = true,
                updated_at = v_now
            WHERE license_key = v_lic.license_key;
        ELSE
            v_new_exp := GREATEST(v_lic.expires_at, v_now) + (v_days || ' days')::INTERVAL;
            UPDATE public.rymon_licenses
            SET expires_at = v_new_exp,
                plan_duration = v_new_plan,
                status = 'ACTIVE',
                updated_at = v_now
            WHERE id = v_lic.id;
            UPDATE public.rymon_streamer_controls
            SET expires_at = v_new_exp,
                plan_duration = v_new_plan,
                is_active = true,
                updated_at = v_now
            WHERE license_key = v_lic.license_key;
        END IF;
    END LOOP;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Bulk Key Extend (' || v_count || ' keys • +' || v_days || 'd)', 'KEY_EXTEND', 'Bulk extended ' || v_count || ' key(s) by +' || v_days || 'd • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_total_cost END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_count, 'total_cost', v_total_cost, 'remaining_balance', v_actor.balance, 'message', 'Successfully extended ' || v_count || ' key(s) by +' || v_days || ' days.');
END;
$function$;

-- 3. Ban / Unban: normalize status='PAUSED' -> is_paused=TRUE across ban/unban transitions
CREATE OR REPLACE FUNCTION public.rpc_rymon_ban_unban(
    p_target         TEXT,
    p_type           TEXT,
    p_action         TEXT,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor          public.rymon_accounts%ROWTYPE;
    v_target_acc     public.rymon_accounts%ROWTYPE;
    v_lic            public.rymon_licenses%ROWTYPE;
    v_status         TEXT := CASE WHEN LOWER(COALESCE(p_action, '')) = 'ban' THEN 'BANNED' ELSE 'ACTIVE' END;
    v_clean_target   TEXT := TRIM(COALESCE(p_target, ''));
    v_now            TIMESTAMPTZ := clock_timestamp();
    v_was_paused     BOOLEAN := FALSE;
    v_next_is_paused BOOLEAN := FALSE;
    v_next_paused_at TIMESTAMPTZ := NULL;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    IF LOWER(COALESCE(p_type, '')) = 'user' THEN
        IF v_actor.role NOT IN ('owner', 'admin') THEN
            RETURN jsonb_build_object('success', false, 'message', 'Permission Denied.');
        END IF;
        SELECT * INTO v_target_acc FROM public.rymon_accounts WHERE LOWER(username) = LOWER(v_clean_target) LIMIT 1 FOR UPDATE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('success', false, 'message', 'User not found.');
        END IF;
        IF LOWER(v_target_acc.username) = 'debajoyti' THEN
            RETURN jsonb_build_object('success', false, 'message', 'Forbidden: Root Owner account cannot be banned.');
        END IF;
        IF LOWER(v_actor.username) != 'debajoyti' AND NOT public.fn_rymon_is_in_downline(v_actor.username, v_target_acc.username, false) THEN
            RETURN jsonb_build_object('success', false, 'message', 'Power restriction: You can only Ban/Unban accounts in your downline.');
        END IF;

        UPDATE public.rymon_accounts SET status = v_status, updated_at = v_now WHERE id = v_target_acc.id;
        IF v_status = 'BANNED' THEN
            DELETE FROM public.rymon_sessions WHERE account_id = v_target_acc.id;
        END IF;
    ELSE
        SELECT * INTO v_lic FROM public.rymon_licenses WHERE license_key = UPPER(v_clean_target) FOR UPDATE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('success', false, 'message', 'License key not found.');
        END IF;
        IF LOWER(v_actor.username) != 'debajoyti' THEN
            IF LOWER(COALESCE(v_lic.creator_username, '')) = 'debajoyti' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_lic.creator_username, true) THEN
                RETURN jsonb_build_object('success', false, 'message', 'Permission Denied: You can only modify keys in your downline.');
            END IF;
        END IF;

        v_was_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');
        IF v_status = 'BANNED' THEN
            v_next_is_paused := v_was_paused;
            v_next_paused_at := CASE WHEN v_was_paused THEN COALESCE(v_lic.paused_at, v_now) ELSE v_lic.paused_at END;
            UPDATE public.rymon_licenses
            SET status = 'BANNED',
                is_paused = v_next_is_paused,
                paused_at = v_next_paused_at,
                updated_at = v_now
            WHERE id = v_lic.id;
            UPDATE public.rymon_streamer_controls
            SET is_active = false,
                is_online = false,
                is_paused = v_next_is_paused,
                paused_at = v_next_paused_at,
                updated_at = v_now
            WHERE license_key = v_lic.license_key;
        ELSE
            IF v_was_paused THEN
                IF v_lic.expires_at IS NOT NULL AND v_lic.expires_at <= COALESCE(v_lic.paused_at, v_now) THEN
                    v_status := 'EXPIRED';
                    v_next_is_paused := false;
                    v_next_paused_at := NULL;
                ELSE
                    v_status := 'PAUSED';
                    v_next_is_paused := true;
                    v_next_paused_at := COALESCE(v_lic.paused_at, v_now);
                END IF;
            ELSIF v_lic.expires_at IS NULL THEN
                v_status := 'WAITING';
                v_next_is_paused := false;
                v_next_paused_at := NULL;
            ELSIF v_lic.expires_at <= v_now THEN
                v_status := 'EXPIRED';
                v_next_is_paused := false;
                v_next_paused_at := NULL;
            ELSE
                v_status := 'ACTIVE';
                v_next_is_paused := false;
                v_next_paused_at := NULL;
            END IF;

            UPDATE public.rymon_licenses
            SET status = v_status,
                is_paused = v_next_is_paused,
                paused_at = v_next_paused_at,
                updated_at = v_now
            WHERE id = v_lic.id;
            UPDATE public.rymon_streamer_controls
            SET is_active = (v_status NOT IN ('BANNED', 'EXPIRED')),
                is_online = false,
                is_paused = v_next_is_paused,
                paused_at = v_next_paused_at,
                updated_at = v_now
            WHERE license_key = v_lic.license_key;
        END IF;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Status Change (' || UPPER(p_action) || ')', 'MODERATION', p_type || ' ' || v_clean_target || ' marked as ' || v_status || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'status', v_status, 'message', v_clean_target || ' has been ' || v_status || '.');
END;
$function$;

-- 4. Delete & Bulk Delete Keys: enforce Root Owner for 'all' purge + strict whitelist
CREATE OR REPLACE FUNCTION public.rpc_rymon_delete_keys(
    p_creator_username TEXT,
    p_key_type         TEXT DEFAULT 'expired',
    p_actor_username   TEXT DEFAULT 'debajoyti',
    p_session_token    TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor         public.rymon_accounts%ROWTYPE;
    v_target        TEXT := LOWER(TRIM(COALESCE(p_creator_username, '')));
    v_key_type      TEXT := LOWER(TRIM(COALESCE(p_key_type, 'expired')));
    v_deleted_count INT := 0;
    v_keys          TEXT[];
    v_now           TIMESTAMPTZ := clock_timestamp();
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'deleted_count', 0);
    END IF;
    IF LOWER(v_actor.username) != 'debajoyti' AND (v_target = '' OR v_target = 'debajoyti' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_target, true)) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied', 'deleted_count', 0);
    END IF;
    IF v_key_type NOT IN ('expired', 'unused', 'all') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid filter type: ' || COALESCE(p_key_type, ''), 'deleted_count', 0);
    END IF;
    IF v_key_type = 'all' AND LOWER(v_actor.username) != 'debajoyti' AND v_actor.role != 'owner' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Full key purge ("all") requires Owner privileges.', 'deleted_count', 0);
    END IF;

    WITH doomed AS (
        DELETE FROM public.rymon_licenses
        WHERE LOWER(creator_username) = v_target
          AND (
              (v_key_type = 'expired' AND public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now))
              OR (v_key_type = 'unused' AND status = 'WAITING' AND COALESCE(devices_used, 0) = 0)
              OR (v_key_type = 'all')
          )
        RETURNING license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM doomed;

    v_deleted_count := COALESCE(array_length(v_keys, 1), 0);
    IF v_deleted_count > 0 THEN
        DELETE FROM public.rymon_streamer_controls WHERE license_key = ANY(v_keys);
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Keys Purged', 'CLEANUP', 'Purged ' || v_deleted_count || ' ' || v_key_type || ' keys for @' || v_target, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'deleted_count', v_deleted_count);
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_rymon_bulk_delete_keys(
    p_creator_username TEXT DEFAULT '__ALL__',
    p_key_type         TEXT DEFAULT 'expired',
    p_session_token    TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor    public.rymon_accounts%ROWTYPE;
    v_target   TEXT := LOWER(TRIM(COALESCE(p_creator_username, '__all__')));
    v_key_type TEXT := LOWER(TRIM(COALESCE(p_key_type, 'expired')));
    v_is_all   BOOLEAN := (v_target IN ('__all__', ''));
    v_keys     TEXT[];
    v_count    INT := 0;
    v_now      TIMESTAMPTZ := clock_timestamp();
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0);
    END IF;
    IF v_key_type NOT IN ('expired', 'unused', 'all') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid filter type: ' || COALESCE(p_key_type, ''), 'count', 0);
    END IF;
    IF v_key_type = 'all' AND LOWER(v_actor.username) != 'debajoyti' AND v_actor.role != 'owner' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Full key purge ("all") requires Owner privileges.', 'count', 0);
    END IF;

    WITH doomed AS (
        DELETE FROM public.rymon_licenses l
        WHERE (v_is_all OR LOWER(l.creator_username) = v_target)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(l.creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, l.creator_username, true))
          )
          AND (
              (v_key_type = 'expired' AND public.fn_rymon_is_expired(l.status, l.is_paused, l.paused_at, l.expires_at, v_now))
              OR (v_key_type = 'unused' AND l.status = 'WAITING' AND COALESCE(l.devices_used, 0) = 0)
              OR (v_key_type = 'all')
          )
        RETURNING l.license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM doomed;

    v_count := COALESCE(array_length(v_keys, 1), 0);
    IF v_count > 0 THEN
        DELETE FROM public.rymon_streamer_controls WHERE license_key = ANY(v_keys);
        INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
        VALUES ('Keys Purged (' || UPPER(v_key_type) || ')', 'CLEANUP', 'Purged ' || v_count || ' ' || v_key_type || ' key(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');
    END IF;

    RETURN jsonb_build_object('success', true, 'count', v_count);
END;
$function$;

-- 5. Verify License: lock & revalidate legacy control snapshot AFTER license lock on repair
CREATE OR REPLACE FUNCTION public.rpc_rymon_verify_license(
    p_license_key       TEXT,
    p_hwid              TEXT    DEFAULT '',
    p_game              TEXT    DEFAULT '',
    p_secret            TEXT    DEFAULT '',
    p_edge_verified_app BOOLEAN DEFAULT false,
    p_edge_policy       JSONB   DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_clean_key         TEXT;
    v_clean_hwid        TEXT;
    v_norm_hwid         TEXT;
    v_req_game          TEXT;
    v_clean_secret      TEXT;
    v_expected_secret   TEXT;
    v_lic               public.rymon_licenses%ROWTYPE;
    v_ctrl              public.rymon_streamer_controls%ROWTYPE;
    v_needs_repair      BOOLEAN := false;
    v_inserted_id       BIGINT := NULL;
    v_now               TIMESTAMPTZ;
    v_calc_expiry       TIMESTAMPTZ;
    v_duration_interval INTERVAL := INTERVAL '30 days';
    v_lic_game          TEXT;
    v_effective_app     TEXT;
    v_is_legacy_ff      BOOLEAN := false;
    v_policy            JSONB := '{}'::jsonb;
    v_gf                TEXT := '0xAD68E18';
    v_hwid_parts        TEXT[];
    v_hwid_matched      BOOLEAN := false;
    v_part              TEXT;
    v_new_hwids         TEXT;
    v_used_count        INT := 1;
    v_apps              JSONB;
    v_app_elem          JSONB;
    v_app_status        TEXT;
    v_app_announcement  TEXT;
    v_cfg_map           JSONB := '{}'::jsonb;
    v_should_heartbeat  BOOLEAN := false;
    v_edge_secret_ok    BOOLEAN := false;
BEGIN
    v_clean_key      := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_clean_hwid     := TRIM(COALESCE(p_hwid, ''));
    v_norm_hwid      := public.fn_rymon_normalize_hwid(v_clean_hwid);
    v_req_game       := TRIM(COALESCE(p_game, ''));
    v_clean_secret   := TRIM(COALESCE(p_secret, ''));
    v_edge_secret_ok := (auth.role() IS NOT DISTINCT FROM 'service_role')
                        AND COALESCE(p_edge_verified_app, false)
                        AND v_req_game != '';

    IF v_clean_key = '' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key cannot be empty.');
    END IF;

    IF v_clean_key = 'RYMON-MASTER-KEY' OR v_clean_key LIKE '%MASTER%' OR v_clean_key LIKE '%OWNER%' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key. Master key bypass has been permanently revoked.');
    END IF;

    IF v_clean_hwid = '' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Device HWID is required for license verification.');
    END IF;

    IF NOT v_edge_secret_ok THEN
        IF v_clean_secret != '' THEN
            IF v_req_game = '' THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'error', 'Application name (app) is required. Keys cannot be used without specifying a target app.'
                );
            END IF;
            v_expected_secret := public.fn_rymon_expected_app_secret(v_req_game);
            IF COALESCE(v_expected_secret, '') = '' OR v_clean_secret IS DISTINCT FROM v_expected_secret THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'error', 'Invalid App Secret! Please verify your application secret credential.'
                );
            END IF;
        ELSIF v_req_game != '' AND LOWER(v_req_game) != 'free fire max' THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Invalid App Secret! Custom applications must pass a valid secret credential.'
            );
        END IF;
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE license_key = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN
        -- Initial read WITHOUT locking controls first (avoids control->license lock inversion)
        SELECT * INTO v_ctrl FROM public.rymon_streamer_controls WHERE license_key = v_clean_key;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('valid', false, 'error', 'License key not found. Check key string or generate a new key.');
        END IF;
        v_needs_repair := true;
        v_lic.license_key := v_ctrl.license_key;
        v_lic.game := COALESCE(NULLIF(v_ctrl.game_name, ''), 'Free Fire MAX');
        v_lic.plan_duration := COALESCE(NULLIF(v_ctrl.plan_duration, ''), '1 Day');
        v_lic.creator_username := COALESCE(NULLIF(v_ctrl.creator, ''), 'debajoyti');
        v_lic.devices_used := COALESCE(v_ctrl.devices_used, 0);
        v_lic.devices_max := GREATEST(COALESCE(v_ctrl.devices_max, 1), 1);
        v_lic.device_hwid := COALESCE(v_ctrl.device_hwid, '');
        v_lic.status := CASE
            WHEN COALESCE(v_ctrl.is_paused, false) THEN 'PAUSED'
            WHEN NOT v_ctrl.is_active THEN 'BANNED'
            WHEN v_ctrl.expires_at IS NULL THEN 'WAITING'
            ELSE 'ACTIVE'
        END;
        v_lic.expires_at := v_ctrl.expires_at;
        v_lic.is_paused := COALESCE(v_ctrl.is_paused, false);
        v_lic.paused_at := v_ctrl.paused_at;
    END IF;

    v_now := clock_timestamp();

    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
    INTO v_cfg_map
    FROM public.rymon_system_config
    WHERE key IN ('registered_apps', 'sovereign_security_policy');

    v_apps := v_cfg_map->'registered_apps';
    v_policy := COALESCE(NULLIF(v_cfg_map->'sovereign_security_policy', 'null'::jsonb), '{}'::jsonb);
    IF jsonb_typeof(v_policy) != 'object' THEN
        v_policy := '{}'::jsonb;
    END IF;

    v_lic_game := TRIM(COALESCE(v_lic.game, 'Free Fire MAX'));
    IF v_lic_game = '' THEN v_lic_game := 'Free Fire MAX'; END IF;

    IF NOT v_edge_secret_ok THEN
        v_is_legacy_ff := (v_clean_secret = '')
                          AND (v_req_game = '' OR LOWER(v_req_game) = 'free fire max')
                          AND (LOWER(v_lic_game) = 'free fire max' OR UPPER(v_lic_game) IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL'));

        IF v_clean_secret = '' AND NOT v_is_legacy_ff THEN
            IF v_req_game = '' THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'error', 'Application name (app) is required. Custom-app keys cannot be used without app & secret credentials.'
                );
            END IF;
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Invalid App Secret! Please verify your application secret credential.'
            );
        END IF;
    END IF;

    IF v_req_game != '' THEN
        v_effective_app := v_req_game;
    ELSIF UPPER(v_lic_game) IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL') THEN
        v_effective_app := 'Free Fire MAX';
    ELSE
        v_effective_app := v_lic_game;
    END IF;

    IF v_apps IS NOT NULL AND jsonb_typeof(v_apps) = 'array' THEN
        FOR v_app_elem IN SELECT * FROM jsonb_array_elements(v_apps) LOOP
            IF LOWER(TRIM(COALESCE(v_app_elem->>'name', ''))) = LOWER(v_effective_app)
               OR LOWER(TRIM(COALESCE(v_app_elem->>'id', ''))) = LOWER(v_effective_app) THEN
                v_app_status := UPPER(TRIM(COALESCE(v_app_elem->>'status', 'ACTIVE')));
                v_app_announcement := TRIM(COALESCE(v_app_elem->>'announcement', ''));
                IF v_app_status IN ('MAINTENANCE', 'INACTIVE') THEN
                    RETURN jsonb_build_object(
                        'valid', false,
                        'maintenance', true,
                        'announcement', v_app_announcement,
                        'error', '🛠️ ' || COALESCE(NULLIF(v_app_elem->>'name', ''), v_effective_app) || ' is currently under maintenance. Please try again later.'
                    );
                END IF;
                EXIT;
            END IF;
        END LOOP;
    END IF;

    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key has been revoked/banned by administrator.');
    END IF;

    IF COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN
        RETURN jsonb_build_object('valid', false, 'is_paused', true, 'error', 'License key is paused by administrator.');
    END IF;

    IF public.fn_rymon_is_creator_sub_paused(v_lic.creator_username, v_policy) THEN
        RETURN jsonb_build_object(
            'valid', false,
            'is_paused', true,
            'error', 'Reseller subscription expired — key temporarily paused until seller renews.'
        );
    END IF;

    IF v_req_game != ''
       AND UPPER(v_lic_game) NOT IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL')
       AND LOWER(v_lic_game) != LOWER(v_req_game) THEN
        RETURN jsonb_build_object(
            'valid', false,
            'error', 'App Mismatch! This key is only valid for "' || v_lic_game || '", not "' || v_req_game || '". Contact administrator for access.'
        );
    END IF;

    IF v_lic.status = 'EXPIRED' THEN
        RETURN jsonb_build_object(
            'valid', false,
            'is_expired', true,
            'error', 'License key expired on ' || COALESCE(to_char(v_lic.expires_at, 'DD/MM/YYYY HH24:MI'), 'N/A')
        );
    END IF;

    IF v_needs_repair THEN
        INSERT INTO public.rymon_licenses (
            license_key, game, plan_duration, creator_username,
            devices_used, devices_max, device_hwid, status, expires_at,
            created_at, updated_at, is_paused, paused_at
        ) VALUES (
            v_lic.license_key, v_lic.game, v_lic.plan_duration, v_lic.creator_username,
            0, v_lic.devices_max, v_lic.device_hwid, v_lic.status, v_lic.expires_at,
            v_now, v_now, v_lic.is_paused, v_lic.paused_at
        )
        ON CONFLICT (license_key) DO NOTHING
        RETURNING id INTO v_inserted_id;

        -- Acquire canonical license lock BEFORE locking controls (consistent lock order)
        SELECT * INTO v_lic FROM public.rymon_licenses WHERE license_key = v_clean_key FOR UPDATE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('valid', false, 'error', 'License key not found. Check key string or generate a new key.');
        END IF;

        -- Lock controls row and revalidate latest status/expiry before proceeding
        SELECT * INTO v_ctrl FROM public.rymon_streamer_controls WHERE license_key = v_clean_key FOR UPDATE;
        IF NOT FOUND THEN
            IF v_inserted_id IS NOT NULL THEN
                DELETE FROM public.rymon_licenses WHERE id = v_inserted_id;
            END IF;
            RETURN jsonb_build_object('valid', false, 'error', 'License key not found. Check key string or generate a new key.');
        END IF;

        IF v_inserted_id IS NOT NULL THEN
            UPDATE public.rymon_licenses
            SET game = COALESCE(NULLIF(v_ctrl.game_name, ''), 'Free Fire MAX'),
                plan_duration = COALESCE(NULLIF(v_ctrl.plan_duration, ''), '1 Day'),
                creator_username = COALESCE(NULLIF(v_ctrl.creator, ''), 'debajoyti'),
                devices_max = GREATEST(COALESCE(v_ctrl.devices_max, 1), 1),
                device_hwid = COALESCE(v_ctrl.device_hwid, ''),
                status = CASE
                    WHEN COALESCE(v_ctrl.is_paused, false) THEN 'PAUSED'
                    WHEN NOT v_ctrl.is_active THEN 'BANNED'
                    WHEN v_ctrl.expires_at IS NULL THEN 'WAITING'
                    ELSE 'ACTIVE'
                END,
                expires_at = v_ctrl.expires_at,
                is_paused = COALESCE(v_ctrl.is_paused, false),
                paused_at = v_ctrl.paused_at,
                updated_at = clock_timestamp()
            WHERE id = v_lic.id
            RETURNING * INTO v_lic;

            v_lic_game := TRIM(COALESCE(v_lic.game, 'Free Fire MAX'));
            IF v_lic_game = '' THEN v_lic_game := 'Free Fire MAX'; END IF;
        END IF;

        v_now := clock_timestamp();
        IF v_lic.status = 'BANNED' THEN
            RETURN jsonb_build_object('valid', false, 'error', 'License key has been revoked/banned by administrator.');
        END IF;
        IF COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN
            RETURN jsonb_build_object('valid', false, 'is_paused', true, 'error', 'License key is paused by administrator.');
        END IF;
        IF public.fn_rymon_is_creator_sub_paused(v_lic.creator_username, v_policy) THEN
            RETURN jsonb_build_object(
                'valid', false,
                'is_paused', true,
                'error', 'Reseller subscription expired — key temporarily paused until seller renews.'
            );
        END IF;
        IF v_req_game != ''
           AND UPPER(v_lic_game) NOT IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL')
           AND LOWER(v_lic_game) != LOWER(v_req_game) THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'App Mismatch! This key is only valid for "' || v_lic_game || '", not "' || v_req_game || '". Contact administrator for access.'
            );
        END IF;
        IF v_lic.status = 'EXPIRED' THEN
            RETURN jsonb_build_object(
                'valid', false,
                'is_expired', true,
                'error', 'License key expired on ' || COALESCE(to_char(v_lic.expires_at, 'DD/MM/YYYY HH24:MI'), 'N/A')
            );
        END IF;
    END IF;

    v_duration_interval := public.fn_rymon_plan_interval(v_lic.plan_duration);

    IF v_lic.status = 'WAITING' OR v_lic.expires_at IS NULL THEN
        v_calc_expiry := v_now + v_duration_interval;

        UPDATE public.rymon_licenses
        SET status = 'ACTIVE',
            expires_at = v_calc_expiry,
            devices_used = 1,
            device_hwid = v_clean_hwid,
            last_heartbeat = v_now,
            updated_at = v_now
        WHERE id = v_lic.id;

        UPDATE public.rymon_streamer_controls
        SET is_active = true,
            is_online = true,
            expires_at = v_calc_expiry,
            device_hwid = v_clean_hwid,
            devices_used = 1,
            last_heartbeat = v_now,
            updated_at = v_now
        WHERE license_key = v_clean_key;

        v_lic.status := 'ACTIVE';
        v_lic.expires_at := v_calc_expiry;
        v_lic.devices_used := 1;
        v_lic.device_hwid := v_clean_hwid;
    ELSE
        IF v_lic.expires_at < v_now THEN
            IF v_lic.status != 'EXPIRED' THEN
                UPDATE public.rymon_licenses SET status = 'EXPIRED', updated_at = v_now WHERE id = v_lic.id;
                UPDATE public.rymon_streamer_controls SET is_active = false, is_online = false, updated_at = v_now WHERE license_key = v_clean_key;
            END IF;
            RETURN jsonb_build_object(
                'valid', false,
                'is_expired', true,
                'error', 'License key expired on ' || to_char(v_lic.expires_at, 'DD/MM/YYYY HH24:MI')
            );
        END IF;

        IF COALESCE(v_lic.device_hwid, '') != '' THEN
            v_hwid_parts := ARRAY(
                SELECT TRIM(x) FROM UNNEST(STRING_TO_ARRAY(v_lic.device_hwid, '|')) AS x
                WHERE TRIM(x) != ''
            );
            v_used_count := GREATEST(COALESCE(array_length(v_hwid_parts, 1), 0), COALESCE(v_lic.devices_used, 1));

            FOREACH v_part IN ARRAY v_hwid_parts LOOP
                IF public.fn_rymon_normalize_hwid(v_part) = v_norm_hwid THEN
                    v_hwid_matched := true;
                    EXIT;
                END IF;
            END LOOP;

            IF NOT v_hwid_matched THEN
                IF COALESCE(array_length(v_hwid_parts, 1), 0) < GREATEST(1, COALESCE(v_lic.devices_max, 1)) THEN
                    v_new_hwids := array_to_string(array_append(v_hwid_parts, v_clean_hwid), '|');
                    v_used_count := COALESCE(array_length(v_hwid_parts, 1), 0) + 1;
                    UPDATE public.rymon_licenses
                    SET device_hwid = v_new_hwids,
                        devices_used = v_used_count,
                        last_heartbeat = v_now,
                        updated_at = v_now
                    WHERE id = v_lic.id;

                    UPDATE public.rymon_streamer_controls
                    SET device_hwid = v_new_hwids,
                        devices_used = v_used_count,
                        last_heartbeat = v_now,
                        is_online = true,
                        updated_at = v_now
                    WHERE license_key = v_clean_key;

                    v_lic.device_hwid := v_new_hwids;
                    v_lic.devices_used := v_used_count;
                ELSE
                    RETURN jsonb_build_object(
                        'valid', false,
                        'error', 'HWID mismatch! Key is locked to another device. Reset via Telegram @Rymon007bot.'
                    );
                END IF;
            ELSE
                v_should_heartbeat := (v_lic.last_heartbeat IS NULL OR v_lic.last_heartbeat < v_now - INTERVAL '40 seconds' OR COALESCE(v_lic.devices_used, 0) < 1);
                IF v_should_heartbeat THEN
                    UPDATE public.rymon_licenses
                    SET last_heartbeat = v_now,
                        devices_used = GREATEST(v_lic.devices_used, 1),
                        updated_at = v_now
                    WHERE id = v_lic.id;

                    UPDATE public.rymon_streamer_controls
                    SET last_heartbeat = v_now,
                        is_online = true,
                        devices_used = GREATEST(devices_used, 1),
                        updated_at = v_now
                    WHERE license_key = v_clean_key;

                    v_lic.devices_used := GREATEST(v_lic.devices_used, 1);
                END IF;
            END IF;
        ELSE
            UPDATE public.rymon_licenses
            SET device_hwid = v_clean_hwid,
                devices_used = 1,
                last_heartbeat = v_now,
                updated_at = v_now
            WHERE id = v_lic.id;

            UPDATE public.rymon_streamer_controls
            SET device_hwid = v_clean_hwid,
                devices_used = 1,
                last_heartbeat = v_now,
                is_online = true,
                updated_at = v_now
            WHERE license_key = v_clean_key;

            v_lic.device_hwid := v_clean_hwid;
            v_lic.devices_used := 1;
        END IF;
    END IF;

    v_gf := NULLIF(TRIM(COALESCE(v_policy->>'game_facade', '')), '');
    IF v_gf IS NULL THEN
        v_gf := '0xAD68E18';
    END IF;

    RETURN jsonb_build_object(
        'valid', true,
        'key', v_lic.license_key,
        'game', v_lic.game,
        'app', v_lic.game,
        'plan', v_lic.plan_duration,
        'creator', v_lic.creator_username,
        'status', v_lic.status,
        'is_paused', COALESCE(v_lic.is_paused, false),
        'expires_at', v_lic.expires_at,
        'devices_used', v_lic.devices_used,
        'devices_max', v_lic.devices_max,
        'gf', v_gf,
        'server_now', v_now
    );
END;
$function$;

COMMIT;

NOTIFY pgrst, 'reload schema';
