-- ==============================================================================
-- KEY CALCULATION INTEGRITY, PAUSED-TIMER PRESERVATION & HOT-PATH HARDENING
-- Target Project: zvjqpigduyvczidzafus
-- Fixes:
--   1. Preserve frozen remaining time (expires_at - paused_at) across
--      extend, bonus time, subscription renewal, HWID resets, delete/purge,
--      DB health metrics, and web key verification.
--   2. Prevent PAUSED keys whose wall-clock expires_at passed while paused
--      from being flagged, rejected, or deleted as EXPIRED.
--   3. Fix 2 Hours plan extension math (store cumulative Hours instead of
--      turning "2 Hours + 1d" into "3 Days"), prevent bonus time from activating
--      unactivated WAITING keys, and lock + scope bulk extend to non-expired
--      ACTIVE/PAUSED/WAITING keys with row locking (no EXPIRED charge, no TOCTOU).
--   4. Fix rpc_rymon_reset_hwid (block BANNED/EXPIRED) and rpc_rymon_ban_unban
--      (restore PAUSED/WAITING/EXPIRED instead of blindly forcing ACTIVE), plus
--      rpc_rymon_generate_key empty-after-strip custom prefix fallback.
--   5. Harden rpc_rymon_verify_license & rpc_rymon_check_status:
--      - Defer legacy license repair INSERT until after maintenance/policy checks
--        and guard against disappearing streamer_control rows;
--      - Map blank-app UNIVERSAL legacy keys to 'Free Fire MAX' for maintenance;
--      - Evaluate expiry & activation timestamps with clock_timestamp() after lock.
-- ==============================================================================

BEGIN;

