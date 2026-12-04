-- ==============================================================================
-- HOT-PATH RPC & LOGIN OPTIMIZATION MIGRATION
-- Target Project: zvjqpigduyvczidzafus
-- Objectives:
--   1. Coalesce `registered_apps` + `sovereign_security_policy` reads inside
--      `rpc_rymon_check_status` and `rpc_rymon_verify_license` into a single
--      authoritative PK-IN lookup (read after acquiring the license row lock
--      on verification), and use `p_edge_verified_app` (with matching `p_game`
--      and `service_role`) to skip redundant `fn_rymon_expected_app_secret`
--      derivation while keeping `MAINTENANCE` & policy checks authoritative and
--      accepting `p_edge_policy` for Worker payload compatibility.
--   2. Move global 15-minute expiry/maintenance sweeps into a migration-owned
--      `rpc_rymon_run_maintenance()` scheduled via pg_cron (`jobid 2`), keeping
--      `rpc_rymon_login` scoped cleanly to the signing-in account's sessions
--      and falling back to maintenance only if pg_cron isn't active.
-- ==============================================================================

BEGIN;

-- Drop older signatures in the same transaction so PostgREST never hits PGRST203 overload ambiguity
DROP FUNCTION IF EXISTS public.rpc_rymon_check_status(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT);

-- 1. Optimized Read-Only License Check (service_role / edge gateway)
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

    -- Fetch registered_apps and sovereign_security_policy together in a single PK lookup
    -- so app maintenance killswitches and dynamic policy flags remain authoritative in SQL.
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

    IF COALESCE(v_lic.is_paused, false) THEN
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

    IF v_lic.expires_at < now() THEN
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

REVOKE ALL ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB) TO service_role;

-- 2. Optimized License Activation & HWID Bind RPC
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

            SELECT * INTO v_lic FROM public.rymon_licenses WHERE id = v_lic.id FOR UPDATE;
        ELSE
            RETURN jsonb_build_object('valid', false, 'error', 'License key not found. Check key string or generate a new key.');
        END IF;
    END IF;

    -- Fetch registered_apps and sovereign_security_policy AFTER acquiring the license row lock
    -- so under Read Committed any concurrent MAINTENANCE or policy toggle is observed before mutation.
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

    v_effective_app := COALESCE(NULLIF(v_req_game, ''), v_lic_game);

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

    IF v_lic.status = 'EXPIRED' THEN
        RETURN jsonb_build_object(
            'valid', false,
            'is_expired', true,
            'error', 'License key expired on ' || COALESCE(to_char(v_lic.expires_at, 'DD/MM/YYYY HH24:MI'), 'N/A')
        );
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
                v_should_heartbeat := (v_lic.last_heartbeat IS NULL OR v_lic.last_heartbeat < now() - INTERVAL '40 seconds' OR COALESCE(v_lic.devices_used, 0) < 1);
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

REVOKE ALL ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) TO anon, authenticated, service_role;

-- Migration-owned 15-minute maintenance helper & verified pg_cron schedule
CREATE OR REPLACE FUNCTION public.rpc_rymon_run_maintenance()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $maint$
BEGIN
    UPDATE public.rymon_licenses
    SET status = 'EXPIRED', updated_at = now()
    WHERE status = 'ACTIVE'
      AND is_paused = false
      AND expires_at IS NOT NULL
      AND expires_at <= now();

    UPDATE public.rymon_streamer_controls sc
    SET is_active = false, is_online = false, updated_at = now()
    FROM public.rymon_licenses l
    WHERE sc.license_key = l.license_key
      AND l.status = 'EXPIRED'
      AND (sc.is_active = true OR sc.is_online = true)
      AND sc.is_paused = false;

    PERFORM public.rpc_rymon_sweep_offline_players();

    DELETE FROM public.rymon_sessions WHERE expires_at < (now() - INTERVAL '1 day');
    DELETE FROM public.rymon_activities WHERE created_at < (now() - INTERVAL '90 days');
END;
$maint$;

REVOKE ALL ON FUNCTION public.rpc_rymon_run_maintenance() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_run_maintenance() TO service_role;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron')
       AND EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
        CREATE EXTENSION IF NOT EXISTS pg_cron;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
        EXECUTE $cronsched$
            DO $inner$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM cron.job
                    WHERE active = true
                      AND database = current_database()
                      AND schedule = '*/15 * * * *'
                      AND (
                          command ILIKE '%rpc_rymon_run_maintenance%'
                          OR (
                              command ILIKE '%UPDATE public.rymon_licenses%'
                              AND command ILIKE '%UPDATE public.rymon_streamer_controls%'
                              AND command ILIKE '%rpc_rymon_sweep_offline_players%'
                              AND command ILIKE '%DELETE FROM public.rymon_sessions%'
                          )
                      )
                ) THEN
                    PERFORM cron.schedule(
                        'rymon_quarter_hour_maintenance',
                        '*/15 * * * *',
                        'SELECT public.rpc_rymon_run_maintenance();'
                    );
                END IF;
            END $inner$;
        $cronsched$;
    END IF;
END $$;

