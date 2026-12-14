-- ==============================================================================
-- MIGRATION: 20261214010000_remove_vip_and_optimize_free_tier.sql
-- Purpose:
--   1. Remove legacy VIP tier ([VIP] plan suffixes, +50% VIP surcharge, web
--      remote flags) and normalize existing rows in PostgreSQL.
--   2. Safely backfill any keys only present in rymon_streamer_controls into
--      rymon_licenses, drop rymon_streamer_controls from supabase_realtime, and
--      remove the unused rymon_streamer_controls table + dead RPCs.
--   3. Simplify all active RPCs to single-table operations on rymon_licenses,
--      cutting DB writes per request in half and eliminating Realtime overhead
--      on Supabase Free Tier.
--   4. Clear last_heartbeat on HWID reset / pause / ban / expiry so "Playing Now"
--      reads directly and accurately from rymon_licenses.last_heartbeat.
-- ==============================================================================

BEGIN;

-- 1. Backfill any orphan rows from rymon_streamer_controls before dropping it,
--    and remove it from supabase_realtime publication.
DO $$
BEGIN
    IF to_regclass('public.rymon_streamer_controls') IS NOT NULL THEN
        EXECUTE $backfill$
            INSERT INTO public.rymon_licenses (
                license_key, game, plan_duration, creator_username,
                devices_used, devices_max, device_hwid, status,
                is_paused, paused_at, expires_at, last_heartbeat,
                created_at, updated_at
            )
            SELECT
                UPPER(TRIM(c.license_key)),
                COALESCE(NULLIF(TRIM(c.game_name), ''), 'Free Fire MAX'),
                COALESCE(NULLIF(TRIM(REGEXP_REPLACE(COALESCE(c.plan_duration, ''), '\s*\[VIP\]', '', 'gi')), ''), '1 Day'),
                COALESCE(NULLIF(TRIM(c.creator), ''), 'debajoyti'),
                COALESCE(c.devices_used, 0),
                GREATEST(1, COALESCE(c.devices_max, 1)),
                COALESCE(c.device_hwid, ''),
                CASE
                    WHEN COALESCE(c.is_paused, false) THEN 'PAUSED'
                    WHEN NOT COALESCE(c.is_active, true) THEN 'BANNED'
                    WHEN c.expires_at IS NULL THEN 'WAITING'
                    WHEN c.expires_at <= now() THEN 'EXPIRED'
                    ELSE 'ACTIVE'
                END,
                COALESCE(c.is_paused, false),
                c.paused_at,
                c.expires_at,
                c.last_heartbeat,
                COALESCE(c.updated_at, now()),
                COALESCE(c.updated_at, now())
            FROM public.rymon_streamer_controls c
            WHERE NULLIF(TRIM(COALESCE(c.license_key, '')), '') IS NOT NULL
            ON CONFLICT (license_key) DO NOTHING
        $backfill$;

        IF EXISTS (
            SELECT 1
            FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime'
              AND schemaname = 'public'
              AND tablename = 'rymon_streamer_controls'
        ) THEN
            ALTER PUBLICATION supabase_realtime DROP TABLE public.rymon_streamer_controls;
        END IF;
    END IF;
END $$;

-- 2. Normalize existing VIP tags and remove obsolete Web Remote config keys
UPDATE public.rymon_licenses
SET plan_duration = COALESCE(NULLIF(TRIM(REGEXP_REPLACE(plan_duration, '\s*\[VIP\]', '', 'gi')), ''), '1 Day'),
    updated_at = now()
WHERE plan_duration ~* '\[VIP\]';

UPDATE public.rymon_system_config
SET value = (value - 'allow_admin_web_remote' - 'allow_reseller_web_remote' - 'vip_price_surcharge_percent'),
    updated_at = now()
WHERE key = 'sovereign_security_policy'
  AND jsonb_typeof(value) = 'object'
  AND (value ? 'allow_admin_web_remote' OR value ? 'allow_reseller_web_remote' OR value ? 'vip_price_surcharge_percent');

UPDATE public.rymon_accounts
SET permissions = permissions - 'allow_web_remote',
    updated_at = now()
WHERE jsonb_typeof(permissions) = 'object'
  AND permissions ? 'allow_web_remote';

ALTER TABLE IF EXISTS public.rymon_referrals
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

UPDATE public.rymon_referrals
SET default_permissions = default_permissions - 'allow_web_remote',
    updated_at = now()
WHERE jsonb_typeof(default_permissions) = 'object'
  AND default_permissions ? 'allow_web_remote';

-- 3. Partial index on active heartbeats for fast /playing & status queries
CREATE INDEX IF NOT EXISTS idx_rymon_licenses_active_heartbeat
    ON public.rymon_licenses (last_heartbeat)
    WHERE status = 'ACTIVE' AND is_paused = false AND last_heartbeat IS NOT NULL;

-- 4. Duration formatter (clean KeyAuth labels without [VIP])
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
    v_plan      TEXT := COALESCE(NULLIF(TRIM(REGEXP_REPLACE(COALESCE(p_plan_duration, ''), '\s*\[VIP\]', '', 'gi')), ''), '1 Day');
    v_add_days  INT := GREATEST(1, COALESCE(p_days, 1));
    v_num       INT := NULLIF(SUBSTRING(v_plan FROM '([0-9]+)'), '')::INT;
    v_new_total INT;
