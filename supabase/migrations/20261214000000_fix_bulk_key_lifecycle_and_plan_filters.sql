-- ==============================================================================
-- MIGRATION: 20261214000000_fix_bulk_key_lifecycle_and_plan_filters.sql
-- Purpose:
--   1. rpc_rymon_bulk_extend_keys:
--      - Exclude unused/unactivated keys (status = 'WAITING' or expires_at IS NULL).
--      - Exclude short plans <= 3 days (2 Hours, 1 Day, 3 Days, including [VIP]).
--      - Keep single-key rpc_rymon_extend_key unchanged for individual WAITING keys.
--   2. rpc_rymon_bulk_grant_bonus_time:
--      - Enforce strict ACTIVE/PAUSED + expires_at IS NOT NULL (never auto-start WAITING).
--      - Exclude short plans <= 3 days (2 Hours, 1 Day, 3 Days, including [VIP]).
--   3. rpc_rymon_bulk_pause_keys:
--      - PAUSE ALL skips unused WAITING keys (expires_at IS NULL).
--      - RESUME ALL resumes PAUSED keys and cleanly restores any legacy paused WAITING key.
--   4. rpc_rymon_bulk_reset_hwid:
--      - Lock candidate bound rows FOR UPDATE ordered by id; sample clock_timestamp().
--      - Skip BANNED, EXPIRED, and already-unbound rows; preserve status accurately.
--   5. rpc_rymon_purge_expired_keys:
--      - Delete clock-expired rows older than retention cutoff even if status stayed ACTIVE.
--   6. rpc_rymon_delete_single_key:
--      - Lock row FOR UPDATE and align Admin/Reseller delete guard with UI (WAITING/EXPIRED).
-- ==============================================================================

BEGIN;