-- Helper 1: Consistent server-side expiry classification honoring paused freeze state.
CREATE OR REPLACE FUNCTION public.fn_rymon_is_expired(
    p_status     TEXT,
    p_is_paused  BOOLEAN,
    p_paused_at  TIMESTAMPTZ,
    p_expires_at TIMESTAMPTZ,
    p_now        TIMESTAMPTZ DEFAULT clock_timestamp()
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $function$
BEGIN
    IF UPPER(COALESCE(p_status, '')) = 'EXPIRED' THEN
        RETURN TRUE;
    END IF;
    IF UPPER(COALESCE(p_status, '')) IN ('BANNED', 'WAITING') THEN
        RETURN FALSE;
    END IF;
    IF COALESCE(p_is_paused, FALSE) OR UPPER(COALESCE(p_status, '')) = 'PAUSED' THEN
        IF p_paused_at IS NOT NULL AND p_expires_at IS NOT NULL AND p_expires_at <= p_paused_at THEN
            RETURN TRUE;
        END IF;
        RETURN FALSE;
    END IF;
    RETURN (p_expires_at IS NOT NULL AND p_expires_at <= COALESCE(p_now, clock_timestamp()));
END;
$function$;

-- Helper 2: Unit-aware cumulative plan duration arithmetic (keeps Hours accurate).
CREATE OR REPLACE FUNCTION public.fn_rymon_add_plan_days(
    p_plan_duration TEXT,
    p_days          INT
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $function$
DECLARE
    v_plan      TEXT := COALESCE(p_plan_duration, '1 Day');
    v_add_days  INT := GREATEST(1, COALESCE(p_days, 1));
    v_is_vip    BOOLEAN := (v_plan ILIKE '%VIP%');
    v_num       INT := NULLIF(SUBSTRING(v_plan FROM '([0-9]+)'), '')::INT;
    v_new_total INT;
BEGIN
    IF v_plan ILIKE '%hour%' THEN
        v_new_total := COALESCE(v_num, 2) + (v_add_days * 24);
        RETURN v_new_total || ' Hours' || CASE WHEN v_is_vip THEN ' [VIP]' ELSE '' END;
    ELSIF v_plan ILIKE '%month%' THEN
        v_new_total := (COALESCE(v_num, 1) * 30) + v_add_days;
        RETURN v_new_total || ' Days' || CASE WHEN v_is_vip THEN ' [VIP]' ELSE '' END;
    ELSIF v_plan ILIKE '%year%' THEN
        v_new_total := (COALESCE(v_num, 1) * 365) + v_add_days;
        RETURN v_new_total || ' Days' || CASE WHEN v_is_vip THEN ' [VIP]' ELSE '' END;
    ELSE
        v_new_total := COALESCE(v_num, 1) + v_add_days;
        RETURN v_new_total || CASE WHEN v_new_total = 1 THEN ' Day' ELSE ' Days' END || CASE WHEN v_is_vip THEN ' [VIP]' ELSE '' END;
    END IF;
END;
$function$;

-- 1. Key Generation: prevent empty prefix after regex sanitization (e.g. "---")
CREATE OR REPLACE FUNCTION public.rpc_rymon_generate_key(
    p_creator_username TEXT,
    p_game             TEXT DEFAULT 'Free Fire MAX',
    p_plan             TEXT DEFAULT '1 Day',
    p_custom_prefix    TEXT DEFAULT 'RYMON',
    p_devices_max      INT  DEFAULT 1,
    p_quantity         INT  DEFAULT 1,
    p_session_token    TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_creator              public.rymon_accounts%ROWTYPE;
    v_unit_cost            NUMERIC := 35;
    v_total_cost           NUMERIC := 35;
    v_devices              INT := 1;
    v_qty                  INT := 1;
    v_clean_game           TEXT;
    v_is_ff                BOOLEAN := FALSE;
    v_is_owner             BOOLEAN := FALSE;
    v_is_trial             BOOLEAN := FALSE;
    v_app_allowed_explicit BOOLEAN := FALSE;
    v_role_custom_allowed  BOOLEAN := FALSE;
    v_game_tag             TEXT := 'FF';
    v_prefix               TEXT := 'RYMON';
    v_keys                 TEXT[] := ARRAY[]::TEXT[];
    v_new_key              TEXT;
    v_b1                   TEXT;
    v_b2                   TEXT;
    v_i                    INT;
    v_last_lic             public.rymon_licenses%ROWTYPE;
    v_policy               JSONB := '{}'::jsonb;
    v_max_dev              INT := 1;
    v_max_bulk             INT := 10;
    v_new_balance          NUMERIC;
BEGIN
    v_creator := public.fn_rymon_resolve_session(p_session_token, p_creator_username);
    IF v_creator.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required to generate keys.');
    END IF;
    IF v_creator.role NOT IN ('owner', 'admin', 'reseller', 'streamer') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized role.');
    END IF;

    v_clean_game := TRIM(COALESCE(p_game, 'Free Fire MAX'));
    IF v_clean_game = '' THEN v_clean_game := 'Free Fire MAX'; END IF;
    v_is_ff := (v_clean_game ILIKE '%Free Fire%');
    v_devices := GREATEST(1, LEAST(500, COALESCE(p_devices_max, 1)));
    v_qty := GREATEST(1, LEAST(50, COALESCE(p_quantity, 1)));
    v_is_owner := (v_creator.role = 'owner' OR LOWER(v_creator.username) IN ('debajoyti', 'ryzen'));
    v_is_trial := (COALESCE(p_plan, '') ILIKE '%hour%' OR COALESCE(p_plan, '') ILIKE '%trial%');

    SELECT COALESCE(value, '{}'::jsonb) INTO v_policy
    FROM public.rymon_system_config
    WHERE key = 'sovereign_security_policy';

    IF v_is_trial AND NOT v_is_owner THEN
        IF v_creator.role = 'admin' AND COALESCE((v_policy->>'allow_admin_trial_keys')::BOOLEAN, true) = false THEN
            RETURN jsonb_build_object('success', false, 'error', 'Policy Violation: Trial (2 Hours) key generation is disabled for Admins.');
        END IF;
        IF v_creator.role = 'reseller' AND COALESCE((v_policy->>'allow_reseller_trial_keys')::BOOLEAN, false) = false THEN
            RETURN jsonb_build_object('success', false, 'error', 'Policy Violation: Trial (2 Hours) key generation is disabled for Resellers.');
        END IF;
    END IF;

    IF v_creator.role = 'admin' AND COALESCE((v_policy->>'admin_single_device_only')::BOOLEAN, false) = true AND v_devices > 1 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Strict Policy Violation: Admin device limit is locked to 1 device per key.');
    END IF;

    IF v_creator.role = 'reseller' THEN
        v_max_dev := GREATEST(1, COALESCE((v_policy->>'reseller_max_devices_limit')::INT, 1));
        v_max_bulk := GREATEST(1, COALESCE((v_policy->>'reseller_max_bulk_limit')::INT, 10));
        IF v_devices > v_max_dev THEN
            RETURN jsonb_build_object('success', false, 'error', 'Strict Policy Violation: Reseller device limit is capped at ' || v_max_dev || ' device(s) per key.');
        END IF;
        IF v_qty > v_max_bulk THEN
            RETURN jsonb_build_object('success', false, 'error', 'Strict Policy Violation: Reseller batch limit is capped at ' || v_max_bulk || ' keys per generation.');
        END IF;
    END IF;

    IF NOT v_is_ff AND NOT v_is_owner THEN
        IF jsonb_typeof(v_creator.permissions->'allowed_apps') = 'array' THEN
            SELECT EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(v_creator.permissions->'allowed_apps') AS app_name
                WHERE LOWER(TRIM(app_name)) = LOWER(v_clean_game)
            ) INTO v_app_allowed_explicit;
        END IF;

        v_role_custom_allowed := CASE
            WHEN v_creator.role = 'admin' THEN COALESCE((v_policy->>'allow_admin_custom_apps')::BOOLEAN, true)
            WHEN v_creator.role = 'reseller' THEN COALESCE((v_policy->>'allow_reseller_custom_apps')::BOOLEAN, false)
            ELSE false
        END;

        IF NOT v_app_allowed_explicit
           AND COALESCE((v_creator.permissions->>'allow_custom_apps')::BOOLEAN, false) = false
           AND NOT v_role_custom_allowed THEN
            RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Custom App key generation is disabled for your account/role.');
        END IF;
    END IF;

    IF v_is_owner THEN
        v_unit_cost := 0;
        v_total_cost := 0;
        v_new_balance := v_creator.balance;
    ELSE
        v_unit_cost := public.fn_rymon_get_key_unit_cost(v_creator.username, p_plan, NULL);
        v_total_cost := (v_unit_cost * v_devices) * v_qty;

        UPDATE public.rymon_accounts
        SET balance = balance - v_total_cost, updated_at = now()
        WHERE id = v_creator.id AND balance >= v_total_cost
        RETURNING balance INTO v_new_balance;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Insufficient balance! ' || v_qty || ' key(s) require ₹' || v_total_cost || ', but your balance is ₹' || v_creator.balance
            );
        END IF;
        v_creator.balance := v_new_balance;
    END IF;

    IF v_is_ff THEN
        v_game_tag := 'FF';
    ELSE
        v_game_tag := UPPER(SUBSTRING(REGEXP_REPLACE(v_clean_game, '[^a-zA-Z0-9]', '', 'g') FROM 1 FOR 2));
        IF LENGTH(v_game_tag) < 2 THEN v_game_tag := 'APP'; END IF;
    END IF;

    v_prefix := COALESCE(NULLIF(UPPER(REGEXP_REPLACE(TRIM(COALESCE(p_custom_prefix, '')), '[^A-Za-z0-9]', '', 'g')), ''), 'RYMON');

    FOR v_i IN 1..v_qty LOOP
        v_b1 := UPPER(SUBSTRING(encode(extensions.gen_random_bytes(3), 'hex') FROM 1 FOR 4));
        v_b2 := UPPER(SUBSTRING(encode(extensions.gen_random_bytes(3), 'hex') FROM 1 FOR 4));
        v_new_key := v_prefix || '-' || v_game_tag || '-' || v_b1 || '-' || v_b2;
        v_keys := array_append(v_keys, v_new_key);

        INSERT INTO public.rymon_licenses (
            license_key, game, plan_duration, creator_username,
            devices_used, devices_max, status, expires_at
        ) VALUES (
            v_new_key, v_clean_game, p_plan, v_creator.username,
            0, v_devices, 'WAITING', NULL
        ) RETURNING * INTO v_last_lic;

        IF v_is_ff AND (p_plan ILIKE '%VIP%' OR v_creator.role IN ('owner', 'admin', 'streamer')) THEN
            INSERT INTO public.rymon_streamer_controls (
                license_key, streamer_name, game_name, is_active, is_online,
                plan_duration, creator, devices_max, devices_used,
                aim_silent, hit_rate, esp_box, esp_skeleton, theme_color_index,
                expires_at
            ) VALUES (
                v_new_key, 'VIP Streamer', 'Free Fire MAX', true, false,
                p_plan, v_creator.username, v_devices, 0,
                false, 80, true, true, 0,
                NULL
            ) ON CONFLICT (license_key) DO NOTHING;
        END IF;
    END LOOP;

    INSERT INTO public.rymon_activities (
        title, event_type, game, details, actor_username, status
    ) VALUES (
        'Key Generated: ' || v_keys[1] || CASE WHEN v_qty > 1 THEN ' (+' || (v_qty - 1) || ' more)' ELSE '' END,
        'KEY_GENERATED',
        v_clean_game,
        v_qty || 'x ' || p_plan || ' • ' || v_devices || ' Device(s) • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_total_cost END,
        v_creator.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'key', v_keys[1],
        'keys', v_keys,
        'game', v_clean_game,
        'plan', p_plan,
        'total_cost', v_total_cost,
        'license', row_to_json(v_last_lic),
        'remaining_balance', v_creator.balance
    );
END;
$function$;

-- 2. Single Key Extend: row lock + paused freeze preservation + unit-aware plan duration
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
    v_actor       public.rymon_accounts%ROWTYPE;
    v_lic         public.rymon_licenses%ROWTYPE;
    v_clean_key   TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_now         TIMESTAMPTZ;
    v_new_exp     TIMESTAMPTZ;
    v_frozen_rem  INTERVAL;
    v_cost        NUMERIC := 0;
    v_devices     INT := 1;
    v_unit_cost   NUMERIC := 0;
    v_is_owner    BOOLEAN := FALSE;
    v_days        INT := GREATEST(1, LEAST(30, COALESCE(p_days, 1)));
    v_max_exp     TIMESTAMPTZ;
    v_new_plan    TEXT;
    v_is_vip      BOOLEAN := FALSE;
    v_is_paused   BOOLEAN := FALSE;
    v_new_bal     NUMERIC;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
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
    v_is_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');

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

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Key Extended', 'KEY_EXTEND', 'Extended ' || v_lic.license_key || ' by +' || v_days || 'd • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_cost END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'new_expires_at', v_new_exp, 'remaining_balance', v_actor.balance, 'cost', v_cost, 'plan_duration', v_new_plan);
END;
$function$;