BEGIN
    IF v_plan ILIKE '%hour%' THEN
        v_new_total := COALESCE(v_num, 2) + (v_add_days * 24);
        RETURN v_new_total || ' Hours';
    ELSIF v_plan ILIKE '%month%' THEN
        v_new_total := (COALESCE(v_num, 1) * 30) + v_add_days;
        RETURN v_new_total || ' Days';
    ELSIF v_plan ILIKE '%year%' THEN
        v_new_total := (COALESCE(v_num, 1) * 365) + v_add_days;
        RETURN v_new_total || ' Days';
    ELSE
        v_new_total := COALESCE(v_num, 1) + v_add_days;
        RETURN v_new_total || CASE WHEN v_new_total = 1 THEN ' Day' ELSE ' Days' END;
    END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_add_plan_days(TEXT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_rymon_add_plan_days(TEXT, INT) TO service_role;

-- 5. Unit pricing calculation (standard rates only, no VIP surcharge)
CREATE OR REPLACE FUNCTION public.fn_rymon_get_key_unit_cost(
    p_username TEXT,
    p_plan     TEXT DEFAULT '1 Day',
    p_days     INT  DEFAULT NULL,
    p_game     TEXT DEFAULT 'Free Fire MAX'
)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_clean_user     TEXT := LOWER(TRIM(COALESCE(p_username, '')));
    v_clean_game     TEXT := TRIM(COALESCE(p_game, ''));
    v_canonical_game TEXT;
    v_is_ff          BOOLEAN := TRUE;
    v_cfg_map        JSONB := '{}'::jsonb;
    v_custom_all     JSONB;
    v_app_all        JSONB;
    v_global_map     JSONB;
    v_user_map       JSONB;
    v_user_app_map   JSONB;
    v_app_map        JSONB;
    v_slot           TEXT := '1 Day';
    v_cost           NUMERIC := NULL;
    v_days_val       INT;
    v_user_app_key   TEXT;
BEGIN
    IF v_clean_user IN ('debajoyti', 'ryzen') THEN
        RETURN 0;
    END IF;

    v_is_ff := (v_clean_game = '' OR LOWER(v_clean_game) IN ('free fire max', 'ff_max', 'ffmax'));
    v_canonical_game := CASE WHEN v_is_ff THEN 'free fire max' ELSE LOWER(v_clean_game) END;
    v_user_app_key := v_clean_user || '::' || v_canonical_game;

    IF p_days IS NOT NULL AND p_days > 0 THEN
        v_days_val := p_days;
        IF v_days_val = 1 THEN v_slot := '1 Day';
        ELSIF v_days_val = 3 THEN v_slot := '3 Days';
        ELSIF v_days_val = 7 THEN v_slot := '7 Days';
        ELSIF v_days_val = 15 THEN v_slot := '15 Days';
        ELSIF v_days_val = 30 THEN v_slot := '30 Days';
        ELSE v_slot := 'CUSTOM_DAYS';
        END IF;
    ELSE
        IF p_plan ILIKE '%2 Hour%' THEN v_slot := '2 Hours';
        ELSIF p_plan ILIKE '%1 Day%' THEN v_slot := '1 Day';
        ELSIF p_plan ILIKE '%3 Day%' THEN v_slot := '3 Days';
        ELSIF p_plan ILIKE '%7 Day%' THEN v_slot := '7 Days';
        ELSIF p_plan ILIKE '%15 Day%' THEN v_slot := '15 Days';
        ELSIF p_plan ILIKE '%30 Day%' THEN v_slot := '30 Days';
        ELSE v_slot := '1 Day';
        END IF;
    END IF;

    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
    INTO v_cfg_map
    FROM public.rymon_system_config
    WHERE key IN ('user_custom_prices', 'app_key_prices', 'global_key_prices');

    v_custom_all := v_cfg_map->'user_custom_prices';
    v_app_all := v_cfg_map->'app_key_prices';
    v_global_map := v_cfg_map->'global_key_prices';

    IF v_custom_all IS NOT NULL AND jsonb_typeof(v_custom_all) = 'object' THEN
        SELECT value INTO v_user_app_map
        FROM jsonb_each(v_custom_all)
        WHERE LOWER(TRIM(key)) = v_user_app_key
        LIMIT 1;

        SELECT value INTO v_user_map
        FROM jsonb_each(v_custom_all)
        WHERE LOWER(TRIM(key)) = v_clean_user
        LIMIT 1;
    END IF;

    IF v_app_all IS NOT NULL AND jsonb_typeof(v_app_all) = 'object' THEN
        SELECT value INTO v_app_map
        FROM jsonb_each(v_app_all)
        WHERE LOWER(TRIM(key)) = v_canonical_game
        LIMIT 1;
    END IF;

    IF v_slot = 'CUSTOM_DAYS' THEN
        v_cost := public.fn_rymon_lookup_price_slot(v_user_app_map, '1 Day');
        IF v_is_ff THEN
            IF v_cost IS NULL THEN v_cost := public.fn_rymon_lookup_price_slot(v_user_map, '1 Day'); END IF;
            IF v_cost IS NULL THEN v_cost := public.fn_rymon_lookup_price_slot(v_app_map, '1 Day'); END IF;
        ELSE
            IF v_cost IS NULL AND v_app_map IS NOT NULL THEN
                v_cost := public.fn_rymon_lookup_price_slot(v_app_map, '1 Day');
            ELSIF v_cost IS NULL THEN
                v_cost := public.fn_rymon_lookup_price_slot(v_user_map, '1 Day');
            END IF;
        END IF;
        IF v_cost IS NULL THEN v_cost := public.fn_rymon_lookup_price_slot(v_global_map, '1 Day'); END IF;
        IF v_cost IS NULL THEN v_cost := 35; END IF;
        v_cost := ROUND(v_cost * v_days_val);
    ELSE
        v_cost := public.fn_rymon_lookup_price_slot(v_user_app_map, v_slot);
        IF v_is_ff THEN
            IF v_cost IS NULL THEN v_cost := public.fn_rymon_lookup_price_slot(v_user_map, v_slot); END IF;
            IF v_cost IS NULL THEN v_cost := public.fn_rymon_lookup_price_slot(v_app_map, v_slot); END IF;
        ELSE
            IF v_cost IS NULL AND v_app_map IS NOT NULL THEN
                v_cost := public.fn_rymon_lookup_price_slot(v_app_map, v_slot);
            ELSIF v_cost IS NULL THEN
                v_cost := public.fn_rymon_lookup_price_slot(v_user_map, v_slot);
            END IF;
        END IF;
        IF v_cost IS NULL THEN v_cost := public.fn_rymon_lookup_price_slot(v_global_map, v_slot); END IF;

        IF v_cost IS NULL THEN
            IF v_slot = '2 Hours' THEN v_cost := 20;
            ELSIF v_slot = '1 Day' THEN v_cost := 35;
            ELSIF v_slot = '3 Days' THEN v_cost := 50;
            ELSIF v_slot = '7 Days' THEN v_cost := 100;
            ELSIF v_slot = '15 Days' THEN v_cost := 180;
            ELSIF v_slot = '30 Days' THEN v_cost := 350;
            ELSE v_cost := 35;
            END IF;
        END IF;
    END IF;

    RETURN GREATEST(0, v_cost);
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_get_key_unit_cost(TEXT, TEXT, INT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rymon_get_key_unit_cost(TEXT, TEXT, INT, TEXT) TO service_role;

-- 6. Single-table Key Verification (rymon_licenses only, zero secondary table writes)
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
        RETURN jsonb_build_object('valid', false, 'error', 'License key not found. Check key string or generate a new key.');
    END IF;

    v_now := clock_timestamp();

    IF v_edge_secret_ok AND p_edge_policy IS NOT NULL AND jsonb_typeof(p_edge_policy) = 'object' THEN
        v_policy := p_edge_policy;
    ELSE
        SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
        INTO v_cfg_map
        FROM public.rymon_system_config
        WHERE key IN ('registered_apps', 'sovereign_security_policy');

        v_apps := v_cfg_map->'registered_apps';
        v_policy := COALESCE(NULLIF(v_cfg_map->'sovereign_security_policy', 'null'::jsonb), '{}'::jsonb);
        IF jsonb_typeof(v_policy) != 'object' THEN
            v_policy := '{}'::jsonb;
        END IF;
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

    IF NOT v_edge_secret_ok AND v_apps IS NOT NULL AND jsonb_typeof(v_apps) = 'array' THEN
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

        v_lic.status := 'ACTIVE';
        v_lic.expires_at := v_calc_expiry;
        v_lic.devices_used := 1;
        v_lic.device_hwid := v_clean_hwid;
    ELSE
        IF v_lic.expires_at < v_now THEN
            IF v_lic.status != 'EXPIRED' OR v_lic.last_heartbeat IS NOT NULL THEN
                UPDATE public.rymon_licenses
                SET status = 'EXPIRED',
                    last_heartbeat = NULL,
                    updated_at = v_now
                WHERE id = v_lic.id;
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
REVOKE ALL ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB) TO anon, authenticated, service_role;

-- 7. Key Generation: single-table rymon_licenses only, strips any legacy [VIP] tag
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
    v_creator     public.rymon_accounts%ROWTYPE;
    v_unit_cost   NUMERIC := 35;
    v_total_cost  NUMERIC := 35;
    v_devices     INT := 1;
    v_qty         INT := 1;
    v_clean_game  TEXT;
    v_clean_plan  TEXT;
    v_is_ff       BOOLEAN := FALSE;
    v_is_root     BOOLEAN := FALSE;
    v_is_owner    BOOLEAN := FALSE;
    v_is_trial    BOOLEAN := FALSE;
    v_allow_trial BOOLEAN := FALSE;
    v_game_tag    TEXT := 'FF';
    v_prefix      TEXT := 'RYMON';
    v_keys        TEXT[] := ARRAY[]::TEXT[];
    v_new_key     TEXT;
    v_b1          TEXT;
    v_b2          TEXT;
    v_i           INT;
    v_last_lic    public.rymon_licenses%ROWTYPE;
    v_cfg_map     JSONB := '{}'::jsonb;
    v_policy      JSONB := '{}'::jsonb;
    v_apps        JSONB := NULL;
    v_perms       JSONB := '{}'::jsonb;
    v_max_dev     INT := 1;
    v_max_bulk    INT := 10;
    v_dev_ovr     INT;
    v_bulk_ovr    INT;
    v_new_balance NUMERIC;
BEGIN
    v_creator := public.fn_rymon_resolve_session(p_session_token, p_creator_username);
    IF v_creator.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required to generate keys.');
    END IF;

    SELECT * INTO v_creator FROM public.rymon_accounts WHERE id = v_creator.id FOR UPDATE;
    IF NOT FOUND OR v_creator.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, p_creator_username)).id IS DISTINCT FROM v_creator.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Session revoked or account banned.');
    END IF;

    IF v_creator.role NOT IN ('owner', 'admin', 'reseller', 'streamer') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized role.');
    END IF;

    v_prefix := COALESCE(NULLIF(UPPER(REGEXP_REPLACE(TRIM(COALESCE(p_custom_prefix, '')), '[^A-Za-z0-9]', '', 'g')), ''), 'RYMON');
    IF v_prefix LIKE '%MASTER%' OR v_prefix LIKE '%OWNER%' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid custom prefix: MASTER and OWNER tokens are permanently disallowed.');
    END IF;

    v_clean_game := TRIM(COALESCE(p_game, 'Free Fire MAX'));
    IF v_clean_game = '' THEN v_clean_game := 'Free Fire MAX'; END IF;
    v_clean_plan := COALESCE(NULLIF(TRIM(REGEXP_REPLACE(COALESCE(p_plan, '1 Day'), '\s*\[VIP\]', '', 'gi')), ''), '1 Day');
    v_is_ff := (LOWER(v_clean_game) IN ('free fire max', 'ff_max', 'ffmax'));
    v_devices := GREATEST(1, LEAST(500, COALESCE(p_devices_max, 1)));
    v_qty := GREATEST(1, LEAST(50, COALESCE(p_quantity, 1)));
    v_is_root := (LOWER(v_creator.username) = 'debajoyti');
    v_is_owner := (v_creator.role = 'owner' OR LOWER(v_creator.username) IN ('debajoyti', 'ryzen'));
    v_is_trial := (v_clean_plan ILIKE '%hour%' OR v_clean_plan ILIKE '%trial%');
    v_perms := COALESCE(v_creator.permissions, '{}'::jsonb);

    IF NOT v_is_root AND COALESCE((v_perms->>'generate_key')::BOOLEAN, true) = false THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Key generation is disabled for your account.');
    END IF;

    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
    INTO v_cfg_map
    FROM public.rymon_system_config
    WHERE key IN ('sovereign_security_policy', 'registered_apps');

    v_policy := COALESCE(NULLIF(v_cfg_map->'sovereign_security_policy', 'null'::jsonb), '{}'::jsonb);
    IF jsonb_typeof(v_policy) != 'object' THEN v_policy := '{}'::jsonb; END IF;
    v_apps := v_cfg_map->'registered_apps';

    IF NOT public.fn_rymon_is_app_allowed(v_creator, v_clean_game, v_policy, v_apps) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Your account/role is not authorized to generate keys for "' || v_clean_game || '".');
    END IF;

    IF NOT v_is_root THEN
        IF (v_perms ? 'allow_trial_keys') AND (v_perms->>'allow_trial_keys') IS NOT NULL THEN
            v_allow_trial := COALESCE((v_perms->>'allow_trial_keys')::BOOLEAN, false);
        ELSIF v_is_owner THEN
            v_allow_trial := TRUE;
        ELSIF v_creator.role = 'admin' THEN
            v_allow_trial := COALESCE((v_policy->>'allow_admin_trial_keys')::BOOLEAN, true);
        ELSIF v_creator.role = 'reseller' THEN
            v_allow_trial := COALESCE((v_policy->>'allow_reseller_trial_keys')::BOOLEAN, false);
        ELSE
            v_allow_trial := FALSE;
        END IF;

        IF v_is_trial AND NOT v_allow_trial THEN
            RETURN jsonb_build_object('success', false, 'error', 'Policy Violation: Trial (2 Hours) key generation is disabled for your account.');
        END IF;

        IF v_is_owner THEN
            v_max_dev := 300;
            v_max_bulk := 50;
        ELSIF v_creator.role = 'admin' THEN
            v_max_dev := CASE WHEN COALESCE((v_policy->>'admin_single_device_only')::BOOLEAN, false) THEN 1 ELSE 300 END;
            v_max_bulk := 50;
        ELSE
            v_max_dev := GREATEST(1, COALESCE((v_policy->>'reseller_max_devices_limit')::INT, 1));
            v_max_bulk := GREATEST(1, LEAST(50, COALESCE((v_policy->>'reseller_max_bulk_limit')::INT, 10)));
        END IF;

        IF (v_perms ? 'max_devices_override') AND NULLIF(TRIM(COALESCE(v_perms->>'max_devices_override', '')), '') ~ '^[0-9]+$' THEN
            v_dev_ovr := (v_perms->>'max_devices_override')::INT;
            IF v_dev_ovr >= 1 THEN
                v_max_dev := LEAST(300, v_dev_ovr);
            END IF;
        ELSIF (v_perms ? 'allow_multi_device') AND (v_perms->>'allow_multi_device') IS NOT NULL THEN
            IF COALESCE((v_perms->>'allow_multi_device')::BOOLEAN, false) = false THEN
                v_max_dev := 1;
            ELSIF v_max_dev < 2 THEN
                v_max_dev := 2;
            END IF;
        END IF;

        IF (v_perms ? 'max_bulk_override') AND NULLIF(TRIM(COALESCE(v_perms->>'max_bulk_override', '')), '') ~ '^[0-9]+$' THEN
            v_bulk_ovr := (v_perms->>'max_bulk_override')::INT;
            IF v_bulk_ovr >= 1 THEN
                v_max_bulk := GREATEST(1, LEAST(50, v_bulk_ovr));
            END IF;
        END IF;

        IF v_devices > v_max_dev THEN
            RETURN jsonb_build_object('success', false, 'error', 'Strict Policy Violation: Device limit is capped at ' || v_max_dev || ' device(s) per key for your account.');
        END IF;
        IF v_qty > v_max_bulk THEN
            RETURN jsonb_build_object('success', false, 'error', 'Strict Policy Violation: Batch limit is capped at ' || v_max_bulk || ' keys per generation for your account.');
        END IF;
    END IF;

    IF v_is_owner THEN
        v_unit_cost := 0;
        v_total_cost := 0;
        v_new_balance := v_creator.balance;
    ELSE
        v_unit_cost := public.fn_rymon_get_key_unit_cost(v_creator.username, v_clean_plan, NULL, v_clean_game);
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
        v_new_key := v_prefix || '-' || v_game_tag || '-' || v_b1 || '-' || v_b2;
        v_keys := array_append(v_keys, v_new_key);

        INSERT INTO public.rymon_licenses (
            license_key, game, plan_duration, creator_username,
            devices_used, devices_max, status, expires_at
        ) VALUES (
            v_new_key, v_clean_game, v_clean_plan, v_creator.username,
            0, v_devices, 'WAITING', NULL
        ) RETURNING * INTO v_last_lic;
    END LOOP;

    INSERT INTO public.rymon_activities (
        title, event_type, game, details, actor_username, status
    ) VALUES (
        'Key Generated: ' || v_keys[1] || CASE WHEN v_qty > 1 THEN ' (+' || (v_qty - 1) || ' more)' ELSE '' END,
        'KEY_GENERATED',
        v_clean_game,
        v_qty || ' x ' || v_clean_plan || ' key(s) minted for ' || v_clean_game || ' • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_total_cost END,
        v_creator.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'key', v_keys[1],
        'keys', to_jsonb(v_keys),
        'game', v_clean_game,
        'plan', v_clean_plan,
        'total_cost', v_total_cost,
        'license', row_to_json(v_last_lic),
        'remaining_balance', v_creator.balance
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_generate_key(TEXT, TEXT, TEXT, TEXT, INT, INT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_generate_key(TEXT, TEXT, TEXT, TEXT, INT, INT, TEXT) TO anon, authenticated, service_role;

-- 8. Single Key Extend (rymon_licenses only)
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
    v_is_paused    BOOLEAN := FALSE;
    v_new_bal      NUMERIC;
    v_plan_int     INTERVAL;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;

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
    IF v_is_owner THEN
        v_cost := 0;
    ELSE
        v_unit_cost := public.fn_rymon_get_key_unit_cost(v_actor.username, '', v_days, v_lic.game);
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
    ELSE
        v_new_exp := v_base_exp + (v_days || ' days')::INTERVAL;
        UPDATE public.rymon_licenses
        SET expires_at = v_new_exp,
            plan_duration = v_new_plan,
            status = 'ACTIVE',
            updated_at = v_now
        WHERE id = v_lic.id;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Key Extended', 'KEY_EXTEND', 'Extended ' || v_lic.license_key || ' by +' || v_days || 'd • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_cost END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'new_expires_at', v_new_exp, 'remaining_balance', v_actor.balance, 'cost', v_cost, 'plan_duration', v_new_plan);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_extend_key(TEXT, INT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_extend_key(TEXT, INT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 9. Bulk Extend Keys (rymon_licenses only; excludes WAITING & <= 3d plans)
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
        IF NOT v_is_owner THEN
            v_unit_cost := public.fn_rymon_get_key_unit_cost(v_actor.username, '', v_days, v_lic.game);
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
        SELECT id, expires_at, is_paused, paused_at, status, plan_duration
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
        ELSE
            v_new_exp := LEAST(GREATEST(v_lic.expires_at, v_now) + (v_days || ' days')::INTERVAL, v_max_exp);
            UPDATE public.rymon_licenses
            SET expires_at = v_new_exp,
                plan_duration = v_new_plan,
                status = 'ACTIVE',
                updated_at = v_now
            WHERE id = v_lic.id;
        END IF;
    END LOOP;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Bulk Key Extend (' || v_count || ' keys • +' || v_days || 'd)', 'KEY_EXTEND', 'Bulk extended ' || v_count || ' active (>3d) key(s) by +' || v_days || 'd • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_total_cost END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_count, 'total_cost', v_total_cost, 'remaining_balance', v_actor.balance, 'message', 'Successfully extended ' || v_count || ' active/paused (>3d) key(s) by +' || v_days || ' days.');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_extend_keys(INT, TEXT, TEXT, TEXT, TEXT[], NUMERIC) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_extend_keys(INT, TEXT, TEXT, TEXT, TEXT[], NUMERIC) TO anon, authenticated, service_role;

-- 10. Grant Bonus Time (rymon_licenses only)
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
    ELSE
        v_new_exp := LEAST(GREATEST(v_lic.expires_at, v_now) + v_bonus, v_now + INTERVAL '365 days');
        v_new_status := 'ACTIVE';
        UPDATE public.rymon_licenses
        SET expires_at = v_new_exp, status = 'ACTIVE', updated_at = v_now
        WHERE id = v_lic.id;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Bonus Time Granted', 'KEY_EXTEND', 'Added +' || p_bonus_hours || 'h to ' || v_lic.license_key || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'new_expires_at', v_new_exp, 'status', v_new_status, 'message', '🎁 Granted +' || p_bonus_hours || ' hrs bonus time!');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_grant_bonus_time(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_grant_bonus_time(TEXT, NUMERIC, TEXT, TEXT) TO anon, authenticated, service_role;

-- 11. Bulk Grant Bonus Time (rymon_licenses only; excludes WAITING & <= 3d plans)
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
        RETURNING l.id, (tc.raw_next_exp > v_max_exp) AS was_capped
    )
    SELECT
        COUNT(*)::INT,
        COUNT(*) FILTER (WHERE was_capped)::INT
    INTO v_count, v_capped_count
    FROM updated_rows;

    v_count := COALESCE(v_count, 0);
    v_capped_count := COALESCE(v_capped_count, 0);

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

-- 12. Single Toggle Pause Key (rymon_licenses only; clears last_heartbeat when paused/expired)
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
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_requester);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    SELECT * INTO v_lic
    FROM public.rymon_licenses
    WHERE UPPER(license_key) = v_clean_key
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'message', 'License key ' || v_clean_key || ' not found.');
    END IF;

    v_curr_paused := COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED';
    v_curr_status := v_lic.status;
    v_curr_expires := v_lic.expires_at;
    v_curr_paused_at := v_lic.paused_at;

    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF LOWER(COALESCE(v_lic.creator_username, '')) = 'debajoyti'
           OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_lic.creator_username, true) THEN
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

    UPDATE public.rymon_licenses
    SET is_paused = v_new_paused,
        paused_at = v_new_paused_at,
        expires_at = v_new_expires_at,
        status = v_new_status,
        last_heartbeat = CASE WHEN v_new_paused OR v_new_status = 'EXPIRED' THEN NULL ELSE last_heartbeat END,
        updated_at = v_now
    WHERE id = v_lic.id;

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

