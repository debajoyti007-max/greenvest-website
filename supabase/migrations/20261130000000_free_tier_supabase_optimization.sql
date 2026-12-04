-- ==============================================================================
-- SUPABASE FREE TIER OPTIMIZATION MIGRATION
-- Target Project: zvjqpigduyvczidzafus
-- Objectives:
--   1. Add functional & partial B-tree indexes matching LOWER()/UPPER() RPC filters
--   2. Throttle heartbeat UPDATEs in rpc_rymon_verify_license (60s write cooldown)
--   3. Deploy read-only rpc_rymon_check_status & sanitized rpc_rymon_public_boot_config
--   4. Add p_limit / p_offset bounds on rpc_rymon_get_licenses (preserving 3-arg callers)
--   5. Auto-prune stale keys in hwid_reset_daily_log & old activities/sessions
--   6. Add owner/admin rpc_rymon_get_db_health for live 500MB quota monitoring
-- ==============================================================================

-- 1. Functional & Partial Indexes (eliminates sequential scans on case-insensitive queries)
CREATE INDEX IF NOT EXISTS idx_rymon_accounts_lower_username
    ON public.rymon_accounts (LOWER(username));

CREATE INDEX IF NOT EXISTS idx_rymon_accounts_lower_uplink
    ON public.rymon_accounts (LOWER(uplink));

CREATE INDEX IF NOT EXISTS idx_rymon_licenses_upper_key
    ON public.rymon_licenses (UPPER(license_key));