-- 3. Bulk Extend Keys: skip EXPIRED/BANNED, lock rows FOR UPDATE (no TOCTOU), preserve pause freeze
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
    v_now         TIMESTAMPTZ := clock_timestamp();
    v_max_exp     TIMESTAMPTZ := v_now + INTERVAL '365 days';
    v_new_exp     TIMESTAMPTZ;
    v_frozen_rem  INTERVAL;
    v_new_plan    TEXT;
    v_is_vip      BOOLEAN := FALSE;
    v_is_paused   BOOLEAN := FALSE;
    v_new_bal     NUMERIC;
    v_filter      TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_target_ids  BIGINT[] := ARRAY[]::BIGINT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Valid session required.');
    END IF;
    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));

    -- Acquire FOR UPDATE row locks in deterministic ID order before computing cost
    FOR v_lic IN
        SELECT id, license_key, creator_username, devices_max, plan_duration, expires_at, is_paused, paused_at, status
        FROM public.rymon_licenses
        WHERE status IN ('ACTIVE', 'PAUSED', 'WAITING')
          AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now)
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        ORDER BY id
        FOR UPDATE
    LOOP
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
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', 'No active, paused, or waiting keys found to extend.');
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
    VALUES ('Bulk Key Extend (' || v_count || ' keys • +' || v_days || 'd)', 'KEY_EXTEND', 'Bulk extended ' || v_count || ' key(s) by +' || v_days || 'd • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_total_cost END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_count, 'total_cost', v_total_cost, 'remaining_balance', v_actor.balance, 'message', 'Successfully extended ' || v_count || ' key(s) by +' || v_days || ' days.');
END;
$function$;

-- 4. Toggle Pause Key: lock row FOR UPDATE, reject expired, compute EXPIRED vs ACTIVE/WAITING on resume
CREATE OR REPLACE FUNCTION public.rpc_rymon_toggle_pause_key(
    p_license_key   TEXT,
    p_requester     TEXT DEFAULT 'debajoyti',
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor          public.rymon_accounts%ROWTYPE;
    v_lic            public.rymon_licenses%ROWTYPE;
    v_clean_key      TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_creator        TEXT;
    v_curr_paused    BOOLEAN;
    v_curr_status    TEXT;
    v_curr_expires   TIMESTAMPTZ;
    v_curr_paused_at TIMESTAMPTZ;
    v_new_paused     BOOLEAN;
    v_new_status     TEXT;
    v_new_paused_at  TIMESTAMPTZ;
    v_new_expires_at TIMESTAMPTZ;
    v_frozen_interval INTERVAL;
    v_now            TIMESTAMPTZ := clock_timestamp();
    v_from_controls  BOOLEAN := FALSE;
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

    IF public.fn_rymon_is_expired(v_curr_status, v_curr_paused, v_curr_paused_at, v_curr_expires, v_now) THEN
        RETURN jsonb_build_object('success', false, 'message', 'Cannot pause or resume an EXPIRED key.');
    END IF;

    v_new_paused := NOT COALESCE(v_curr_paused, false);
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
        'success', true, 'is_paused', v_new_paused, 'status', v_new_status, 'new_expires_at', v_new_expires_at,
        'paused_at', v_new_paused_at,
        'message', CASE WHEN v_new_paused THEN '❄️ Key ' || v_clean_key || ' PAUSED — Countdown timer frozen.' ELSE '▶️ Key ' || v_clean_key || ' RESUMED!' END
    );
END;
$function$;

-- 5. Bulk Pause/Resume Keys: only toggle eligible keys, check expiry cleanly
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
    v_actor    public.rymon_accounts%ROWTYPE;
    v_filter   TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_now      TIMESTAMPTZ := clock_timestamp();
    v_affected INT := 0;
    v_keys     TEXT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin', 'reseller') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied.');
    END IF;

    WITH updated_rows AS (
        UPDATE public.rymon_licenses
        SET is_paused = p_pause_state,
            paused_at = CASE WHEN p_pause_state THEN COALESCE(paused_at, v_now) ELSE NULL END,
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
        WHERE status != 'BANNED'
          AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now)
          AND (
              (p_pause_state AND NOT (COALESCE(is_paused, false) OR status = 'PAUSED'))
              OR (NOT p_pause_state AND (COALESCE(is_paused, false) OR status = 'PAUSED'))
          )
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        RETURNING license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM updated_rows;

    v_affected := COALESCE(array_length(v_keys, 1), 0);

    IF v_affected > 0 THEN
        UPDATE public.rymon_streamer_controls c
        SET is_paused = l.is_paused,
            paused_at = l.paused_at,
            expires_at = l.expires_at,
            is_active = (l.status != 'EXPIRED'),
            is_online = CASE WHEN l.is_paused OR l.status = 'EXPIRED' THEN false ELSE c.is_online END,
            updated_at = v_now
        FROM public.rymon_licenses l
        WHERE c.license_key = l.license_key
          AND l.license_key = ANY(v_keys);
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Bulk ' || CASE WHEN p_pause_state THEN 'Pause' ELSE 'Resume' END, 'MODERATION', 'Updated ' || v_affected || ' key(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_affected, 'message', CASE WHEN p_pause_state THEN 'Paused ' || v_affected || ' keys.' ELSE 'Resumed ' || v_affected || ' keys.' END);
END;
$function$;