-- 13. Bulk Pause/Resume Keys (rymon_licenses only; clears last_heartbeat when pausing)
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
        last_heartbeat = CASE WHEN p_pause_state THEN NULL ELSE last_heartbeat END,
        updated_at = v_now
    WHERE id = ANY(v_locked_ids)
      AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now);
    GET DIAGNOSTICS v_affected = ROW_COUNT;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Bulk ' || CASE WHEN p_pause_state THEN 'Pause' ELSE 'Resume' END, 'MODERATION', 'Updated ' || v_affected || ' key(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_affected, 'message', CASE WHEN p_pause_state THEN 'Paused ' || v_affected || ' active key(s).' ELSE 'Resumed ' || v_affected || ' paused key(s).' END);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_pause_keys(BOOLEAN, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_pause_keys(BOOLEAN, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 14. Staff HWID Reset (rymon_licenses only; clears last_heartbeat)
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
    v_now         TIMESTAMPTZ;
    v_now_ms      BIGINT;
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

    v_now := clock_timestamp();
    v_now_ms := (EXTRACT(EPOCH FROM v_now) * 1000)::BIGINT;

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
    v_daily_limit := GREATEST(0, COALESCE((v_policy->>'reseller_hwid_limit_per_day')::INT, 2));

    INSERT INTO public.rymon_system_config (key, value, updated_at)
    VALUES ('hwid_reset_daily_log', '{}'::jsonb, v_now)
    ON CONFLICT (key) DO NOTHING;

    SELECT COALESCE(value, '{}'::jsonb) INTO v_log_map
    FROM public.rymon_system_config
    WHERE key = 'hwid_reset_daily_log'
    FOR UPDATE;

    v_log_map := public.fn_rymon_prune_hwid_log(v_log_map, v_now_ms - 86400000);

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

    UPDATE public.rymon_system_config
    SET value = v_log_map, updated_at = v_now
    WHERE key = 'hwid_reset_daily_log';

    v_next_status := CASE
        WHEN COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN 'PAUSED'
        WHEN v_lic.expires_at IS NOT NULL AND v_lic.expires_at > v_now THEN 'ACTIVE'
        ELSE 'WAITING'
    END;

    UPDATE public.rymon_licenses
    SET device_hwid = '',
        devices_used = 0,
        last_heartbeat = NULL,
        status = v_next_status,
        updated_at = v_now
    WHERE id = v_lic.id;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('HWID Reset', 'HWID_RESET', 'Device binding cleared for ' || v_lic.license_key || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'remaining_resets', v_remaining, 'message', 'HWID successfully reset.');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_reset_hwid(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_reset_hwid(TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 15. Bulk Reset HWID (rymon_licenses only; clears last_heartbeat)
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

    UPDATE public.rymon_licenses
    SET device_hwid = '',
        devices_used = 0,
        last_heartbeat = NULL,
        status = CASE
            WHEN COALESCE(is_paused, false) OR status = 'PAUSED' THEN 'PAUSED'
            WHEN expires_at IS NOT NULL AND expires_at > v_now THEN 'ACTIVE'
            ELSE 'WAITING'
        END,
        updated_at = v_now
    WHERE id = ANY(v_locked_ids)
      AND NOT public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now);
    GET DIAGNOSTICS v_count = ROW_COUNT;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Global HWID Reset', 'BULK_HWID_RESET', 'Reset ' || v_count || ' bound HWID lock(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'count', v_count, 'message', 'Reset hardware ID bindings across ' || v_count || ' bound key(s).');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_reset_hwid(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_reset_hwid(TEXT, TEXT) TO anon, authenticated, service_role;

-- 16. Client Self-Service HWID Reset (rymon_licenses only; clears last_heartbeat)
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
    v_clean_key    TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_lic          public.rymon_licenses%ROWTYPE;
    v_actor        public.rymon_accounts%ROWTYPE;
    v_is_override  BOOLEAN := false;
    v_policy       JSONB := '{}'::jsonb;
    v_log_map      JSONB := '{}'::jsonb;
    v_allow_client BOOLEAN := true;
    v_daily_limit  INT := 1;
    v_now          TIMESTAMPTZ;
    v_now_ms       BIGINT;
    v_recent       BIGINT[];
    v_used         INT := 0;
    v_remaining    INT := 0;
    v_next_status  TEXT;
BEGIN
    IF v_clean_key = '' THEN
        RETURN jsonb_build_object('success', false, 'message', 'Please enter a valid license key.');
    END IF;

    SELECT value INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
    v_allow_client := COALESCE((v_policy->>'allow_client_self_reset')::BOOLEAN, true);
    v_daily_limit := GREATEST(1, COALESCE((v_policy->>'client_hwid_limit_per_day')::INT, 1));

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' not found.');
    END IF;

    IF auth.role() = 'service_role' THEN
        v_is_override := true;
    ELSIF TRIM(COALESCE(p_session_token, '')) != '' THEN
        v_actor := public.fn_rymon_resolve_session(p_session_token, '');
        IF v_actor.id IS NOT NULL THEN
            IF LOWER(v_actor.username) = 'debajoyti' THEN
                v_is_override := true;
            ELSIF v_actor.role = 'owner'
                  AND LOWER(COALESCE(v_lic.creator_username, '')) != 'debajoyti'
                  AND public.fn_rymon_is_in_downline(v_actor.username, v_lic.creator_username, true) THEN
                v_is_override := true;
            END IF;
        END IF;
    END IF;

    IF NOT v_is_override AND (NOT v_allow_client OR COALESCE((v_policy->>'client_hwid_limit_per_day')::INT, 1) <= 0) THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', 0, 'message', 'Client self-service HWID resets are disabled by the owner. Please contact your seller.');
    END IF;

    v_now := clock_timestamp();
    v_now_ms := (EXTRACT(EPOCH FROM v_now) * 1000)::BIGINT;

    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', v_daily_limit, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' is BANNED and cannot be reset.');
    END IF;
    IF public.fn_rymon_is_expired(v_lic.status, v_lic.is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', v_daily_limit, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' has EXPIRED.');
    END IF;

    INSERT INTO public.rymon_system_config (key, value, updated_at)
    VALUES ('hwid_reset_daily_log', '{}'::jsonb, v_now)
    ON CONFLICT (key) DO NOTHING;

    SELECT COALESCE(value, '{}'::jsonb) INTO v_log_map
    FROM public.rymon_system_config
    WHERE key = 'hwid_reset_daily_log'
    FOR UPDATE;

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

    UPDATE public.rymon_system_config
    SET value = v_log_map, updated_at = v_now
    WHERE key = 'hwid_reset_daily_log';

    v_next_status := CASE
        WHEN COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN 'PAUSED'
        WHEN v_lic.expires_at IS NOT NULL THEN 'ACTIVE'
        ELSE 'WAITING'
    END;

    UPDATE public.rymon_licenses
    SET device_hwid = '',
        devices_used = 0,
        last_heartbeat = NULL,
        status = v_next_status,
        updated_at = v_now
    WHERE id = v_lic.id;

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
REVOKE ALL ON FUNCTION public.rpc_rymon_self_reset_hwid(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_self_reset_hwid(TEXT, TEXT) TO anon, authenticated, service_role;

-- 17. Ban / Unban (rymon_licenses only; clears last_heartbeat when banning)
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
        IF LOWER(v_actor.username) != 'debajoyti' THEN
            IF v_target_acc.role = 'owner' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_target_acc.username, false) THEN
                RETURN jsonb_build_object('success', false, 'message', 'Power restriction: You can only Ban/Unban non-owner accounts in your downline.');
            END IF;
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
                last_heartbeat = NULL,
                updated_at = v_now
            WHERE id = v_lic.id;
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
        END IF;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Status Change (' || UPPER(p_action) || ')', 'MODERATION', p_type || ' ' || v_clean_target || ' marked as ' || v_status || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'status', v_status, 'message', v_clean_target || ' has been ' || v_status || '.');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_ban_unban(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_ban_unban(TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 18. Single & Bulk Key Deletes + Purge (rymon_licenses only)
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
    IF v_key_type = 'all' AND LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Full key purge ("all") requires Root Owner privileges.', 'deleted_count', 0);
    END IF;

    DELETE FROM public.rymon_licenses
    WHERE LOWER(creator_username) = v_target
      AND (
          (v_key_type = 'expired' AND public.fn_rymon_is_expired(status, is_paused, paused_at, expires_at, v_now))
          OR (v_key_type = 'unused' AND status = 'WAITING' AND COALESCE(devices_used, 0) = 0)
          OR (v_key_type = 'all')
      );
    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Keys Purged', 'CLEANUP', 'Purged ' || v_deleted_count || ' ' || v_key_type || ' keys for @' || v_target, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'deleted_count', v_deleted_count);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_delete_keys(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_delete_keys(TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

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

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Key Deleted', 'CLEANUP', 'Deleted key ' || v_lic.license_key || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_delete_single_key(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_delete_single_key(TEXT, TEXT) TO anon, authenticated, service_role;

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
    IF v_key_type = 'all' AND LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Full key purge ("all") requires Root Owner privileges.', 'count', 0);
    END IF;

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
      );
    GET DIAGNOSTICS v_count = ROW_COUNT;

    IF v_count > 0 THEN
        INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
        VALUES ('Keys Purged (' || UPPER(v_key_type) || ')', 'CLEANUP', 'Purged ' || v_count || ' ' || v_key_type || ' key(s) by @' || v_actor.username, v_actor.username, 'SUCCESS');
    END IF;

    RETURN jsonb_build_object('success', true, 'count', v_count);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_delete_keys(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_delete_keys(TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rpc_rymon_purge_expired_keys(
    p_days_retention INT DEFAULT 60,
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
    v_days         INT := GREATEST(1, COALESCE(p_days_retention, 60));
    v_now          TIMESTAMPTZ;
    v_cutoff       TIMESTAMPTZ;
    v_now_ms       BIGINT;
    v_purge_ids    BIGINT[] := ARRAY[]::BIGINT[];
    v_del_keys     INT := 0;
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
        'Purged ' || v_del_keys || ' key(s), ' || v_del_acts || ' log(s), ' || v_del_sessions || ' session(s)',
        v_actor.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'deleted_keys_count', v_del_keys,
        'deleted_controls_count', 0,
        'deleted_activities_count', v_del_acts,
        'deleted_sessions_count', v_del_sessions,
        'cutoff_timestamp', v_cutoff
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_purge_expired_keys(INT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_purge_expired_keys(INT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 19. Subscription Renewal (rymon_licenses only)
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
      AND status != 'BANNED'
      AND (COALESCE(is_paused, false) = true OR status = 'PAUSED');

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Subscription Renewed', 'MODERATION', 'Renewed @' || v_target.username || ' for ' || v_days || ' days • Fee: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_fee END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'expires_at', v_new_exp, 'remaining_balance', v_actor.balance);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_renew_subscription(TEXT, INT, TEXT, NUMERIC, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_renew_subscription(TEXT, INT, TEXT, NUMERIC, TEXT) TO anon, authenticated, service_role;

-- 20. Permissions & Referral Signup: strip legacy allow_web_remote & @rymon.vip fallback
CREATE OR REPLACE FUNCTION public.rpc_rymon_update_permissions(
    p_username       TEXT,
    p_permissions    JSONB,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor  public.rymon_accounts%ROWTYPE;
    v_target public.rymon_accounts%ROWTYPE;
    v_clean_perms JSONB := COALESCE(p_permissions, '{}'::jsonb);
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;
    IF LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Only Root Founder (@debajoyti) can modify account permissions & app access.');
    END IF;

    SELECT * INTO v_target FROM public.rymon_accounts WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_username, ''))) LIMIT 1 FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User not found.');
    END IF;

    IF LOWER(v_target.username) = 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Root Owner permissions cannot be modified.');
    END IF;

    IF jsonb_typeof(v_clean_perms) = 'object' THEN
        v_clean_perms := v_clean_perms - 'allow_web_remote';
    ELSE
        v_clean_perms := '{}'::jsonb;
    END IF;

    UPDATE public.rymon_accounts
    SET permissions = v_clean_perms, updated_at = now()
    WHERE id = v_target.id;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Permissions Updated', 'MODERATION', 'Updated app access & capabilities for @' || v_target.username || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_update_permissions(TEXT, JSONB, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_update_permissions(TEXT, JSONB, TEXT, TEXT) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rpc_rymon_register_with_referral(
    p_username      TEXT,
    p_password      TEXT,
    p_email         TEXT DEFAULT '',
    p_referral_code TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_clean_user    TEXT := LOWER(TRIM(COALESCE(p_username, '')));
    v_clean_code    TEXT := UPPER(TRIM(COALESCE(p_referral_code, '')));
    v_clean_email   TEXT;
    v_ref           public.rymon_referrals%ROWTYPE;
    v_new_id        UUID := gen_random_uuid();
    v_exp           TIMESTAMPTZ;
    v_session_token TEXT;
    v_user_obj      JSONB;
    v_perms         JSONB;
BEGIN
    IF LENGTH(v_clean_user) < 3 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Username must be at least 3 characters');
    END IF;
    IF p_password IS NULL OR LENGTH(TRIM(p_password)) < 4 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Password must be at least 4 characters');
    END IF;
    IF v_clean_user IN ('debajoyti', 'rymon', 'ryzen', 'root', 'admin', 'system') THEN
        RETURN jsonb_build_object('success', false, 'message', 'Reserved username cannot be registered');
    END IF;
    IF EXISTS (SELECT 1 FROM public.rymon_accounts WHERE LOWER(username) = v_clean_user) THEN
        RETURN jsonb_build_object('success', false, 'message', 'Username already taken. Please choose another.');
    END IF;

    UPDATE public.rymon_referrals
    SET times_used = times_used + 1,
        is_active = CASE WHEN times_used + 1 >= max_uses THEN false ELSE true END,
        updated_at = now()
    WHERE code = v_clean_code
      AND is_active = true
      AND times_used < max_uses
    RETURNING * INTO v_ref;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'message', 'Invalid or exhausted referral code. Ask an owner or admin for a genuine invite code.');
    END IF;

    v_clean_email := COALESCE(NULLIF(TRIM(p_email), ''), v_clean_user || '@greenvest.shop');
    v_exp := now() + (COALESCE(v_ref.subscription_days, 30) || ' days')::INTERVAL;
    v_perms := COALESCE(
        CASE WHEN jsonb_typeof(v_ref.default_permissions) = 'object' THEN v_ref.default_permissions - 'allow_web_remote' ELSE NULL END,
        jsonb_build_object(
            'dashboard', true,
            'generate_key', true,
            'license_keys', true,
            'telegram_bot', false,
            'account_settings', true,
            'allow_custom_apps', false
        )
    );

    INSERT INTO public.rymon_accounts (
        id, username, password_hash, email, role, balance, uplink, referral_code, status, expires_at, permissions
    ) VALUES (
        v_new_id, v_clean_user, extensions.crypt(TRIM(p_password), extensions.gen_salt('bf', 8)),
        v_clean_email, v_ref.target_role, v_ref.initial_balance, v_ref.created_by, v_clean_code, 'ACTIVE', v_exp, v_perms
    );

    v_session_token := encode(extensions.gen_random_bytes(32), 'hex');
    INSERT INTO public.rymon_sessions (account_id, session_token, expires_at)
    VALUES (v_new_id, v_session_token, now() + INTERVAL '7 days');

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('New ' || UPPER(v_ref.target_role) || ' Registered', 'REFERRAL_REGISTER', '@' || v_clean_user || ' joined via ' || v_clean_code || ' (Uplink: @' || v_ref.created_by || ')', v_clean_user, 'SUCCESS');

    SELECT jsonb_build_object(
        'id', id, 'username', username, 'email', email, 'role', role,
        'balance', balance, 'uplink', uplink, 'status', status, 'expires_at', expires_at,
        'permissions', permissions, 'session_token', v_session_token
    ) INTO v_user_obj FROM public.rymon_accounts WHERE id = v_new_id;

    RETURN jsonb_build_object(
        'success', true,
        'user', v_user_obj,
        'message', 'Registered successfully as ' || UPPER(v_ref.target_role) || ' (' || COALESCE(v_ref.subscription_days, 30) || ' Days Subscription)!'
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_register_with_referral(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_register_with_referral(TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 21. Single-table scheduled maintenance (pg_cron runs every 15 minutes)
CREATE OR REPLACE FUNCTION public.rpc_rymon_run_maintenance()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $maint$
BEGIN
    UPDATE public.rymon_licenses
    SET status = 'EXPIRED',
        last_heartbeat = NULL,
        updated_at = now()
    WHERE status = 'ACTIVE'
      AND is_paused = false
      AND expires_at IS NOT NULL
      AND expires_at <= now();

    DELETE FROM public.rymon_sessions WHERE expires_at < (now() - INTERVAL '1 day');
    DELETE FROM public.rymon_activities WHERE created_at < (now() - INTERVAL '90 days');
END;
$maint$;
REVOKE ALL ON FUNCTION public.rpc_rymon_run_maintenance() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_run_maintenance() TO service_role;

-- 22. Drop obsolete VIP / Streamer Controls RPCs & table
DROP FUNCTION IF EXISTS public.rpc_rymon_get_streamer_controls(TEXT, INT);
DROP FUNCTION IF EXISTS public.rpc_rymon_get_streamer_controls();
DROP FUNCTION IF EXISTS public.rpc_rymon_sweep_offline_players();
DROP TABLE IF EXISTS public.rymon_streamer_controls;

COMMIT;

NOTIFY pgrst, 'reload schema';