-- 3. Remove redundant global expiry UPDATE sweeps from rpc_rymon_login (when pg_cron maintenance handles them)
CREATE OR REPLACE FUNCTION public.rpc_rymon_login(p_username TEXT, p_password TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_acc public.rymon_accounts%ROWTYPE;
    v_input_hash TEXT;
    v_input_hash_raw TEXT;
    v_is_valid BOOLEAN := false;
    v_new_attempts INT;
    v_session_token TEXT;
    v_rem_secs INT;
    v_cron_active BOOLEAN := false;
BEGIN
    IF p_password IS NULL OR TRIM(p_password) = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Password is required.'
        );
    END IF;

    SELECT * INTO v_acc
    FROM public.rymon_accounts
    WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_username, '')))
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account not found. Check username or register with an administrator.'
        );
    END IF;

    IF v_acc.status = 'BANNED' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account suspended / banned by Administrator.'
        );
    END IF;

    IF v_acc.role != 'owner' AND v_acc.expires_at IS NOT NULL AND v_acc.expires_at < now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account expired on ' || to_char(v_acc.expires_at, 'DD/MM/YYYY')
        );
    END IF;

    IF v_acc.locked_until IS NOT NULL AND v_acc.locked_until > now() THEN
        v_rem_secs := CEIL(EXTRACT(EPOCH FROM (v_acc.locked_until - now())));
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account temporarily locked due to consecutive failed attempts. Please try again in ' || CEIL(v_rem_secs / 60.0) || ' minute(s).'
        );
    END IF;

    IF v_acc.password_hash LIKE '$2%' THEN
        v_is_valid := (
            extensions.crypt(p_password, v_acc.password_hash) = v_acc.password_hash OR
            extensions.crypt(TRIM(p_password), v_acc.password_hash) = v_acc.password_hash
        );
    ELSIF v_acc.password_hash ~ '^[0-9a-fA-F]{64}$' THEN
        v_input_hash := encode(extensions.digest(TRIM(p_password), 'sha256'), 'hex');
        v_input_hash_raw := encode(extensions.digest(p_password, 'sha256'), 'hex');
        v_is_valid := (
            LOWER(v_acc.password_hash) = LOWER(v_input_hash) OR
            LOWER(v_acc.password_hash) = LOWER(v_input_hash_raw)
        );
    END IF;

    IF v_is_valid IS NOT TRUE THEN
        v_new_attempts := COALESCE(v_acc.failed_attempts, 0) + 1;
        IF v_new_attempts >= 5 THEN
            UPDATE public.rymon_accounts
            SET failed_attempts = v_new_attempts,
                locked_until = now() + INTERVAL '5 minutes',
                updated_at = now()
            WHERE id = v_acc.id;
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Invalid password. Account locked for 5 minutes due to 5 consecutive failed attempts.'
            );
        ELSE
            UPDATE public.rymon_accounts
            SET failed_attempts = v_new_attempts,
                updated_at = now()
            WHERE id = v_acc.id;
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Invalid password. Please try again. (' || (5 - v_new_attempts) || ' attempts remaining before 5-minute security lockout).'
            );
        END IF;
    END IF;

    IF v_acc.password_hash NOT LIKE '$2%' THEN
        UPDATE public.rymon_accounts
        SET password_hash = extensions.crypt(TRIM(p_password), extensions.gen_salt('bf', 8)),
            failed_attempts = 0,
            locked_until = NULL,
            updated_at = now()
        WHERE id = v_acc.id;
    ELSE
        UPDATE public.rymon_accounts
        SET failed_attempts = 0,
            locked_until = NULL,
            updated_at = now()
        WHERE id = v_acc.id;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
        EXECUTE $cronchk$
            SELECT EXISTS (
                SELECT 1 FROM cron.job j
                WHERE j.active = true
                  AND j.database = current_database()
                  AND j.schedule = '*/15 * * * *'
                  AND (
                      j.command ILIKE '%rpc_rymon_run_maintenance%'
                      OR (
                          j.command ILIKE '%UPDATE public.rymon_licenses%'
                          AND j.command ILIKE '%UPDATE public.rymon_streamer_controls%'
                          AND j.command ILIKE '%rpc_rymon_sweep_offline_players%'
                          AND j.command ILIKE '%DELETE FROM public.rymon_sessions%'
                      )
                  )
            )
        $cronchk$ INTO v_cron_active;
    END IF;

    IF v_cron_active IS NOT TRUE THEN
        PERFORM public.rpc_rymon_run_maintenance();
    END IF;

    v_session_token := encode(extensions.gen_random_bytes(32), 'hex');
    DELETE FROM public.rymon_sessions WHERE account_id = v_acc.id AND expires_at <= now();
    INSERT INTO public.rymon_sessions (account_id, session_token, expires_at)
    VALUES (v_acc.id, v_session_token, now() + INTERVAL '7 days');

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        'User Sign In',
        'LOGIN',
        'Signed in as ' || v_acc.role || ' (' || v_acc.username || ')',
        v_acc.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'user', jsonb_build_object(
            'id', v_acc.id,
            'username', v_acc.username,
            'role', v_acc.role,
            'balance', v_acc.balance,
            'email', v_acc.email,
            'uplink', v_acc.uplink,
            'referral_code', v_acc.referral_code,
            'status', v_acc.status,
            'expires_at', v_acc.expires_at,
            'permissions', v_acc.permissions,
            'session_token', v_session_token
        )
    );
END;
$function$;

COMMIT;

-- Immediately invalidate PostgREST cached function signatures after migration swap
NOTIFY pgrst, 'reload schema';