-- 6. Grant Bonus Time: preserve pause freeze, reject WAITING/BANNED, allow >= 0.5 hrs
CREATE OR REPLACE FUNCTION public.rpc_rymon_grant_bonus_time(
    p_license_key    TEXT,
    p_bonus_hours    NUMERIC,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor      public.rymon_accounts%ROWTYPE;
    v_lic        public.rymon_licenses%ROWTYPE;
    v_clean_key  TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_now        TIMESTAMPTZ := clock_timestamp();
    v_bonus      INTERVAL;
    v_frozen_rem INTERVAL;
    v_new_exp    TIMESTAMPTZ;
    v_new_status TEXT;
    v_is_paused  BOOLEAN := FALSE;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized.');
    END IF;
    IF p_bonus_hours IS NULL OR p_bonus_hours < 0.5 OR p_bonus_hours > 2160 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Bonus hours must be between 0.5 and 2160.');
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('success', false, 'message', 'License key not found.'); END IF;
    IF v_lic.status = 'BANNED' THEN RETURN jsonb_build_object('success', false, 'message', 'Cannot grant bonus time to a BANNED key.'); END IF;
    IF v_lic.status = 'WAITING' OR v_lic.expires_at IS NULL THEN
        RETURN jsonb_build_object('success', false, 'message', 'Cannot grant bonus hours to an unactivated WAITING key. Use Extend Days instead.');
    END IF;

    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF LOWER(COALESCE(v_lic.creator_username, '')) = 'debajoyti' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_lic.creator_username, true) THEN
            RETURN jsonb_build_object('success', false, 'message', 'Permission Denied: Key is outside your downline.');
        END IF;
    END IF;

    v_bonus := (p_bonus_hours || ' hours')::INTERVAL;
    v_is_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');

    IF v_is_paused THEN
        v_frozen_rem := GREATEST(INTERVAL '0', v_lic.expires_at - COALESCE(v_lic.paused_at, v_now));
        v_new_exp := LEAST(v_now + v_frozen_rem + v_bonus, v_now + INTERVAL '365 days');
        v_new_status := 'PAUSED';
        UPDATE public.rymon_licenses
        SET expires_at = v_new_exp, paused_at = v_now, is_paused = true, status = 'PAUSED', updated_at = v_now
        WHERE id = v_lic.id;
        UPDATE public.rymon_streamer_controls
        SET expires_at = v_new_exp, paused_at = v_now, is_paused = true, is_active = true, updated_at = v_now
        WHERE license_key = v_lic.license_key;
    ELSE
        v_new_exp := LEAST(GREATEST(v_lic.expires_at, v_now) + v_bonus, v_now + INTERVAL '365 days');
        v_new_status := 'ACTIVE';
        UPDATE public.rymon_licenses
        SET expires_at = v_new_exp, status = 'ACTIVE', updated_at = v_now
        WHERE id = v_lic.id;
        UPDATE public.rymon_streamer_controls
        SET expires_at = v_new_exp, is_active = true, updated_at = v_now
        WHERE license_key = v_lic.license_key;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Bonus Time Granted', 'KEY_EXTEND', 'Added +' || p_bonus_hours || 'h to ' || v_lic.license_key || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'new_expires_at', v_new_exp, 'status', v_new_status, 'message', '🎁 Granted +' || p_bonus_hours || ' hrs bonus time!');
END;
$function$;

-- 7. Bulk Grant Bonus Time: only live ACTIVE & PAUSED keys (never resurrect EXPIRED or activate WAITING), preserve pause freeze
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
    v_actor  public.rymon_accounts%ROWTYPE;
    v_filter TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_now    TIMESTAMPTZ := clock_timestamp();
    v_bonus  INTERVAL;
    v_count  INT := 0;
    v_keys   TEXT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized.');
    END IF;
    IF p_bonus_hours IS NULL OR p_bonus_hours < 0.5 OR p_bonus_hours > 2160 THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Bonus hours must be between 0.5 and 2160.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin', 'reseller') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied.');
    END IF;

    v_bonus := (p_bonus_hours || ' hours')::INTERVAL;

    WITH updated_rows AS (
        UPDATE public.rymon_licenses
        SET expires_at = CASE
                WHEN COALESCE(is_paused, false) OR status = 'PAUSED' THEN
                    LEAST(v_now + GREATEST(INTERVAL '0', expires_at - COALESCE(paused_at, v_now)) + v_bonus, v_now + INTERVAL '365 days')
                ELSE
                    LEAST(GREATEST(expires_at, v_now) + v_bonus, v_now + INTERVAL '365 days')
            END,
            paused_at = CASE
                WHEN COALESCE(is_paused, false) OR status = 'PAUSED' THEN v_now
                ELSE NULL
            END,
            status = CASE
                WHEN COALESCE(is_paused, false) OR status = 'PAUSED' THEN 'PAUSED'
                ELSE 'ACTIVE'
            END,
            updated_at = v_now
        WHERE status IN ('ACTIVE', 'PAUSED')
          AND expires_at IS NOT NULL
          AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now)
          AND (v_filter IS NULL OR LOWER(creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, creator_username, true))
          )
        RETURNING license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM updated_rows;

    v_count := COALESCE(array_length(v_keys, 1), 0);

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
    VALUES ('Bulk Bonus Time', 'KEY_EXTEND', 'Granted +' || p_bonus_hours || 'h bonus to ' || v_count || ' key(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_count, 'message', '🎁 Granted +' || p_bonus_hours || ' hrs bonus to ' || v_count || ' active/paused key(s)!');
END;
$function$;

-- 8. Subscription Renewal: preserve frozen pause interval when unpausing reseller keys
CREATE OR REPLACE FUNCTION public.rpc_rymon_renew_subscription(
    p_target_username TEXT,
    p_days            INT,
    p_actor_username  TEXT    DEFAULT 'debajoyti',
    p_fee             NUMERIC DEFAULT 0,
    p_session_token   TEXT    DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor    public.rymon_accounts%ROWTYPE;
    v_target   public.rymon_accounts%ROWTYPE;
    v_now      TIMESTAMPTZ := clock_timestamp();
    v_new_exp  TIMESTAMPTZ;
    v_is_owner BOOLEAN := FALSE;
    v_days     INT := CASE WHEN p_days = 60 THEN 60 ELSE 30 END;
    v_fee      NUMERIC := 0;
    v_policy   JSONB := '{}'::jsonb;
    v_new_bal  NUMERIC;
    v_unpaused_keys TEXT[];
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied.');
    END IF;

    SELECT * INTO v_target FROM public.rymon_accounts WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_target_username, ''))) FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Target user not found');
    END IF;
    IF LOWER(v_target.username) = 'debajoyti' OR v_target.role = 'owner' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Owner account does not use a reseller subscription.');
    END IF;

    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));
    IF LOWER(v_actor.username) != 'debajoyti' AND NOT public.fn_rymon_is_in_downline(v_actor.username, v_target.username, false) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Power restriction: @' || v_target.username || ' is outside your downline.');
    END IF;

    IF NOT v_is_owner THEN
        SELECT value INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
        v_fee := GREATEST(0, COALESCE(
            CASE WHEN v_days = 60 THEN (v_policy->>'admin_sub_renew_fee_60d')::NUMERIC ELSE (v_policy->>'admin_sub_renew_fee_30d')::NUMERIC END,
            0
        ));
        IF v_fee > 0 THEN
            UPDATE public.rymon_accounts
            SET balance = balance - v_fee, updated_at = v_now
            WHERE id = v_actor.id AND balance >= v_fee
            RETURNING balance INTO v_new_bal;
            IF NOT FOUND THEN
                RETURN jsonb_build_object('success', false, 'error', 'Insufficient wallet balance! Renewing subscription costs ₹' || v_fee || ', but your balance is ₹' || v_actor.balance);
            END IF;
            v_actor.balance := v_new_bal;
        END IF;
    END IF;

    v_new_exp := LEAST(v_now + INTERVAL '60 days', GREATEST(v_now, COALESCE(v_target.expires_at, v_now)) + (v_days || ' days')::INTERVAL);
    UPDATE public.rymon_accounts
    SET expires_at = v_new_exp, status = 'ACTIVE', updated_at = v_now
    WHERE id = v_target.id;

    WITH unpaused AS (
        UPDATE public.rymon_licenses
        SET is_paused = false,
            paused_at = NULL,
            expires_at = CASE
                WHEN expires_at IS NULL THEN NULL
                ELSE LEAST(expires_at + GREATEST(INTERVAL '0', v_now - COALESCE(paused_at, v_now)), v_now + INTERVAL '365 days')
            END,
            status = CASE
                WHEN expires_at IS NULL THEN 'WAITING'
                WHEN LEAST(expires_at + GREATEST(INTERVAL '0', v_now - COALESCE(paused_at, v_now)), v_now + INTERVAL '365 days') <= v_now THEN 'EXPIRED'
                ELSE 'ACTIVE'
            END,
            updated_at = v_now
        WHERE LOWER(creator_username) = LOWER(v_target.username)
          AND (COALESCE(is_paused, false) = true OR status = 'PAUSED')
        RETURNING license_key
    )
    SELECT array_agg(license_key) INTO v_unpaused_keys FROM unpaused;

    IF COALESCE(array_length(v_unpaused_keys, 1), 0) > 0 THEN
        UPDATE public.rymon_streamer_controls c
        SET is_paused = l.is_paused,
            paused_at = l.paused_at,
            expires_at = l.expires_at,
            is_active = (l.status != 'EXPIRED'),
            updated_at = v_now
        FROM public.rymon_licenses l
        WHERE c.license_key = l.license_key
          AND l.license_key = ANY(v_unpaused_keys);
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Subscription Renewed', 'MODERATION', 'Renewed @' || v_target.username || ' for ' || v_days || ' days • Fee: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_fee END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'expires_at', v_new_exp, 'remaining_balance', v_actor.balance);
END;
$function$;