-- 1. Bulk Extend Keys: strictly ACTIVE/PAUSED with started clock & plan > 3 days
DROP FUNCTION IF EXISTS public.rpc_rymon_bulk_extend_keys(INT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_rymon_bulk_extend_keys(INT, TEXT, TEXT, TEXT, TEXT[], NUMERIC);
CREATE OR REPLACE FUNCTION public.rpc_rymon_bulk_extend_keys(
    p_days              INT     DEFAULT 1,
    p_actor_username    TEXT    DEFAULT 'debajoyti',
    p_creator_filter    TEXT    DEFAULT NULL,
    p_session_token     TEXT    DEFAULT '',
    p_target_keys       TEXT[]  DEFAULT NULL,
    p_expected_max_cost NUMERIC DEFAULT NULL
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
    v_quoted_keys TEXT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Valid session required.');
    END IF;

    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Session revoked or account banned.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin', 'reseller') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied.');
    END IF;
    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));

    IF p_target_keys IS NOT NULL THEN
        SELECT COALESCE(ARRAY_AGG(DISTINCT UPPER(TRIM(k))), ARRAY[]::TEXT[])
        INTO v_quoted_keys
        FROM UNNEST(p_target_keys) AS k
        WHERE NULLIF(TRIM(k), '') IS NOT NULL;
        IF COALESCE(array_length(v_quoted_keys, 1), 0) = 0 THEN
            RETURN jsonb_build_object('success', false, 'quote_changed', true, 'count', 0, 'message', 'No confirmed keys supplied. Please reopen and confirm the batch.');
        END IF;
    END IF;

    -- Never touch unused WAITING keys or unstarted expires_at IS NULL rows
    SELECT ARRAY_AGG(id ORDER BY id) INTO v_locked_ids
    FROM (
        SELECT id
        FROM public.rymon_licenses
        WHERE status IN ('ACTIVE', 'PAUSED')
          AND expires_at IS NOT NULL
          AND (v_quoted_keys IS NULL OR UPPER(license_key) = ANY(v_quoted_keys))
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        ORDER BY id
        FOR UPDATE
    ) AS locked_candidates;

    IF COALESCE(array_length(v_locked_ids, 1), 0) = 0 THEN
        IF v_quoted_keys IS NOT NULL THEN
            RETURN jsonb_build_object('success', false, 'quote_changed', true, 'count', 0, 'message', 'Batch selection changed since confirmation. Please review the updated key list and retry.');
        END IF;
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', 'No active or paused keys found to extend.');
    END IF;

    v_now := clock_timestamp();
    v_max_exp := v_now + INTERVAL '365 days';

    FOR v_lic IN
        SELECT id, license_key, game, creator_username, devices_max, plan_duration, expires_at, is_paused, paused_at, status
        FROM public.rymon_licenses
        WHERE id = ANY(v_locked_ids)
        ORDER BY id
    LOOP
        IF public.fn_rymon_is_expired(v_lic.status, v_lic.is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
            CONTINUE;
        END IF;

        -- Exclude 2 Hours, 1 Day, 3 Days plans (both Standard and [VIP])
        IF public.fn_rymon_plan_interval(v_lic.plan_duration) <= INTERVAL '3 days' THEN
            CONTINUE;
        END IF;

        v_is_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');
        IF v_is_paused THEN
            v_base_exp := v_now + GREATEST(INTERVAL '0', v_lic.expires_at - COALESCE(v_lic.paused_at, v_now));
        ELSE
            v_base_exp := GREATEST(v_lic.expires_at, v_now);
        END IF;

        IF (v_base_exp + (v_days || ' days')::INTERVAL) > v_max_exp THEN
            CONTINUE;
        END IF;

        v_target_ids := array_append(v_target_ids, v_lic.id);
        v_is_vip := (v_lic.plan_duration ILIKE '%VIP%');
        IF NOT v_is_owner THEN
            v_unit_cost := public.fn_rymon_get_key_unit_cost(v_actor.username, CASE WHEN v_is_vip THEN '[VIP]' ELSE '' END, v_days, v_lic.game);
            v_key_cost := v_unit_cost * GREATEST(1, COALESCE(v_lic.devices_max, 1));
            v_total_cost := v_total_cost + v_key_cost;
        END IF;
        v_count := v_count + 1;
    END LOOP;

    IF v_quoted_keys IS NOT NULL AND v_count != array_length(v_quoted_keys, 1) THEN
        RETURN jsonb_build_object(
            'success', false,
            'quote_changed', true,
            'count', 0,
            'message', 'Confirmed batch changed (' || v_count || ' of ' || array_length(v_quoted_keys, 1) || ' keys currently eligible). Please re-open and confirm the updated batch.'
        );
    END IF;

    IF v_count = 0 THEN
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', 'No eligible active/paused keys with plans longer than 3 days within 365-day cap found to extend.');
    END IF;

    IF NOT v_is_owner AND p_expected_max_cost IS NOT NULL AND v_total_cost > p_expected_max_cost THEN
        RETURN jsonb_build_object(
            'success', false,
            'quote_changed', true,
            'count', 0,
            'message', 'Batch cost changed to ₹' || v_total_cost || ' (quoted ₹' || p_expected_max_cost || '). Please re-open and confirm the updated quote.'
        );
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

        IF v_is_paused THEN
            v_frozen_rem := GREATEST(INTERVAL '0', v_lic.expires_at - COALESCE(v_lic.paused_at, v_now));
            v_new_exp := LEAST(v_now + v_frozen_rem + (v_days || ' days')::INTERVAL, v_max_exp);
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
            v_new_exp := LEAST(GREATEST(v_lic.expires_at, v_now) + (v_days || ' days')::INTERVAL, v_max_exp);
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
    VALUES ('Bulk Key Extend (' || v_count || ' keys • +' || v_days || 'd)', 'KEY_EXTEND', 'Bulk extended ' || v_count || ' active (>3d) key(s) by +' || v_days || 'd • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_total_cost END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_count, 'total_cost', v_total_cost, 'remaining_balance', v_actor.balance, 'message', 'Successfully extended ' || v_count || ' active/paused (>3d) key(s) by +' || v_days || ' days.');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_extend_keys(INT, TEXT, TEXT, TEXT, TEXT[], NUMERIC) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_extend_keys(INT, TEXT, TEXT, TEXT, TEXT[], NUMERIC) TO anon, authenticated, service_role;

-- 2. Bulk Grant Bonus Time: strictly ACTIVE/PAUSED with started clock & plan > 3 days
CREATE OR REPLACE FUNCTION public.rpc_rymon_bulk_grant_bonus_time(
    p_bonus_hours    NUMERIC,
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
    v_actor        public.rymon_accounts%ROWTYPE;
    v_filter       TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_now          TIMESTAMPTZ;
    v_max_exp      TIMESTAMPTZ;
    v_bonus        INTERVAL;
    v_locked_ids   BIGINT[] := ARRAY[]::BIGINT[];
    v_count        INT := 0;
    v_capped_count INT := 0;
    v_keys         TEXT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized.');
    END IF;
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Session revoked or account banned.');
    END IF;
    IF p_bonus_hours IS NULL OR p_bonus_hours < 0.5 OR p_bonus_hours > 2160 THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Bonus hours must be between 0.5 and 2160.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin', 'reseller') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied.');
    END IF;

    v_bonus := (p_bonus_hours || ' hours')::INTERVAL;

    SELECT ARRAY_AGG(id ORDER BY id) INTO v_locked_ids
    FROM (
        SELECT id
        FROM public.rymon_licenses
        WHERE status IN ('ACTIVE', 'PAUSED')
          AND expires_at IS NOT NULL
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        ORDER BY id
        FOR UPDATE
    ) AS locked_candidates;

    IF COALESCE(array_length(v_locked_ids, 1), 0) = 0 THEN
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', '🎁 Granted +' || p_bonus_hours || ' hrs bonus to 0 active/paused (>3d) key(s)!');
    END IF;

    v_now := clock_timestamp();
    v_max_exp := v_now + INTERVAL '365 days';

    WITH target_calcs AS (
        SELECT
            id,
            (COALESCE(is_paused, false) OR status = 'PAUSED') AS eff_paused,
            CASE
                WHEN COALESCE(is_paused, false) OR status = 'PAUSED' THEN
                    v_now + GREATEST(INTERVAL '0', expires_at - COALESCE(paused_at, v_now)) + v_bonus
                ELSE
                    GREATEST(expires_at, v_now) + v_bonus
            END AS raw_next_exp
        FROM public.rymon_licenses
        WHERE id = ANY(v_locked_ids)
          AND expires_at IS NOT NULL
          AND public.fn_rymon_plan_interval(plan_duration) > INTERVAL '3 days'
          AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now)
    ),
    updated_rows AS (
        UPDATE public.rymon_licenses l
        SET expires_at = LEAST(tc.raw_next_exp, v_max_exp),
            paused_at = CASE WHEN tc.eff_paused THEN v_now ELSE NULL END,
            is_paused = tc.eff_paused,
            status = CASE WHEN tc.eff_paused THEN 'PAUSED' ELSE 'ACTIVE' END,
            updated_at = v_now
        FROM target_calcs tc
        WHERE l.id = tc.id
        RETURNING l.license_key, (tc.raw_next_exp > v_max_exp) AS was_capped
    )
    SELECT
        array_agg(license_key),
        COUNT(*) FILTER (WHERE was_capped)::INT
    INTO v_keys, v_capped_count
    FROM updated_rows;

    v_count := COALESCE(array_length(v_keys, 1), 0);
    v_capped_count := COALESCE(v_capped_count, 0);

    IF v_count > 0 THEN
        UPDATE public.rymon_streamer_controls c
        SET expires_at = l.expires_at,
            paused_at = l.paused_at,
            is_paused = l.is_paused,
            is_active = true,
            updated_at = v_now
        FROM public.rymon_licenses l
        WHERE c.license_key = l.license_key
          AND l.license_key = ANY(v_keys);
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        'Bulk Bonus Time',
        'KEY_EXTEND',
        'Granted +' || p_bonus_hours || 'h bonus to ' || v_count || ' active (>3d) key(s)' || CASE WHEN v_capped_count > 0 THEN ' (' || v_capped_count || ' capped at 365d limit)' ELSE '' END || ' by @' || v_actor.username,
        v_actor.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'count', v_count,
        'capped_count', v_capped_count,
        'message', '🎁 Granted +' || p_bonus_hours || ' hrs bonus to ' || v_count || ' active/paused (>3d) key(s)!' || CASE WHEN v_capped_count > 0 THEN ' (' || v_capped_count || ' capped at 365d limit)' ELSE '' END
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_grant_bonus_time(NUMERIC, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_grant_bonus_time(NUMERIC, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 3. Bulk Pause/Resume Keys: PAUSE skips unused WAITING keys; RESUME cleanly restores paused keys
CREATE OR REPLACE FUNCTION public.rpc_rymon_bulk_pause_keys(
    p_pause_state    BOOLEAN,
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
    v_actor      public.rymon_accounts%ROWTYPE;
    v_filter     TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_now        TIMESTAMPTZ;
    v_locked_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_affected   INT := 0;
    v_keys       TEXT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized.');
    END IF;
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Session revoked or account banned.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin', 'reseller') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied.');
    END IF;

    SELECT ARRAY_AGG(id ORDER BY id) INTO v_locked_ids
    FROM (
        SELECT id
        FROM public.rymon_licenses
        WHERE status != 'BANNED'
          AND (
              (p_pause_state AND status != 'WAITING' AND expires_at IS NOT NULL AND NOT (COALESCE(is_paused, false) OR status = 'PAUSED'))
              OR (NOT p_pause_state AND (COALESCE(is_paused, false) OR status = 'PAUSED'))
          )
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        ORDER BY id
        FOR UPDATE
    ) AS locked_candidates;

    IF COALESCE(array_length(v_locked_ids, 1), 0) = 0 THEN
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', CASE WHEN p_pause_state THEN 'Paused 0 keys.' ELSE 'Resumed 0 keys.' END);
    END IF;

    v_now := clock_timestamp();

    WITH updated_rows AS (
        UPDATE public.rymon_licenses
        SET is_paused = p_pause_state,
            paused_at = CASE WHEN p_pause_state THEN v_now ELSE NULL END,
            expires_at = CASE
                WHEN p_pause_state OR expires_at IS NULL THEN expires_at
                ELSE LEAST(expires_at + GREATEST(INTERVAL '0', v_now - COALESCE(paused_at, v_now)), v_now + INTERVAL '365 days')
            END,
            status = CASE
                WHEN p_pause_state THEN 'PAUSED'
                WHEN expires_at IS NULL THEN 'WAITING'
                WHEN LEAST(expires_at + GREATEST(INTERVAL '0', v_now - COALESCE(paused_at, v_now)), v_now + INTERVAL '365 days') <= v_now THEN 'EXPIRED'
                ELSE 'ACTIVE'
            END,
            updated_at = v_now
        WHERE id = ANY(v_locked_ids)
          AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now)
        RETURNING license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM updated_rows;

    v_affected := COALESCE(array_length(v_keys, 1), 0);

    IF v_affected > 0 THEN
        UPDATE public.rymon_streamer_controls c
        SET is_paused = l.is_paused,
            paused_at = l.paused_at,
            expires_at = l.expires_at,
            is_active = (l.status NOT IN ('EXPIRED', 'BANNED')),
            is_online = CASE WHEN l.is_paused OR l.status = 'EXPIRED' THEN false ELSE c.is_online END,
            updated_at = v_now
        FROM public.rymon_licenses l
        WHERE c.license_key = l.license_key
          AND l.license_key = ANY(v_keys);
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Bulk ' || CASE WHEN p_pause_state THEN 'Pause' ELSE 'Resume' END, 'MODERATION', 'Updated ' || v_affected || ' key(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_affected, 'message', CASE WHEN p_pause_state THEN 'Paused ' || v_affected || ' active key(s).' ELSE 'Resumed ' || v_affected || ' paused key(s).' END);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_pause_keys(BOOLEAN, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_pause_keys(BOOLEAN, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 4. Bulk Reset HWID: lock candidates ordered by id, skip BANNED/EXPIRED/unbound rows
CREATE OR REPLACE FUNCTION public.rpc_rymon_bulk_reset_hwid(
    p_creator_filter TEXT DEFAULT NULL,
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor      public.rymon_accounts%ROWTYPE;
    v_filter     TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_now        TIMESTAMPTZ;
    v_locked_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_keys       TEXT[];
    v_count      INT := 0;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Valid session required.');
    END IF;
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, v_actor.username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Session revoked or account banned.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied.');
    END IF;

    SELECT ARRAY_AGG(id ORDER BY id) INTO v_locked_ids
    FROM (
        SELECT id
        FROM public.rymon_licenses
        WHERE status != 'BANNED'
          AND (COALESCE(devices_used, 0) > 0 OR NULLIF(TRIM(COALESCE(device_hwid, '')), '') IS NOT NULL)
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        ORDER BY id
        FOR UPDATE
    ) AS locked_candidates;

    IF COALESCE(array_length(v_locked_ids, 1), 0) = 0 THEN
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', 'No active bound hardware IDs needed resetting.');
    END IF;

    v_now := clock_timestamp();

    WITH updated_rows AS (
        UPDATE public.rymon_licenses
        SET device_hwid = '',
            devices_used = 0,
            status = CASE
                WHEN COALESCE(is_paused, false) OR status = 'PAUSED' THEN 'PAUSED'
                WHEN expires_at IS NOT NULL AND expires_at > v_now THEN 'ACTIVE'
                ELSE 'WAITING'
            END,
            updated_at = v_now
        WHERE id = ANY(v_locked_ids)
          AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now)
        RETURNING license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM updated_rows;

    v_count := COALESCE(array_length(v_keys, 1), 0);

    IF v_count > 0 THEN
        UPDATE public.rymon_streamer_controls
        SET device_hwid = '',
            devices_used = 0,
            is_online = false,
            updated_at = v_now
        WHERE license_key = ANY(v_keys);
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Global HWID Reset', 'BULK_HWID_RESET', 'Reset ' || v_count || ' bound HWID lock(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_count, 'message', 'Reset hardware ID bindings across ' || v_count || ' bound key(s).');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_reset_hwid(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_reset_hwid(TEXT, TEXT) TO anon, authenticated, service_role;

-- 5. Retention Purge: catch naturally clock-expired rows & prune reset log atomically
CREATE OR REPLACE FUNCTION public.rpc_rymon_purge_expired_keys(
    p_days_retention INT DEFAULT 60,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor        public.rymon_accounts%ROWTYPE;
    v_days         INT := GREATEST(1, COALESCE(p_days_retention, 60));
    v_now          TIMESTAMPTZ;
    v_cutoff       TIMESTAMPTZ;
    v_now_ms       BIGINT;
    v_purge_ids    BIGINT[] := ARRAY[]::BIGINT[];
    v_del_keys     INT := 0;
    v_del_ctrls    INT := 0;
    v_del_acts     INT := 0;
    v_del_sessions INT := 0;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL OR LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Root Owner (@debajoyti) access required.');
    END IF;

    v_now := clock_timestamp();
    v_cutoff := v_now - (v_days || ' days')::INTERVAL;
    v_now_ms := (EXTRACT(EPOCH FROM v_now) * 1000)::BIGINT;

    -- Lock purgeable license rows in consistent id order before deletion
    SELECT ARRAY_AGG(id ORDER BY id) INTO v_purge_ids
    FROM (
        SELECT id
        FROM public.rymon_licenses
        WHERE expires_at IS NOT NULL
          AND expires_at < v_cutoff
          AND public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_cutoff)
        ORDER BY id
        FOR UPDATE
    ) AS purge_candidates;

    IF COALESCE(array_length(v_purge_ids, 1), 0) > 0 THEN
        DELETE FROM public.rymon_licenses
        WHERE id = ANY(v_purge_ids);
        GET DIAGNOSTICS v_del_keys = ROW_COUNT;
    END IF;

    DELETE FROM public.rymon_streamer_controls c
    WHERE NOT EXISTS (SELECT 1 FROM public.rymon_licenses l WHERE l.license_key = c.license_key);
    GET DIAGNOSTICS v_del_ctrls = ROW_COUNT;

    DELETE FROM public.rymon_activities
    WHERE created_at < v_cutoff;
    GET DIAGNOSTICS v_del_acts = ROW_COUNT;

    DELETE FROM public.rymon_sessions
    WHERE expires_at <= v_now;
    GET DIAGNOSTICS v_del_sessions = ROW_COUNT;

    UPDATE public.rymon_system_config
    SET value = public.fn_rymon_prune_hwid_log(COALESCE(value, '{}'::jsonb), v_now_ms - 86400000),
        updated_at = v_now
    WHERE key = 'hwid_reset_daily_log';

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        'Retention Purge',
        'CLEANUP',
        'Purged ' || v_del_keys || ' key(s), ' || v_del_ctrls || ' control(s), ' || v_del_acts || ' log(s), ' || v_del_sessions || ' session(s)',
        v_actor.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'deleted_keys_count', v_del_keys,
        'deleted_controls_count', v_del_ctrls,
        'deleted_activities_count', v_del_acts,
        'deleted_sessions_count', v_del_sessions,
        'cutoff_timestamp', v_cutoff
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_purge_expired_keys(INT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_purge_expired_keys(INT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 6. Single Key Delete: lock FOR UPDATE and enforce Owner-only deletion of ACTIVE/PAUSED keys
CREATE OR REPLACE FUNCTION public.rpc_rymon_delete_single_key(
    p_license_key   TEXT,
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor     public.rymon_accounts%ROWTYPE;
    v_lic       public.rymon_licenses%ROWTYPE;
    v_clean_key TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_is_owner  BOOLEAN := FALSE;
    v_now       TIMESTAMPTZ;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized');
    END IF;

    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, v_actor.username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Session revoked or account banned.');
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Key not found');
    END IF;

    v_now := clock_timestamp();
    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));

    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF LOWER(COALESCE(v_lic.creator_username, '')) = 'debajoyti' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_lic.creator_username, true) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Permission Denied');
        END IF;
        IF NOT v_is_owner THEN
            IF v_lic.status != 'WAITING' AND NOT public.fn_rymon_is_expired(v_lic.status, v_lic.is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
                RETURN jsonb_build_object('success', false, 'error', 'Power restriction: Only Owners can delete an active or paused key.');
            END IF;
        END IF;
    END IF;

    DELETE FROM public.rymon_licenses WHERE id = v_lic.id;
    DELETE FROM public.rymon_streamer_controls WHERE license_key = v_lic.license_key;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Key Deleted', 'CLEANUP', 'Deleted key ' || v_lic.license_key || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_delete_single_key(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_delete_single_key(TEXT, TEXT) TO anon, authenticated, service_role;

-- 7. Single Toggle Pause Key: supports optional atomic expected state (p_expected_paused)
DROP FUNCTION IF EXISTS public.rpc_rymon_toggle_pause_key(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_rymon_toggle_pause_key(TEXT, TEXT, TEXT, BOOLEAN);
CREATE OR REPLACE FUNCTION public.rpc_rymon_toggle_pause_key(
    p_license_key     TEXT,
    p_requester       TEXT    DEFAULT 'debajoyti',
    p_session_token   TEXT    DEFAULT '',
    p_expected_paused BOOLEAN DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor           public.rymon_accounts%ROWTYPE;
    v_lic             public.rymon_licenses%ROWTYPE;
    v_clean_key       TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_creator         TEXT;
    v_curr_paused     BOOLEAN;
    v_curr_status     TEXT;
    v_curr_expires    TIMESTAMPTZ;
    v_curr_paused_at  TIMESTAMPTZ;
    v_new_paused      BOOLEAN;
    v_new_status      TEXT;
    v_new_paused_at   TIMESTAMPTZ;
    v_new_expires_at  TIMESTAMPTZ;
    v_frozen_interval INTERVAL;
    v_now             TIMESTAMPTZ;
    v_from_controls   BOOLEAN := FALSE;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_requester);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    SELECT * INTO v_lic
    FROM public.rymon_licenses
    WHERE UPPER(license_key) = v_clean_key
    FOR UPDATE;

    IF FOUND THEN
        v_creator := v_lic.creator_username;
        v_curr_paused := COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED';
        v_curr_status := v_lic.status;
        v_curr_expires := v_lic.expires_at;
        v_curr_paused_at := v_lic.paused_at;
    ELSE
        SELECT creator, is_paused, CASE WHEN is_active THEN 'ACTIVE' ELSE 'BANNED' END, expires_at, paused_at
        INTO v_creator, v_curr_paused, v_curr_status, v_curr_expires, v_curr_paused_at
        FROM public.rymon_streamer_controls
        WHERE UPPER(license_key) = v_clean_key
        FOR UPDATE;
        v_from_controls := FOUND;
    END IF;

    IF v_creator IS NULL THEN
        RETURN jsonb_build_object('success', false, 'message', 'License key ' || v_clean_key || ' not found.');
    END IF;

    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF LOWER(v_creator) = 'debajoyti' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_creator, true) THEN
            RETURN jsonb_build_object('success', false, 'message', 'Permission Denied: Key is protected or outside your downline.');
        END IF;
    END IF;

    IF v_curr_status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'message', 'Cannot pause or resume a BANNED key.');
    END IF;

    v_now := clock_timestamp();
    IF public.fn_rymon_is_expired(v_curr_status, v_curr_paused, v_curr_paused_at, v_curr_expires, v_now) THEN
        RETURN jsonb_build_object('success', false, 'message', 'Cannot pause or resume an EXPIRED key.');
    END IF;

    IF p_expected_paused IS NOT NULL THEN
        IF p_expected_paused AND (v_curr_status = 'WAITING' OR v_curr_expires IS NULL) THEN
            RETURN jsonb_build_object('success', false, 'message', 'Cannot pause an unused WAITING key until activated.');
        END IF;
        IF v_curr_paused = p_expected_paused THEN
            RETURN jsonb_build_object(
                'success', true,
                'unchanged', true,
                'is_paused', v_curr_paused,
                'status', v_curr_status,
                'new_expires_at', v_curr_expires,
                'paused_at', v_curr_paused_at,
                'message', CASE WHEN v_curr_paused THEN '❄️ Key ' || v_clean_key || ' is already PAUSED.' ELSE '▶️ Key ' || v_clean_key || ' is already active.' END
            );
        END IF;
    END IF;

    v_new_paused := COALESCE(p_expected_paused, NOT COALESCE(v_curr_paused, false));
    IF v_new_paused THEN
        v_new_paused_at := v_now;
        v_new_expires_at := v_curr_expires;
        v_new_status := 'PAUSED';
    ELSE
        v_new_paused_at := NULL;
        v_frozen_interval := CASE WHEN v_curr_paused_at IS NOT NULL THEN GREATEST(INTERVAL '0', v_now - v_curr_paused_at) ELSE INTERVAL '0' END;
        IF v_curr_expires IS NOT NULL THEN
            v_new_expires_at := LEAST(v_curr_expires + v_frozen_interval, v_now + INTERVAL '365 days');
            v_new_status := CASE WHEN v_new_expires_at <= v_now THEN 'EXPIRED' ELSE 'ACTIVE' END;
        ELSE
            v_new_expires_at := NULL;
            v_new_status := 'WAITING';
        END IF;
    END IF;

    IF NOT v_from_controls THEN
        UPDATE public.rymon_licenses
        SET is_paused = v_new_paused,
            paused_at = v_new_paused_at,
            expires_at = v_new_expires_at,
            status = v_new_status,
            updated_at = v_now
        WHERE id = v_lic.id;
    END IF;

    UPDATE public.rymon_streamer_controls
    SET is_paused = v_new_paused,
        paused_at = v_new_paused_at,
        expires_at = v_new_expires_at,
        is_active = (v_new_status != 'EXPIRED'),
        is_online = CASE WHEN v_new_paused OR v_new_status = 'EXPIRED' THEN false ELSE is_online END,
        updated_at = v_now
    WHERE UPPER(license_key) = v_clean_key;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (CASE WHEN v_new_paused THEN 'Key Paused' ELSE 'Key Resumed' END, 'MODERATION', v_clean_key || ' -> ' || v_new_status || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object(
        'success', true,
        'is_paused', v_new_paused,
        'status', v_new_status,
        'new_expires_at', v_new_expires_at,
        'paused_at', v_new_paused_at,
        'message', CASE WHEN v_new_paused THEN '❄️ Key ' || v_clean_key || ' PAUSED — Countdown timer frozen.' ELSE '▶️ Key ' || v_clean_key || ' RESUMED!' END
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_toggle_pause_key(TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_toggle_pause_key(TEXT, TEXT, TEXT, BOOLEAN) TO anon, authenticated, service_role;

COMMIT;
