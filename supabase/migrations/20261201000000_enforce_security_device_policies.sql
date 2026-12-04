-- ============================================================================
-- Migration: 20261201000000_enforce_security_device_policies.sql
-- Purpose:
--   1. Enforce `auto_pause_keys_on_reseller_expiry` dynamically via a shared
--      helper `fn_rymon_is_creator_sub_paused` inside `rpc_rymon_check_status`
--      and `rpc_rymon_verify_license`.
--   2. Enforce `allow_admin_trial_keys`, `allow_reseller_trial_keys`,
--      `admin_single_device_only`, `allow_admin_custom_apps`, and
--      `allow_reseller_custom_apps` in `rpc_rymon_generate_key` alongside
--      per-account `allowed_apps` and `allow_custom_apps` permissions.
--   3. Treat `reseller_hwid_limit_per_day` = 0 (or legacy 999) as unlimited
--      inside `rpc_rymon_reset_hwid`.
-- ============================================================================

-- 1. Shared helper for expired reseller key pause enforcement
CREATE OR REPLACE FUNCTION public.fn_rymon_is_creator_sub_paused(
    p_creator_username TEXT,
    p_policy JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_creator TEXT := LOWER(TRIM(COALESCE(p_creator_username, '')));
    v_auto_pause BOOLEAN := COALESCE((p_policy->>'auto_pause_keys_on_reseller_expiry')::BOOLEAN, true);
    v_role TEXT;
    v_exp TIMESTAMPTZ;
BEGIN
    IF NOT v_auto_pause OR v_creator = '' OR v_creator IN ('debajoyti', 'ryzen') THEN
        RETURN false;
    END IF;

    SELECT role, expires_at INTO v_role, v_exp
    FROM public.rymon_accounts
    WHERE LOWER(username) = v_creator
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN false;
    END IF;

    IF v_role = 'reseller' AND v_exp IS NOT NULL AND v_exp <= now() THEN
        RETURN true;
    END IF;

    RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_rymon_is_creator_sub_paused(TEXT, JSONB) FROM PUBLIC, anon, authenticated;

-- 2. Update rpc_rymon_check_status with single policy read & reseller auto-pause check
CREATE OR REPLACE FUNCTION public.rpc_rymon_check_status(
    p_license_key text,
    p_hwid text DEFAULT ''::text,
    p_game text DEFAULT ''::text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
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
    v_effective_app := COALESCE(NULLIF(v_req_game, ''), v_lic_game);

    SELECT value INTO v_apps
    FROM public.rymon_system_config
    WHERE key = 'registered_apps'
    LIMIT 1;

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

    IF COALESCE(v_lic.is_paused, false) THEN
        RETURN jsonb_build_object('valid', false, 'is_paused', true, 'error', 'License key is paused by administrator.');
    END IF;

    BEGIN
        SELECT COALESCE(value, '{}'::jsonb) INTO v_policy
        FROM public.rymon_system_config
        WHERE key = 'sovereign_security_policy'
        LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
        v_policy := '{}'::jsonb;
    END;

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

    IF v_lic.status = 'WAITING' OR v_lic.expires_at IS NULL THEN
        RETURN jsonb_build_object(
            'valid', false,
            'status', 'WAITING',
            'is_waiting', true,
            'error', 'License key has not been activated yet.'
        );
    END IF;

    IF v_lic.status = 'EXPIRED' OR v_lic.expires_at < now() THEN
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
        'server_now', now()
    );
END;
$function$;

-- 3. Update rpc_rymon_verify_license with single policy read & reseller auto-pause check
CREATE OR REPLACE FUNCTION public.rpc_rymon_verify_license(
    p_license_key text,
    p_hwid text DEFAULT ''::text,
    p_game text DEFAULT ''::text,
    p_secret text DEFAULT ''::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
    v_clean_key         TEXT;
    v_clean_hwid        TEXT;
    v_norm_hwid         TEXT;
    v_req_game          TEXT;
    v_clean_secret      TEXT;
    v_expected_secret   TEXT;
    v_lic               public.rymon_licenses%ROWTYPE;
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
    v_should_heartbeat  BOOLEAN := false;
BEGIN
    v_clean_key    := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_clean_hwid   := TRIM(COALESCE(p_hwid, ''));
    v_norm_hwid    := public.fn_rymon_normalize_hwid(v_clean_hwid);
    v_req_game     := TRIM(COALESCE(p_game, ''));
    v_clean_secret := TRIM(COALESCE(p_secret, ''));

    IF v_clean_key = '' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key cannot be empty.');
    END IF;

    IF v_clean_key = 'RYMON-MASTER-KEY' OR v_clean_key LIKE '%MASTER%' OR v_clean_key LIKE '%OWNER%' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key. Master key bypass has been permanently revoked.');
    END IF;

    IF v_clean_hwid = '' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Device HWID is required for license verification.');
    END IF;

    IF v_clean_secret != '' THEN
        IF v_req_game = '' THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Application name (app) is required. Keys cannot be used without specifying a target app.'
            );
        END IF;
        v_expected_secret := public.fn_rymon_expected_app_secret(v_req_game);
        IF v_expected_secret = '' OR v_clean_secret != v_expected_secret THEN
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

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE license_key = v_clean_key;
    IF NOT FOUND THEN
        IF EXISTS (SELECT 1 FROM public.rymon_streamer_controls WHERE license_key = v_clean_key) THEN
            INSERT INTO public.rymon_licenses (
                license_key, game, plan_duration, creator_username,
                devices_used, devices_max, device_hwid, status, expires_at, created_at, updated_at, is_paused
            )
            SELECT
                sc.license_key,
                COALESCE(NULLIF(sc.game_name, ''), 'Free Fire MAX'),
                COALESCE(NULLIF(sc.plan_duration, ''), '1 Day'),
                COALESCE(NULLIF(sc.creator, ''), 'debajoyti'),
                0,
                GREATEST(COALESCE(sc.devices_max, 1), 1),
                COALESCE(sc.device_hwid, ''),
                CASE WHEN sc.is_active THEN 'ACTIVE' ELSE 'BANNED' END,
                sc.expires_at,
                now(), now(), COALESCE(sc.is_paused, false)
            FROM public.rymon_streamer_controls sc
            WHERE sc.license_key = v_clean_key
            ON CONFLICT (license_key) DO UPDATE SET updated_at = now()
            RETURNING * INTO v_lic;
        ELSE
            RETURN jsonb_build_object('valid', false, 'error', 'License key not found. Check key string or generate a new key.');
        END IF;
    END IF;

    v_lic_game := TRIM(COALESCE(v_lic.game, 'Free Fire MAX'));
    IF v_lic_game = '' THEN v_lic_game := 'Free Fire MAX'; END IF;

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

    v_effective_app := COALESCE(NULLIF(v_req_game, ''), v_lic_game);

    SELECT value INTO v_apps
    FROM public.rymon_system_config
    WHERE key = 'registered_apps'
    LIMIT 1;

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

    IF COALESCE(v_lic.is_paused, false) THEN
        RETURN jsonb_build_object('valid', false, 'is_paused', true, 'error', 'License key is paused by administrator.');
    END IF;

    BEGIN
        SELECT COALESCE(value, '{}'::jsonb) INTO v_policy
        FROM public.rymon_system_config
        WHERE key = 'sovereign_security_policy'
        LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
        v_policy := '{}'::jsonb;
    END;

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
        v_calc_expiry := now() + v_duration_interval;

        UPDATE public.rymon_licenses
        SET status = 'ACTIVE',
            expires_at = v_calc_expiry,
            devices_used = 1,
            device_hwid = v_clean_hwid,
            last_heartbeat = now(),
            updated_at = now()
        WHERE id = v_lic.id;

        UPDATE public.rymon_streamer_controls
        SET is_active = true,
            is_online = true,
            expires_at = v_calc_expiry,
            device_hwid = v_clean_hwid,
            devices_used = 1,
            last_heartbeat = now(),
            updated_at = now()
        WHERE license_key = v_clean_key;

        v_lic.status := 'ACTIVE';
        v_lic.expires_at := v_calc_expiry;
        v_lic.devices_used := 1;
        v_lic.device_hwid := v_clean_hwid;
    ELSE
        IF v_lic.expires_at < now() THEN
            IF v_lic.status != 'EXPIRED' THEN
                UPDATE public.rymon_licenses SET status = 'EXPIRED', updated_at = now() WHERE id = v_lic.id;
                UPDATE public.rymon_streamer_controls SET is_active = false, is_online = false, updated_at = now() WHERE license_key = v_clean_key;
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
                        last_heartbeat = now(),
                        updated_at = now()
                    WHERE id = v_lic.id;

                    UPDATE public.rymon_streamer_controls
                    SET device_hwid = v_new_hwids,
                        devices_used = v_used_count,
                        last_heartbeat = now(),
                        is_online = true,
                        updated_at = now()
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
                v_should_heartbeat := (v_lic.last_heartbeat IS NULL OR v_lic.last_heartbeat < now() - INTERVAL '60 seconds' OR COALESCE(v_lic.devices_used, 0) < 1);
                IF v_should_heartbeat THEN
                    UPDATE public.rymon_licenses
                    SET last_heartbeat = now(),
                        devices_used = GREATEST(v_lic.devices_used, 1),
                        updated_at = now()
                    WHERE id = v_lic.id;

                    UPDATE public.rymon_streamer_controls
                    SET last_heartbeat = now(),
                        is_online = true,
                        devices_used = GREATEST(devices_used, 1),
                        updated_at = now()
                    WHERE license_key = v_clean_key;

                    v_lic.devices_used := GREATEST(v_lic.devices_used, 1);
                END IF;
            END IF;
        ELSE
            UPDATE public.rymon_licenses
            SET device_hwid = v_clean_hwid,
                devices_used = 1,
                last_heartbeat = now(),
                updated_at = now()
            WHERE id = v_lic.id;

            UPDATE public.rymon_streamer_controls
            SET device_hwid = v_clean_hwid,
                devices_used = 1,
                last_heartbeat = now(),
                is_online = true,
                updated_at = now()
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
        'server_now', now()
    );