-- 9. Ban / Unban: restore actual status (PAUSED/WAITING/EXPIRED/ACTIVE) instead of always ACTIVE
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
    v_actor      public.rymon_accounts%ROWTYPE;
    v_target_acc public.rymon_accounts%ROWTYPE;
    v_lic        public.rymon_licenses%ROWTYPE;
    v_status     TEXT := CASE WHEN LOWER(COALESCE(p_action, '')) = 'ban' THEN 'BANNED' ELSE 'ACTIVE' END;
    v_clean_target TEXT := TRIM(COALESCE(p_target, ''));
    v_now        TIMESTAMPTZ := clock_timestamp();
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    IF LOWER(COALESCE(p_type, '')) = 'user' THEN
        IF v_actor.role NOT IN ('owner', 'admin') THEN
            RETURN jsonb_build_object('success', false, 'message', 'Permission Denied.');
        END IF;
        SELECT * INTO v_target_acc FROM public.rymon_accounts WHERE LOWER(username) = LOWER(v_clean_target) LIMIT 1;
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

        IF v_status != 'BANNED' THEN
            v_status := CASE
                WHEN COALESCE(v_lic.is_paused, false) THEN 'PAUSED'
                WHEN v_lic.expires_at IS NULL THEN 'WAITING'
                WHEN v_lic.expires_at <= v_now THEN 'EXPIRED'
                ELSE 'ACTIVE'
            END;
        END IF;

        UPDATE public.rymon_licenses SET status = v_status, updated_at = v_now WHERE id = v_lic.id;
        UPDATE public.rymon_streamer_controls
        SET is_active = (v_status NOT IN ('BANNED', 'EXPIRED')),
            is_online = false,
            updated_at = v_now
        WHERE license_key = v_lic.license_key;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Status Change (' || UPPER(p_action) || ')', 'MODERATION', p_type || ' ' || v_clean_target || ' marked as ' || v_status || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'status', v_status, 'message', v_clean_target || ' has been ' || v_status || '.');
END;
$function$;