CREATE INDEX IF NOT EXISTS idx_rymon_licenses_lower_creator_created
    ON public.rymon_licenses (LOWER(creator_username), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rymon_licenses_active_expires
    ON public.rymon_licenses (expires_at)
    WHERE status = 'ACTIVE' AND expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rymon_licenses_expired_cutoff
    ON public.rymon_licenses (expires_at)
    WHERE status = 'EXPIRED' AND expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rymon_activities_lower_actor_created
    ON public.rymon_activities (LOWER(actor_username), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rymon_activities_created_desc
    ON public.rymon_activities (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rymon_sessions_expires_at
    ON public.rymon_sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_rymon_streamer_controls_lower_creator
    ON public.rymon_streamer_controls (LOWER(creator));

CREATE INDEX IF NOT EXISTS idx_rymon_streamer_controls_active_expires
    ON public.rymon_streamer_controls (expires_at)
    WHERE is_active = true AND expires_at IS NOT NULL;

-- 2. Internal helper to prune >24h entries from hwid_reset_daily_log JSONB
CREATE OR REPLACE FUNCTION public.fn_rymon_prune_hwid_log(
    p_log JSONB,
    p_cutoff_ms BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    v_res JSONB := '{}'::jsonb;
    v_rec RECORD;
    v_recent BIGINT[];
BEGIN
    IF p_log IS NULL OR jsonb_typeof(p_log) != 'object' THEN
        RETURN '{}'::jsonb;
    END IF;

    FOR v_rec IN SELECT key, value FROM jsonb_each(p_log) LOOP
        IF jsonb_typeof(v_rec.value) = 'array' THEN
            v_recent := ARRAY(
                SELECT elem::BIGINT
                FROM jsonb_array_elements_text(v_rec.value) AS elem
                WHERE elem ~ '^\d+$' AND elem::BIGINT > p_cutoff_ms
            );
            IF COALESCE(array_length(v_recent, 1), 0) > 0 THEN
                v_res := jsonb_set(v_res, ARRAY[v_rec.key], to_jsonb(v_recent), true);
            END IF;
        END IF;
    END LOOP;

    RETURN v_res;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_rymon_prune_hwid_log(JSONB, BIGINT) FROM PUBLIC, anon, authenticated;

-- 3. Sanitized Public Boot Config RPC for Edge Gateway (strips secrets)
CREATE OR REPLACE FUNCTION public.rpc_rymon_public_boot_config()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_apps_raw JSONB := '[]'::jsonb;
    v_apps_sanitized JSONB := '[]'::jsonb;
    v_policy JSONB := '{}'::jsonb;
BEGIN
    SELECT COALESCE(value, '[]'::jsonb) INTO v_apps_raw
    FROM public.rymon_system_config
    WHERE key = 'registered_apps'
    LIMIT 1;

    IF jsonb_typeof(v_apps_raw) = 'array' THEN
        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', COALESCE(elem->>'id', ''),
                    'name', COALESCE(elem->>'name', ''),
                    'status', COALESCE(NULLIF(TRIM(COALESCE(elem->>'status', '')), ''), 'ACTIVE'),
                    'version', COALESCE(NULLIF(TRIM(COALESCE(elem->>'version', '')), ''), '1.0.0'),
                    'download_url', COALESCE(elem->>'download_url', ''),
                    'announcement', COALESCE(elem->>'announcement', '')
                )
            ) FILTER (WHERE TRIM(COALESCE(elem->>'name', '')) != ''),
            '[]'::jsonb
        )
        INTO v_apps_sanitized
        FROM jsonb_array_elements(v_apps_raw) AS elem;
    END IF;

    SELECT COALESCE(value, '{}'::jsonb) INTO v_policy
    FROM public.rymon_system_config
    WHERE key = 'sovereign_security_policy'
    LIMIT 1;

    RETURN jsonb_build_object(
        'apps', v_apps_sanitized,
        'policy', jsonb_build_object(
            'apk_force_update', COALESCE((v_policy->>'apk_force_update')::BOOLEAN, false),
            'apk_latest_version', COALESCE(v_policy->>'apk_latest_version', ''),
            'apk_min_version', COALESCE(v_policy->>'apk_min_version', ''),
            'apk_release_notes', COALESCE(v_policy->>'apk_release_notes', '')
        ),
        'server_now', now()
    );
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_public_boot_config() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_public_boot_config() TO anon, authenticated, service_role;

-- 4. Read-Only Heartbeat / Status Check RPC (zero DB writes, never activates WAITING keys)
CREATE OR REPLACE FUNCTION public.rpc_rymon_check_status(
    p_license_key TEXT,
    p_hwid        TEXT DEFAULT ''::TEXT,
    p_game        TEXT DEFAULT ''::TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_clean_key         TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_clean_hwid        TEXT := TRIM(COALESCE(p_hwid, ''));
    v_norm_hwid         TEXT := public.fn_rymon_normalize_hwid(v_clean_hwid);
    v_req_game          TEXT := TRIM(COALESCE(p_game, ''));
    v_lic               public.rymon_licenses%ROWTYPE;
    v_lic_game          TEXT;
    v_effective_app     TEXT;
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

    BEGIN
        SELECT value->>'game_facade' INTO v_gf
        FROM public.rymon_system_config
        WHERE key = 'sovereign_security_policy';
    EXCEPTION WHEN OTHERS THEN
        v_gf := '0xAD68E18';
    END;
    IF v_gf IS NULL OR v_gf = '' THEN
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
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 5. Throttle heartbeat UPDATEs in rpc_rymon_verify_license (writes only if >= 60s stale or state changes)
CREATE OR REPLACE FUNCTION public.rpc_rymon_verify_license(
    p_license_key TEXT,
    p_hwid        TEXT DEFAULT ''::TEXT,
    p_game        TEXT DEFAULT ''::TEXT,
    p_secret      TEXT DEFAULT ''::TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
                -- Write cooldown: update heartbeat at most once per 60s on steady active sessions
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

    BEGIN
        SELECT value->>'game_facade' INTO v_gf
        FROM public.rymon_system_config
        WHERE key = 'sovereign_security_policy';
    EXCEPTION WHEN OTHERS THEN
        v_gf := '0xAD68E18';
    END;
    IF v_gf IS NULL OR v_gf = '' THEN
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
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 6. Bound rpc_rymon_get_licenses with backward-compatible defaulted p_limit / p_offset
DROP FUNCTION IF EXISTS public.rpc_rymon_get_licenses(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_rymon_get_licenses(TEXT, TEXT, TEXT, INT, INT);
CREATE OR REPLACE FUNCTION public.rpc_rymon_get_licenses(
    p_actor_username TEXT DEFAULT '',
    p_actor_password TEXT DEFAULT '',
    p_session_token  TEXT DEFAULT '',
    p_limit          INT  DEFAULT 1000,
    p_offset         INT  DEFAULT 0
)
RETURNS SETOF public.rymon_licenses
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_lim   INT := GREATEST(1, LEAST(2000, COALESCE(p_limit, 1000)));
    v_off   INT := GREATEST(0, COALESCE(p_offset, 0));
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL OR v_actor.role = 'streamer' THEN
        RETURN;
    END IF;

    IF LOWER(v_actor.username) = 'debajoyti' THEN
        RETURN QUERY
        SELECT * FROM public.rymon_licenses
        ORDER BY created_at DESC
        LIMIT v_lim OFFSET v_off;
        RETURN;
    END IF;

    IF v_actor.role IN ('owner', 'admin') THEN
        RETURN QUERY
        WITH RECURSIVE downline AS (
            SELECT LOWER(username) AS uname FROM public.rymon_accounts WHERE LOWER(username) = LOWER(v_actor.username)
            UNION ALL
            SELECT LOWER(a.username) FROM public.rymon_accounts a INNER JOIN downline d ON LOWER(a.uplink) = d.uname
            WHERE LOWER(a.username) != 'debajoyti'
        )
        SELECT l.*
        FROM public.rymon_licenses l
        WHERE LOWER(l.creator_username) IN (SELECT uname FROM downline)
          AND LOWER(l.creator_username) != 'debajoyti'
        ORDER BY l.created_at DESC
        LIMIT v_lim OFFSET v_off;
        RETURN;
    END IF;

    RETURN QUERY
    SELECT * FROM public.rymon_licenses
    WHERE LOWER(creator_username) = LOWER(v_actor.username)
    ORDER BY created_at DESC
    LIMIT v_lim OFFSET v_off;
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_get_licenses(TEXT, TEXT, TEXT, INT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_get_licenses(TEXT, TEXT, TEXT, INT, INT) TO anon, authenticated, service_role;

-- 7. Prune stale (>24h) keys inside hwid_reset_daily_log during HWID resets
CREATE OR REPLACE FUNCTION public.rpc_rymon_reset_hwid(
    p_license_key    TEXT,
    p_actor_username TEXT DEFAULT 'rymon',
    p_session_token  TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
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

    SELECT value INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
    SELECT COALESCE(value, '{}'::jsonb) INTO v_log_map FROM public.rymon_system_config WHERE key = 'hwid_reset_daily_log';
    v_log_map := public.fn_rymon_prune_hwid_log(v_log_map, v_now_ms - 86400000);
    v_daily_limit := GREATEST(0, COALESCE((v_policy->>'reseller_hwid_limit_per_day')::INT, 2));

    IF v_actor.role = 'reseller' AND v_daily_limit > 0 THEN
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
    ELSIF v_actor.role IN ('owner', 'admin') THEN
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
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_reset_hwid(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_reset_hwid(TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rpc_rymon_self_reset_hwid(
    p_license_key TEXT,
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_clean_key TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_lic public.rymon_licenses%ROWTYPE;
    v_actor public.rymon_accounts%ROWTYPE;
    v_is_override BOOLEAN := false;
    v_policy JSONB := '{}'::jsonb;
    v_log_map JSONB := '{}'::jsonb;
    v_allow_client BOOLEAN := true;
    v_daily_limit INT := 1;
    v_now_ms BIGINT := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    v_recent BIGINT[];
    v_used INT := 0;
    v_remaining INT := 0;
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

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' not found.');
    END IF;
    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', v_daily_limit, 'dailyLimit', v_daily_limit, 'message', 'Key ' || v_clean_key || ' is BANNED and cannot be reset.');
    END IF;
    IF v_lic.status = 'EXPIRED' OR (v_lic.expires_at IS NOT NULL AND v_lic.expires_at <= now()) THEN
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
    VALUES ('hwid_reset_daily_log', v_log_map, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

    v_next_status := CASE WHEN COALESCE(v_lic.is_paused, false) THEN 'PAUSED' WHEN v_lic.expires_at IS NOT NULL THEN 'ACTIVE' ELSE 'WAITING' END;

    UPDATE public.rymon_licenses
    SET device_hwid = '', devices_used = 0, status = v_next_status, updated_at = now()
    WHERE id = v_lic.id;

    UPDATE public.rymon_streamer_controls
    SET device_hwid = '', devices_used = 0, is_online = false, updated_at = now()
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
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_self_reset_hwid(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_self_reset_hwid(TEXT, TEXT) TO anon, authenticated, service_role;

-- 8. Expand rpc_rymon_purge_expired_keys to also prune old activities, expired sessions, and stale HWID logs
CREATE OR REPLACE FUNCTION public.rpc_rymon_purge_expired_keys(
    p_days_retention INT DEFAULT 60,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_days INT := GREATEST(1, COALESCE(p_days_retention, 60));
    v_cutoff TIMESTAMPTZ := now() - (v_days || ' days')::INTERVAL;
    v_now_ms BIGINT := (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    v_del_keys INT := 0;
    v_del_ctrls INT := 0;
    v_del_acts INT := 0;
    v_del_sessions INT := 0;
    v_log_map JSONB := '{}'::jsonb;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL OR (v_actor.role != 'owner' AND LOWER(v_actor.username) != 'debajoyti') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Owner access required.');
    END IF;

    DELETE FROM public.rymon_licenses
    WHERE status = 'EXPIRED' AND expires_at IS NOT NULL AND expires_at < v_cutoff;
    GET DIAGNOSTICS v_del_keys = ROW_COUNT;

    DELETE FROM public.rymon_streamer_controls c
    WHERE NOT EXISTS (SELECT 1 FROM public.rymon_licenses l WHERE l.license_key = c.license_key);
    GET DIAGNOSTICS v_del_ctrls = ROW_COUNT;

    DELETE FROM public.rymon_activities
    WHERE created_at < v_cutoff;
    GET DIAGNOSTICS v_del_acts = ROW_COUNT;

    DELETE FROM public.rymon_sessions
    WHERE expires_at <= now();
    GET DIAGNOSTICS v_del_sessions = ROW_COUNT;

    SELECT COALESCE(value, '{}'::jsonb) INTO v_log_map
    FROM public.rymon_system_config
    WHERE key = 'hwid_reset_daily_log';
    UPDATE public.rymon_system_config
    SET value = public.fn_rymon_prune_hwid_log(v_log_map, v_now_ms - 86400000),
        updated_at = now()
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
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_purge_expired_keys(INT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_purge_expired_keys(INT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 9. Live Database Storage Health RPC for Owner/Admin Free-Tier Gauge
CREATE OR REPLACE FUNCTION public.rpc_rymon_get_db_health(
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_db_bytes BIGINT := 0;
    v_db_mb NUMERIC := 0;
    v_quota_mb CONSTANT NUMERIC := 500.0;
    v_lic_count BIGINT := 0;
    v_exp_count BIGINT := 0;
    v_act_count BIGINT := 0;
    v_sess_count BIGINT := 0;
    v_acc_count BIGINT := 0;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL OR v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized');
    END IF;

    v_db_bytes := pg_database_size(current_database());
    v_db_mb := ROUND((v_db_bytes::NUMERIC / (1024.0 * 1024.0)), 2);

    SELECT COUNT(*), COUNT(*) FILTER (WHERE status = 'EXPIRED' OR (expires_at IS NOT NULL AND expires_at < now()))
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
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_get_db_health(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_get_db_health(TEXT) TO anon, authenticated, service_role;