END;
$function$;

-- 4. Update rpc_rymon_generate_key with trial, single-device, and policy-backed custom app checks
CREATE OR REPLACE FUNCTION public.rpc_rymon_generate_key(
    p_creator_username text,
    p_game text DEFAULT 'Free Fire MAX'::text,
    p_plan text DEFAULT '1 Day'::text,
    p_custom_prefix text DEFAULT 'RYMON'::text,
    p_devices_max integer DEFAULT 1,
    p_quantity integer DEFAULT 1,
    p_session_token text DEFAULT ''::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
    v_creator public.rymon_accounts%ROWTYPE;
    v_unit_cost NUMERIC := 35;
    v_total_cost NUMERIC := 35;
    v_devices INT := 1;
    v_qty INT := 1;
    v_clean_game TEXT;
    v_is_ff BOOLEAN := FALSE;
    v_is_owner BOOLEAN := FALSE;
    v_is_trial BOOLEAN := FALSE;
    v_app_allowed_explicit BOOLEAN := FALSE;
    v_role_custom_allowed BOOLEAN := FALSE;
    v_game_tag TEXT := 'FF';
    v_keys TEXT[] := ARRAY[]::TEXT[];
    v_new_key TEXT;
    v_b1 TEXT;
    v_b2 TEXT;
    v_i INT;
    v_last_lic public.rymon_licenses%ROWTYPE;
    v_policy JSONB := '{}'::jsonb;
    v_max_dev INT := 1;
    v_max_bulk INT := 10;
    v_new_balance NUMERIC;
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

    FOR v_i IN 1..v_qty LOOP
        v_b1 := UPPER(SUBSTRING(encode(extensions.gen_random_bytes(3), 'hex') FROM 1 FOR 4));
        v_b2 := UPPER(SUBSTRING(encode(extensions.gen_random_bytes(3), 'hex') FROM 1 FOR 4));
        v_new_key := UPPER(REGEXP_REPLACE(TRIM(COALESCE(NULLIF(p_custom_prefix, ''), 'RYMON')), '[^A-Za-z0-9]', '', 'g')) || '-' || v_game_tag || '-' || v_b1 || '-' || v_b2;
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

-- 5. Update rpc_rymon_reset_hwid to treat both 0 and legacy >= 999 as unlimited
CREATE OR REPLACE FUNCTION public.rpc_rymon_reset_hwid(
    p_license_key text,
    p_actor_username text DEFAULT 'rymon'::text,
    p_session_token text DEFAULT ''::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_lic public.rymon_licenses%ROWTYPE;
    v_clean_key TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_next_status TEXT;
    v_policy JSONB := '{}'::jsonb;
    v_log_map JSONB := '{}'::jsonb;
    v_daily_limit INT := 2;
    v_now_ms BIGINT := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    v_recent BIGINT[];
    v_remaining INT := NULL;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'message', 'License key not found.');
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
    VALUES ('hwid_reset_daily_log', v_log_map, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

    v_next_status := CASE
        WHEN COALESCE(v_lic.is_paused, false) THEN 'PAUSED'
        WHEN v_lic.expires_at IS NOT NULL AND v_lic.expires_at > now() THEN 'ACTIVE'
        ELSE 'WAITING'
    END;

    UPDATE public.rymon_licenses
    SET device_hwid = '', devices_used = 0, status = v_next_status, updated_at = now()
    WHERE id = v_lic.id;

    UPDATE public.rymon_streamer_controls
    SET device_hwid = '', devices_used = 0, is_online = false, updated_at = now()
    WHERE license_key = v_lic.license_key;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('HWID Reset', 'HWID_RESET', 'Device binding cleared for ' || v_lic.license_key || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'remaining_resets', v_remaining, 'message', 'HWID successfully reset.');
END;
$function$;