-- 10. Reset HWID (Admin/Reseller/Owner): block BANNED & EXPIRED keys
CREATE OR REPLACE FUNCTION public.rpc_rymon_reset_hwid(
    p_license_key    TEXT,
    p_actor_username TEXT DEFAULT 'rymon',
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor       public.rymon_accounts%ROWTYPE;
    v_lic         public.rymon_licenses%ROWTYPE;
    v_clean_key   TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_next_status TEXT;
    v_policy      JSONB := '{}'::jsonb;
    v_log_map     JSONB := '{}'::jsonb;
    v_daily_limit INT := 2;
    v_now         TIMESTAMPTZ := clock_timestamp();
    v_now_ms      BIGINT := (EXTRACT(EPOCH FROM v_now) * 1000)::BIGINT;
    v_recent      BIGINT[];
    v_remaining   INT := NULL;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'message', 'License key not found.');
    END IF;
    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'message', 'Cannot reset HWID of a BANNED key.');
    END IF;
    IF public.fn_rymon_is_expired(v_lic.status, v_lic.is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
        RETURN jsonb_build_object('success', false, 'message', 'Cannot reset HWID of an EXPIRED key.');
    END IF;

    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF LOWER(COALESCE(v_lic.creator_username, '')) = 'debajoyti' THEN
            RETURN jsonb_build_object('success', false, 'message', 'Permission Denied: Cannot reset Root Founder keys.');
        END IF;
        IF v_actor.role = 'reseller' THEN
            IF LOWER(v_lic.creator_username) != LOWER(v_actor.username) THEN
                RETURN jsonb_build_object('success', false, 'message', 'Permission Denied: Resellers can only reset their own keys.');
            END IF;
        ELSIF NOT public.fn_rymon_is_in_downline(v_actor.username, v_lic.creator_username, true) THEN
            RETURN jsonb_build_object('success', false, 'message', 'Permission Denied: Cannot reset HWID on keys outside your downline.');
        END IF;
    END IF;

    SELECT COALESCE(value, '{}'::jsonb) INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
    SELECT COALESCE(value, '{}'::jsonb) INTO v_log_map FROM public.rymon_system_config WHERE key = 'hwid_reset_daily_log';
    v_log_map := public.fn_rymon_prune_hwid_log(v_log_map, v_now_ms - 86400000);
    v_daily_limit := GREATEST(0, COALESCE((v_policy->>'reseller_hwid_limit_per_day')::INT, 2));

    IF v_actor.role = 'reseller' AND v_daily_limit > 0 AND v_daily_limit < 999 THEN
        v_recent := ARRAY(
            SELECT val::BIGINT FROM jsonb_array_elements_text(COALESCE(v_log_map->v_clean_key, '[]'::jsonb)) AS val
            WHERE v_now_ms - val::BIGINT < 86400000
        );
        IF COALESCE(array_length(v_recent, 1), 0) >= v_daily_limit THEN
            RETURN jsonb_build_object('success', false, 'remaining_resets', 0, 'message', 'Anti-Sharing Limit reached (' || v_daily_limit || '/' || v_daily_limit || ' today). Contact Owner/Admin for override.');
        END IF;
        v_recent := array_append(v_recent, v_now_ms);
        v_log_map := jsonb_set(v_log_map, ARRAY[v_clean_key], to_jsonb(v_recent), true);
        v_remaining := GREATEST(0, v_daily_limit - array_length(v_recent, 1));
    ELSIF v_actor.role IN ('owner', 'admin') OR v_daily_limit = 0 OR v_daily_limit >= 999 THEN
        v_log_map := v_log_map - v_clean_key;
    END IF;

    INSERT INTO public.rymon_system_config (key, value, updated_at)
    VALUES ('hwid_reset_daily_log', v_log_map, v_now)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;

    v_next_status := CASE
        WHEN COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN 'PAUSED'
        WHEN v_lic.expires_at IS NOT NULL AND v_lic.expires_at > v_now THEN 'ACTIVE'
        ELSE 'WAITING'
    END;

    UPDATE public.rymon_licenses
    SET device_hwid = '', devices_used = 0, status = v_next_status, updated_at = v_now
    WHERE id = v_lic.id;

    UPDATE public.rymon_streamer_controls
    SET device_hwid = '', devices_used = 0, is_online = false, updated_at = v_now
    WHERE license_key = v_lic.license_key;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('HWID Reset', 'HWID_RESET', 'Device binding cleared for ' || v_lic.license_key || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'remaining_resets', v_remaining, 'message', 'HWID successfully reset.');
END;
$function$;

-- 11. Client Self-Service HWID Reset: allow PAUSED keys with frozen remaining credit
CREATE OR REPLACE FUNCTION public.rpc_rymon_self_reset_hwid(
    p_license_key   TEXT,
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_clean_key   TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_lic         public.rymon_licenses%ROWTYPE;
    v_actor       public.rymon_accounts%ROWTYPE;
    v_is_override BOOLEAN := false;
    v_policy      JSONB := '{}'::jsonb;
    v_log_map     JSONB := '{}'::jsonb;
    v_allow_client BOOLEAN := true;
    v_daily_limit INT := 1;
    v_now         TIMESTAMPTZ := clock_timestamp();
    v_now_ms      BIGINT := (EXTRACT(EPOCH FROM v_now) * 1000)::BIGINT;
    v_recent      BIGINT[];
    v_used        INT := 0;
    v_remaining   INT := 0;
    v_next_status TEXT;
BEGIN
    IF v_clean_key = '' THEN
        RETURN jsonb_build_object('success', false, 'message', 'Please enter a valid license key.');
    END IF;

    SELECT value INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
    v_allow_client := COALESCE((v_policy->>'allow_client_self_reset')::BOOLEAN, true);
    v_daily_limit := GREATEST(1, COALESCE((v_policy->>'client_hwid_limit_per_day')::INT, 1));

    IF auth.role() = 'service_role' THEN
        v_is_override := true;
    ELSIF TRIM(COALESCE(p_session_token, '')) != '' THEN
        v_actor := public.fn_rymon_resolve_session(p_session_token, '');
        IF v_actor.id IS NOT NULL AND v_actor.role = 'owner' THEN
            v_is_override := true;
        END IF;
    END IF;

    IF NOT v_is_override AND (NOT v_allow_client OR COALESCE((v_policy->>'client_hwid_limit_per_day')::INT, 1) <= 0) THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', 0, 'message', 'Client self-service HWID resets are disabled by the owner. Please contact your seller.');
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' not found.');
    END IF;
    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', v_daily_limit, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' is BANNED and cannot be reset.');
    END IF;
    IF public.fn_rymon_is_expired(v_lic.status, v_lic.is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', v_daily_limit, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' has EXPIRED.');
    END IF;

    SELECT COALESCE(value, '{}'::jsonb) INTO v_log_map FROM public.rymon_system_config WHERE key = 'hwid_reset_daily_log';
    v_log_map := public.fn_rymon_prune_hwid_log(v_log_map, v_now_ms - 86400000);
    v_recent := ARRAY(
        SELECT val::BIGINT FROM jsonb_array_elements_text(COALESCE(v_log_map->v_lic.license_key, '[]'::jsonb)) AS val
        WHERE v_now_ms - val::BIGINT < 86400000
    );

    IF NOT v_is_override THEN
        IF COALESCE(array_length(v_recent, 1), 0) >= v_daily_limit THEN
            RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', v_daily_limit, 'dailyLimit', v_daily_limit, 'message', 'Daily limit reached (' || v_daily_limit || '/' || v_daily_limit || ' resets used today for ' || v_lic.license_key || ').');
        END IF;
        v_recent := array_append(v_recent, v_now_ms);
        v_log_map := jsonb_set(v_log_map, ARRAY[v_lic.license_key], to_jsonb(v_recent), true);
        v_used := array_length(v_recent, 1);
        v_remaining := GREATEST(0, v_daily_limit - v_used);
    ELSE
        v_log_map := v_log_map - v_lic.license_key;
        v_used := 0;
        v_remaining := v_daily_limit;
    END IF;

    INSERT INTO public.rymon_system_config (key, value, updated_at)
    VALUES ('hwid_reset_daily_log', v_log_map, v_now)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = v_now;

    v_next_status := CASE
        WHEN COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN 'PAUSED'
        WHEN v_lic.expires_at IS NOT NULL THEN 'ACTIVE'
        ELSE 'WAITING'
    END;

    UPDATE public.rymon_licenses
    SET device_hwid = '', devices_used = 0, status = v_next_status, updated_at = v_now
    WHERE id = v_lic.id;

    UPDATE public.rymon_streamer_controls
    SET device_hwid = '', devices_used = 0, is_online = false, updated_at = v_now
    WHERE license_key = v_lic.license_key;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        CASE WHEN v_is_override THEN 'Owner Override HWID Reset' ELSE 'Client Self-Service HWID Reset' END,
        'HWID_RESET',
        'Device HWID unbound for ' || v_lic.license_key,
        CASE WHEN v_is_override THEN COALESCE(v_actor.username, 'debajoyti') ELSE 'Customer' END,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'key', v_lic.license_key,
        'game', v_lic.game,
        'plan_duration', v_lic.plan_duration,
        'remainingResets', v_remaining,
        'usedToday', v_used,
        'dailyLimit', v_daily_limit,
        'isOverride', v_is_override,
        'message', 'HWID cleared for ' || v_lic.license_key || '!'
    );
END;
$function$;

-- 12. Delete Keys, Bulk Delete Keys & DB Health: never misclassify/delete PAUSED keys as EXPIRED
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

    WITH doomed AS (
        DELETE FROM public.rymon_licenses
        WHERE LOWER(creator_username) = v_target
          AND (
              (p_key_type = 'expired' AND public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now))
              OR (p_key_type = 'unused' AND status = 'WAITING' AND COALESCE(devices_used, 0) = 0)
              OR (p_key_type NOT IN ('expired', 'unused'))
          )
        RETURNING license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM doomed;

    v_deleted_count := COALESCE(array_length(v_keys, 1), 0);
    IF v_deleted_count > 0 THEN
        DELETE FROM public.rymon_streamer_controls WHERE license_key = ANY(v_keys);
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Keys Purged', 'CLEANUP', 'Purged ' || v_deleted_count || ' ' || p_key_type || ' keys for @' || v_target, v_actor.username, 'SUCCESS');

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
    v_actor  public.rymon_accounts%ROWTYPE;
    v_target TEXT := LOWER(TRIM(COALESCE(p_creator_username, '__all__')));
    v_is_all BOOLEAN := (v_target IN ('__all__', ''));
    v_keys   TEXT[];
    v_count  INT := 0;
    v_now    TIMESTAMPTZ := clock_timestamp();
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0);
    END IF;

    WITH doomed AS (
        DELETE FROM public.rymon_licenses l
        WHERE (v_is_all OR LOWER(l.creator_username) = v_target)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(l.creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, l.creator_username, true))
          )
          AND (
              (p_key_type = 'expired' AND public.fn_rymon_is_expired(l.status, l.is_paused, l.paused_at, l.expires_at, v_now))
              OR (p_key_type = 'unused' AND l.status = 'WAITING' AND COALESCE(l.devices_used, 0) = 0)
              OR (p_key_type = 'all')
          )
        RETURNING l.license_key
    )
    SELECT array_agg(license_key) INTO v_keys FROM doomed;

    v_count := COALESCE(array_length(v_keys, 1), 0);
    IF v_count > 0 THEN
        DELETE FROM public.rymon_streamer_controls WHERE license_key = ANY(v_keys);
        INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
        VALUES ('Keys Purged (' || UPPER(p_key_type) || ')', 'CLEANUP', 'Purged ' || v_count || ' ' || p_key_type || ' key(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');
    END IF;

    RETURN jsonb_build_object('success', true, 'count', v_count);
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_rymon_get_db_health(p_session_token TEXT DEFAULT '')
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_actor      public.rymon_accounts%ROWTYPE;
    v_db_bytes   BIGINT := 0;
    v_db_mb      NUMERIC := 0;
    v_quota_mb   CONSTANT NUMERIC := 500.0;
    v_lic_count  BIGINT := 0;
    v_exp_count  BIGINT := 0;
    v_act_count  BIGINT := 0;
    v_sess_count BIGINT := 0;
    v_acc_count  BIGINT := 0;
    v_now        TIMESTAMPTZ := clock_timestamp();
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL OR v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized');
    END IF;

    v_db_bytes := pg_database_size(current_database());
    v_db_mb := ROUND((v_db_bytes::NUMERIC / (1024.0 * 1024.0)), 2);

    SELECT COUNT(*), COUNT(*) FILTER (WHERE public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now))
    INTO v_lic_count, v_exp_count
    FROM public.rymon_licenses;

    SELECT COUNT(*) INTO v_act_count FROM public.rymon_activities;
    SELECT COUNT(*) INTO v_sess_count FROM public.rymon_sessions;
    SELECT COUNT(*) INTO v_acc_count FROM public.rymon_accounts;

    RETURN jsonb_build_object(
        'success', true,
        'db_bytes', v_db_bytes,
        'db_mb', v_db_mb,
        'quota_mb', v_quota_mb,
        'used_percent', LEAST(100, ROUND((v_db_mb / v_quota_mb) * 100.0, 2)),
        'counts', jsonb_build_object(
            'licenses', v_lic_count,
            'expired_licenses', v_exp_count,
            'activities', v_act_count,
            'sessions', v_sess_count,
            'accounts', v_acc_count
        )
    );
END;
$function$;

-- 13. Web Portal Key Verify: honor paused state & explicit EXPIRED status, return paused_at
CREATE OR REPLACE FUNCTION public.rpc_rymon_verify_web_key(p_license_key TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_clean_key TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_lic       public.rymon_licenses%ROWTYPE;
    v_lic_game  TEXT;
    v_now       TIMESTAMPTZ := clock_timestamp();
    v_is_paused BOOLEAN := FALSE;
BEGIN
    IF v_clean_key = '' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key is required.');
    END IF;
    IF v_clean_key = 'RYMON-MASTER-KEY' OR v_clean_key LIKE '%MASTER%' OR v_clean_key LIKE '%OWNER%' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Master key login is disabled. Use a valid generated license key.');
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key. Check key string or generate a new key.');
    END IF;

    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key has been banned by Administrator.');
    END IF;

    v_is_paused := (COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED');
    IF public.fn_rymon_is_expired(v_lic.status, v_is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
        RETURN jsonb_build_object(
            'valid', false,
            'error', 'License key expired' || CASE WHEN v_lic.expires_at IS NOT NULL THEN ' on ' || to_char(v_lic.expires_at, 'DD/MM/YYYY') ELSE '.' END
        );
    END IF;

    v_lic_game := TRIM(COALESCE(v_lic.game, 'Free Fire MAX'));
    IF v_lic_game = '' THEN v_lic_game := 'Free Fire MAX'; END IF;

    RETURN jsonb_build_object(
        'valid', true,
        'key', v_lic.license_key,
        'game', v_lic_game,
        'plan', v_lic.plan_duration,
        'status', CASE WHEN v_is_paused THEN 'PAUSED' ELSE v_lic.status END,
        'is_paused', v_is_paused,
        'paused_at', v_lic.paused_at,
        'device_hwid', COALESCE(v_lic.device_hwid, ''),
        'expires_at', v_lic.expires_at,
        'devices_used', v_lic.devices_used,
        'devices_max', v_lic.devices_max,
        'created_at', v_lic.created_at,
        'last_heartbeat', v_lic.last_heartbeat
    );
END;
$function$;

-- 14. Read-Only Check Status: map blank-app UNIVERSAL keys to Free Fire MAX for maintenance
CREATE OR REPLACE FUNCTION public.rpc_rymon_check_status(
    p_license_key       TEXT,
    p_hwid              TEXT    DEFAULT '',
    p_game              TEXT    DEFAULT '',
    p_edge_verified_app BOOLEAN DEFAULT false,
    p_edge_policy       JSONB   DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_clean_key         TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_clean_hwid        TEXT := TRIM(COALESCE(p_hwid, ''));
    v_norm_hwid         TEXT := public.fn_rymon_normalize_hwid(v_clean_hwid);
    v_req_game          TEXT := TRIM(COALESCE(p_game, ''));
    v_lic               public.rymon_licenses%ROWTYPE;
    v_lic_game          TEXT;
    v_effective_app     TEXT;
    v_policy            JSONB := '{}'::jsonb;
    v_gf                TEXT := '0xAD68E18';
    v_hwid_parts        TEXT[];
    v_hwid_matched      BOOLEAN := false;
    v_part              TEXT;
    v_apps              JSONB;
    v_app_elem          JSONB;
    v_app_status        TEXT;
    v_app_announcement  TEXT;
    v_cfg_map           JSONB := '{}'::jsonb;
    v_now               TIMESTAMPTZ := clock_timestamp();
BEGIN
    IF v_clean_key = '' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key cannot be empty.');
    END IF;

    IF v_clean_key = 'RYMON-MASTER-KEY' OR v_clean_key LIKE '%MASTER%' OR v_clean_key LIKE '%OWNER%' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key. Master key bypass has been permanently revoked.');
    END IF;

    IF v_clean_hwid = '' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Device HWID is required.');
    END IF;

    SELECT * INTO v_lic
    FROM public.rymon_licenses
    WHERE license_key = v_clean_key
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key not found.');
    END IF;

    v_lic_game := TRIM(COALESCE(v_lic.game, 'Free Fire MAX'));
    IF v_lic_game = '' THEN v_lic_game := 'Free Fire MAX'; END IF;
    IF v_req_game != '' THEN
        v_effective_app := v_req_game;
    ELSIF UPPER(v_lic_game) IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL') THEN
        v_effective_app := 'Free Fire MAX';
    ELSE
        v_effective_app := v_lic_game;
    END IF;

    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
    INTO v_cfg_map
    FROM public.rymon_system_config
    WHERE key IN ('registered_apps', 'sovereign_security_policy');

    v_apps := v_cfg_map->'registered_apps';
    v_policy := COALESCE(NULLIF(v_cfg_map->'sovereign_security_policy', 'null'::jsonb), '{}'::jsonb);
    IF jsonb_typeof(v_policy) != 'object' THEN
        v_policy := '{}'::jsonb;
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
            'error', 'App Mismatch! This key is only valid for "' || v_lic_game || '", not "' || v_req_game || '".'
        );
    END IF;

    IF v_lic.status = 'EXPIRED' THEN
        RETURN jsonb_build_object(
            'valid', false,
            'is_expired', true,
            'error', 'License key expired on ' || COALESCE(to_char(v_lic.expires_at, 'DD/MM/YYYY HH24:MI'), 'N/A')
        );
    END IF;

    IF v_lic.status = 'WAITING' OR v_lic.expires_at IS NULL THEN
        RETURN jsonb_build_object(
            'valid', false,
            'status', 'WAITING',
            'is_waiting', true,
            'error', 'License key has not been activated yet.'
        );
    END IF;

    IF v_lic.expires_at < v_now THEN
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
        FOREACH v_part IN ARRAY v_hwid_parts LOOP
            IF public.fn_rymon_normalize_hwid(v_part) = v_norm_hwid THEN
                v_hwid_matched := true;
                EXIT;
            END IF;
        END LOOP;

        IF NOT v_hwid_matched THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'HWID mismatch! Key is locked to another device.'
            );
        END IF;
    ELSE
        RETURN jsonb_build_object(
            'valid', false,
            'error', 'License key is not bound to this device yet.'
        );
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

-- 15. Verify License: defer legacy repair insert until after maintenance/policy checks,
--     guard missing control rows, map blank-app UNIVERSAL to Free Fire MAX, and sample clock_timestamp() post-lock.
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
        SELECT * INTO v_ctrl FROM public.rymon_streamer_controls WHERE license_key = v_clean_key FOR UPDATE;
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

    -- Sample clock_timestamp() AFTER acquiring the row lock so wait time does not mask expiration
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

    -- Materialize missing license row from locked streamer_control only after passing all pre-checks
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
        ON CONFLICT (license_key) DO UPDATE SET updated_at = v_now
        RETURNING * INTO v_lic;

        IF NOT FOUND OR v_lic.id IS NULL THEN
            RETURN jsonb_build_object('valid', false, 'error', 'License key not found. Check key string or generate a new key.');
        END IF;
    END IF;

    IF v_lic.plan_duration ILIKE '%hour%' THEN
        v_duration_interval := (COALESCE(NULLIF(SUBSTRING(v_lic.plan_duration FROM '([0-9]+)'), ''), '2') || ' hours')::INTERVAL;
    ELSIF v_lic.plan_duration ILIKE '%month%' THEN
        v_duration_interval := (COALESCE(NULLIF(SUBSTRING(v_lic.plan_duration FROM '([0-9]+)'), ''), '1') || ' months')::INTERVAL;
    ELSIF v_lic.plan_duration ILIKE '%year%' THEN
        v_duration_interval := (COALESCE(NULLIF(SUBSTRING(v_lic.plan_duration FROM '([0-9]+)'), ''), '1') || ' years')::INTERVAL;
    ELSE
        v_duration_interval := (COALESCE(NULLIF(SUBSTRING(v_lic.plan_duration FROM '([0-9]+)'), ''), '1') || ' days')::INTERVAL;
    END IF;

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

-- 16. Ensure helper grants are locked cleanly
REVOKE ALL ON FUNCTION public.fn_rymon_is_expired(TEXT, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_rymon_is_expired(TEXT, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;

REVOKE ALL ON FUNCTION public.fn_rymon_add_plan_days(TEXT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_rymon_add_plan_days(TEXT, INT) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) TO anon, authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
