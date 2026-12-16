-- ==============================================================================
-- MIGRATION: 20261216000000_fix_user_lifecycle_cascades_and_bulk_control.sql
-- Purpose:
--   1. Cascade user deletion (rpc_rymon_delete_account): permanently deletes
--      all license keys created by the deleted account, clears sessions, cleans
--      user_custom_prices & telegram_reseller_bindings, and optionally cascades
--      or reparents downline accounts so zero orphaned accounts/keys remain.
--   2. Enforce creator account lifecycle (deleted / banned / expired Admin or
--      Reseller) consistently across fn_rymon_creator_block_reason,
--      rpc_rymon_verify_license, rpc_rymon_check_status, rpc_rymon_verify_web_key,
--      and rpc_rymon_self_reset_hwid.
--   3. Freeze & unfreeze seller keys cleanly via pause_reason ('ACCOUNT_BANNED'
--      vs 'ACCOUNT_EXPIRED' vs manual NULL) across rpc_rymon_ban_unban,
--      rpc_rymon_renew_subscription, rpc_rymon_run_maintenance, and manual
--      pause/resume RPCs so manual pauses stay preserved and heartbeats clear.
--   4. Add rpc_rymon_bulk_ban_keys for per-user / scoped Ban All & Unban All.
--   5. Ensure rpc_rymon_register_account exists (service_role only) with salted
--      bcrypt hashing for Telegram Bot reseller provisioning.
-- ==============================================================================

BEGIN;

-- 1. Track system-driven pause reasons separately from manual key pauses
ALTER TABLE IF EXISTS public.rymon_licenses
    ADD COLUMN IF NOT EXISTS pause_reason TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_rymon_licenses_creator_lower
    ON public.rymon_licenses (LOWER(creator_username));

-- 2. Shared Creator Account Access Guard (deleted, banned/suspended, or expired seller/admin)
CREATE OR REPLACE FUNCTION public.fn_rymon_creator_block_reason(
    p_creator_username TEXT,
    p_policy           JSONB DEFAULT '{}'::jsonb
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_creator    TEXT := LOWER(TRIM(COALESCE(p_creator_username, '')));
    v_auto_pause BOOLEAN := COALESCE((p_policy->>'auto_pause_keys_on_reseller_expiry')::BOOLEAN, true);
    v_acc        public.rymon_accounts%ROWTYPE;
BEGIN
    IF v_creator IN ('', 'rymon', 'system') THEN
        RETURN NULL;
    END IF;

    SELECT * INTO v_acc
    FROM public.rymon_accounts
    WHERE LOWER(username) = v_creator
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN 'Creator account (@' || COALESCE(NULLIF(TRIM(p_creator_username), ''), v_creator) || ') was deleted — license disabled.';
    END IF;

    IF LOWER(v_acc.username) != 'debajoyti' AND UPPER(COALESCE(v_acc.status, 'ACTIVE')) != 'ACTIVE' THEN
        RETURN 'Seller account (@' || v_acc.username || ') is banned/suspended — license disabled.';
    END IF;

    IF v_acc.role != 'owner'
       AND v_auto_pause
       AND v_acc.expires_at IS NOT NULL
       AND v_acc.expires_at <= clock_timestamp() THEN
        RETURN 'Seller subscription expired — license paused until @' || v_acc.username || ' renews.';
    END IF;

    RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_creator_block_reason(TEXT, JSONB) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_rymon_is_creator_sub_paused(
    p_creator_username TEXT,
    p_policy           JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
    RETURN public.fn_rymon_creator_block_reason(p_creator_username, p_policy) IS NOT NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_is_creator_sub_paused(TEXT, JSONB) FROM PUBLIC, anon, authenticated;

-- 3. Service-role Account Provisioning Helper (used by Telegram Bot /givereseller)
DROP FUNCTION IF EXISTS public.rpc_rymon_register_account(TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, INT);
CREATE OR REPLACE FUNCTION public.rpc_rymon_register_account(
    p_username          TEXT,
    p_password          TEXT,
    p_email             TEXT    DEFAULT '',
    p_role              TEXT    DEFAULT 'reseller',
    p_initial_balance   NUMERIC DEFAULT 0,
    p_uplink            TEXT    DEFAULT 'debajoyti',
    p_referral_code     TEXT    DEFAULT '',
    p_subscription_days INT     DEFAULT 30
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_clean_user  TEXT := LOWER(TRIM(COALESCE(p_username, '')));
    v_clean_pass  TEXT := TRIM(COALESCE(p_password, ''));
    v_clean_role  TEXT := CASE WHEN LOWER(TRIM(COALESCE(p_role, 'reseller'))) = 'admin' THEN 'admin' ELSE 'reseller' END;
    v_clean_email TEXT;
    v_sub_days    INT := CASE WHEN p_subscription_days = 60 THEN 60 ELSE 30 END;
    v_init_bal    NUMERIC := GREATEST(0, COALESCE(p_initial_balance, 0));
    v_uplink      TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_uplink, '')), ''), 'debajoyti');
    v_new_id      UUID := gen_random_uuid();
    v_now         TIMESTAMPTZ := clock_timestamp();
    v_exp         TIMESTAMPTZ := v_now + (v_sub_days || ' days')::INTERVAL;
    v_perms       JSONB := jsonb_build_object(
        'dashboard', true,
        'generate_key', true,
        'license_keys', true,
        'telegram_bot', false,
        'account_settings', true,
        'allow_custom_apps', false
    );
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden: service_role access required.');
    END IF;
    IF LENGTH(v_clean_user) < 3 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Username must be at least 3 characters.');
    END IF;
    IF LENGTH(v_clean_pass) < 4 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Password must be at least 4 characters.');
    END IF;
    IF v_clean_user IN ('debajoyti', 'rymon', 'ryzen', 'root', 'admin', 'system') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Reserved username cannot be registered.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.rymon_accounts WHERE LOWER(username) = v_clean_user) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Username already exists.');
    END IF;

    v_clean_email := COALESCE(NULLIF(TRIM(COALESCE(p_email, '')), ''), v_clean_user || '@greenvest.shop');

    INSERT INTO public.rymon_accounts (
        id, username, password_hash, email, role, balance, uplink, referral_code, status, expires_at, permissions
    ) VALUES (
        v_new_id, v_clean_user, extensions.crypt(v_clean_pass, extensions.gen_salt('bf', 8)),
        v_clean_email, v_clean_role, v_init_bal, v_uplink, COALESCE(p_referral_code, ''), 'ACTIVE', v_exp, v_perms
    );

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Reseller Provisioned', 'MODERATION', 'Provisioned @' || v_clean_user || ' (' || UPPER(v_clean_role) || ', ' || v_sub_days || 'D)', v_uplink, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'id', v_new_id, 'username', v_clean_user, 'expires_at', v_exp);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_register_account(TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_register_account(TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, INT) TO service_role;

-- 4. Update License Verification RPC to enforce full creator lifecycle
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
    v_block_reason      TEXT := NULL;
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

    v_block_reason := public.fn_rymon_creator_block_reason(v_lic.creator_username, v_policy);
    IF v_block_reason IS NOT NULL THEN
        IF v_lic.last_heartbeat IS NOT NULL THEN
            UPDATE public.rymon_licenses
            SET last_heartbeat = NULL,
                updated_at = v_now
            WHERE id = v_lic.id;
        END IF;
        RETURN jsonb_build_object(
            'valid', false,
            'is_paused', true,
            'error', v_block_reason
        );
    END IF;

    IF COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN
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
            pause_reason = NULL,
            updated_at = v_now
        WHERE id = v_lic.id;

        v_lic.status := 'ACTIVE';
        v_lic.expires_at := v_calc_expiry;
        v_lic.devices_used := 1;
        v_lic.device_hwid := v_clean_hwid;
    ELSE
        IF v_lic.expires_at <= v_now THEN
            IF v_lic.status != 'EXPIRED' OR v_lic.last_heartbeat IS NOT NULL THEN
                UPDATE public.rymon_licenses
                SET status = 'EXPIRED',
                    last_heartbeat = NULL,
                    pause_reason = NULL,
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

-- 5. Update Read-Only Check Status RPC to enforce full creator lifecycle & edge policy fast-path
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
    v_edge_secret_ok    BOOLEAN := false;
    v_block_reason      TEXT := NULL;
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

    v_edge_secret_ok := (auth.role() IS NOT DISTINCT FROM 'service_role')
                        AND COALESCE(p_edge_verified_app, false)
                        AND v_req_game != '';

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
    END IF;

    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'License key has been revoked/banned by administrator.');
    END IF;

    v_block_reason := public.fn_rymon_creator_block_reason(v_lic.creator_username, v_policy);
    IF v_block_reason IS NOT NULL THEN
        RETURN jsonb_build_object(
            'valid', false,
            'is_paused', true,
            'error', v_block_reason
        );
    END IF;

    IF COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN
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

    IF v_lic.expires_at <= v_now THEN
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
REVOKE ALL ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB) TO anon, authenticated, service_role;

-- 6. Web Key Login Portal Verification: enforce creator lifecycle as well
CREATE OR REPLACE FUNCTION public.rpc_rymon_verify_web_key(p_license_key TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_clean_key    TEXT := UPPER(TRIM(COALESCE(p_license_key, '')));
    v_lic          public.rymon_licenses%ROWTYPE;
    v_lic_game     TEXT;
    v_now          TIMESTAMPTZ := clock_timestamp();
    v_is_paused    BOOLEAN := FALSE;
    v_policy       JSONB := '{}'::jsonb;
    v_block_reason TEXT := NULL;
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

    SELECT COALESCE(NULLIF(value, 'null'::jsonb), '{}'::jsonb) INTO v_policy
    FROM public.rymon_system_config
    WHERE key = 'sovereign_security_policy';

    v_block_reason := public.fn_rymon_creator_block_reason(v_lic.creator_username, COALESCE(v_policy, '{}'::jsonb));
    IF v_block_reason IS NOT NULL THEN
        RETURN jsonb_build_object('valid', false, 'error', v_block_reason);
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
REVOKE ALL ON FUNCTION public.rpc_rymon_verify_web_key(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_verify_web_key(TEXT) TO anon, authenticated, service_role;

-- 7. Client Self-Service HWID Reset: respect creator account lifecycle for non-overrides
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
    v_block_reason TEXT := NULL;
BEGIN
    IF v_clean_key = '' THEN
        RETURN jsonb_build_object('success', false, 'message', 'Please enter a valid license key.');
    END IF;

    SELECT value INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
    v_policy := COALESCE(v_policy, '{}'::jsonb);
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

    IF NOT v_is_override THEN
        v_block_reason := public.fn_rymon_creator_block_reason(v_lic.creator_username, v_policy);
        IF v_block_reason IS NOT NULL THEN
            RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', v_block_reason);
        END IF;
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

-- 8. Cascade User Deletion: permanently wipe keys, sessions, custom prices & TG bindings
DROP FUNCTION IF EXISTS public.rpc_rymon_delete_account(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_rymon_delete_account(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_rymon_delete_account(TEXT, TEXT, TEXT, BOOLEAN);
CREATE OR REPLACE FUNCTION public.rpc_rymon_delete_account(
    p_target_username   TEXT,
    p_actor_username    TEXT    DEFAULT 'debajoyti',
    p_session_token     TEXT    DEFAULT '',
    p_cascade_downlines BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor            public.rymon_accounts%ROWTYPE;
    v_target           public.rymon_accounts%ROWTYPE;
    v_now              TIMESTAMPTZ := clock_timestamp();
    v_target_ids       UUID[] := ARRAY[]::UUID[];
    v_target_names     TEXT[] := ARRAY[]::TEXT[];
    v_deleted_keys     INT := 0;
    v_deleted_accounts INT := 0;
    v_reparented       INT := 0;
    v_prices_map       JSONB := '{}'::jsonb;
    v_tg_map           JSONB := '{}'::jsonb;
    v_new_prices       JSONB := '{}'::jsonb;
    v_new_tg           JSONB := '{}'::jsonb;
    v_entry            RECORD;
    v_lower_key        TEXT;
    v_matched_user     BOOLEAN;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status != 'ACTIVE' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Session revoked or account banned.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only Owner or Admin can delete accounts.');
    END IF;

    SELECT * INTO v_target
    FROM public.rymon_accounts
    WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_target_username, '')))
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Account not found.');
    END IF;

    IF LOWER(v_target.username) = 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Protected: Root Owner account cannot be deleted.');
    END IF;
    IF LOWER(v_target.username) = LOWER(v_actor.username) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Protected: You cannot delete your own account.');
    END IF;
    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF v_target.role = 'owner' OR LOWER(v_target.username) = 'ryzen' THEN
            RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Only Root Founder (debajoyti) can delete Owner accounts.');
        END IF;
        IF NOT public.fn_rymon_is_in_downline(v_actor.username, v_target.username, false) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: @' || v_target.username || ' is not under your downline.');
        END IF;
    END IF;

    IF p_cascade_downlines THEN
        WITH RECURSIVE doomed_tree AS (
            SELECT id, LOWER(username) AS uname
            FROM public.rymon_accounts
            WHERE id = v_target.id
            UNION ALL
            SELECT c.id, LOWER(c.username)
            FROM public.rymon_accounts c
            JOIN doomed_tree dt ON LOWER(c.uplink) = dt.uname
            WHERE LOWER(c.username) NOT IN ('debajoyti', 'ryzen')
              AND c.id != v_actor.id
        )
        SELECT ARRAY_AGG(id), ARRAY_AGG(uname)
        INTO v_target_ids, v_target_names
        FROM doomed_tree;
    ELSE
        v_target_ids := ARRAY[v_target.id];
        v_target_names := ARRAY[LOWER(v_target.username)];
    END IF;

    -- Lock & purge all licenses created by deleted account(s) so none stay active
    DELETE FROM public.rymon_licenses
    WHERE LOWER(creator_username) = ANY(v_target_names);
    GET DIAGNOSTICS v_deleted_keys = ROW_COUNT;

    -- If not cascading sub-accounts, reparent direct downlines cleanly to an existing uplink or actor
    IF NOT p_cascade_downlines THEN
        UPDATE public.rymon_accounts
        SET uplink = CASE
                WHEN NULLIF(TRIM(COALESCE(v_target.uplink, '')), '') IS NOT NULL
                     AND LOWER(v_target.uplink) != LOWER(v_target.username)
                     AND EXISTS (
                         SELECT 1 FROM public.rymon_accounts u
                         WHERE LOWER(u.username) = LOWER(v_target.uplink)
                           AND u.id != ALL(v_target_ids)
                     )
                THEN v_target.uplink
                ELSE v_actor.username
            END,
            updated_at = v_now
        WHERE LOWER(uplink) = LOWER(v_target.username)
          AND LOWER(username) != 'debajoyti'
          AND id != v_target.id;
        GET DIAGNOSTICS v_reparented = ROW_COUNT;
    END IF;

    -- Immediately kill live sessions & delete target account row(s)
    DELETE FROM public.rymon_sessions WHERE account_id = ANY(v_target_ids);
    DELETE FROM public.rymon_accounts WHERE id = ANY(v_target_ids);
    GET DIAGNOSTICS v_deleted_accounts = ROW_COUNT;

    -- Scrub orphaned user_custom_prices & telegram_reseller_bindings entries
    SELECT value INTO v_prices_map FROM public.rymon_system_config WHERE key = 'user_custom_prices' FOR UPDATE;
    IF v_prices_map IS NOT NULL AND jsonb_typeof(v_prices_map) = 'object' THEN
        FOR v_entry IN SELECT key, value FROM jsonb_each(v_prices_map) LOOP
            v_lower_key := LOWER(v_entry.key);
            v_matched_user := (v_lower_key = ANY(v_target_names)) OR (split_part(v_lower_key, '::', 1) = ANY(v_target_names));
            IF NOT v_matched_user THEN
                v_new_prices := v_new_prices || jsonb_build_object(v_entry.key, v_entry.value);
            END IF;
        END LOOP;
        UPDATE public.rymon_system_config SET value = v_new_prices, updated_at = v_now WHERE key = 'user_custom_prices';
    END IF;

    SELECT value INTO v_tg_map FROM public.rymon_system_config WHERE key = 'telegram_reseller_bindings' FOR UPDATE;
    IF v_tg_map IS NOT NULL AND jsonb_typeof(v_tg_map) = 'object' THEN
        FOR v_entry IN SELECT key, value FROM jsonb_each(v_tg_map) LOOP
            IF NOT (LOWER(COALESCE(v_entry.value->>'username', '')) = ANY(v_target_names)) THEN
                v_new_tg := v_new_tg || jsonb_build_object(v_entry.key, v_entry.value);
            END IF;
        END LOOP;
        UPDATE public.rymon_system_config SET value = v_new_tg, updated_at = v_now WHERE key = 'telegram_reseller_bindings';
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        'Account Deleted',
        'MODERATION',
        'Deleted @' || v_target.username || ' (' || UPPER(v_target.role) || ', ' || v_deleted_accounts || ' acc, ' || v_deleted_keys || ' keys purged' || CASE WHEN v_reparented > 0 THEN ', ' || v_reparented || ' downline reassigned' ELSE '' END || ') by @' || v_actor.username,
        v_actor.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'deleted_accounts_count', v_deleted_accounts,
        'deleted_keys_count', v_deleted_keys,
        'reparented_count', v_reparented,
        'message', 'Deleted @' || v_target.username || ' and permanently purged ' || v_deleted_keys || ' license key(s).'
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_delete_account(TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_delete_account(TEXT, TEXT, TEXT, BOOLEAN) TO anon, authenticated, service_role;

-- 9. Toggle Pause / Resume Single Key: prevent unpausing keys owned by blocked/expired sellers & clear pause_reason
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
    v_policy          JSONB := '{}'::jsonb;
    v_block_reason    TEXT := NULL;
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

    v_new_paused := COALESCE(p_expected_paused, NOT COALESCE(v_curr_paused, false));
    IF NOT v_new_paused THEN
        SELECT COALESCE(NULLIF(value, 'null'::jsonb), '{}'::jsonb) INTO v_policy
        FROM public.rymon_system_config
        WHERE key = 'sovereign_security_policy';
        v_block_reason := public.fn_rymon_creator_block_reason(v_lic.creator_username, COALESCE(v_policy, '{}'::jsonb));
        IF v_block_reason IS NOT NULL THEN
            RETURN jsonb_build_object('success', false, 'message', 'Cannot resume key: ' || v_block_reason);
        END IF;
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
        pause_reason = NULL,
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

-- 10. Bulk Pause / Resume Keys: respect creator account blocks when resuming & clear pause_reason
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
    v_actor        public.rymon_accounts%ROWTYPE;
    v_filter       TEXT := NULLIF(LOWER(TRIM(COALESCE(p_creator_filter, ''))), '');
    v_now          TIMESTAMPTZ;
    v_locked_ids   BIGINT[] := ARRAY[]::BIGINT[];
    v_affected     INT := 0;
    v_policy       JSONB := '{}'::jsonb;
    v_block_reason TEXT := NULL;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized.');
    END IF;
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status != 'ACTIVE' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Session revoked or account banned.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin', 'reseller') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied.');
    END IF;

    SELECT COALESCE(NULLIF(value, 'null'::jsonb), '{}'::jsonb) INTO v_policy
    FROM public.rymon_system_config
    WHERE key = 'sovereign_security_policy';
    v_policy := COALESCE(v_policy, '{}'::jsonb);

    IF NOT p_pause_state AND v_filter IS NOT NULL THEN
        v_block_reason := public.fn_rymon_creator_block_reason(v_filter, v_policy);
        IF v_block_reason IS NOT NULL THEN
            RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Cannot resume @' || v_filter || ' keys: ' || v_block_reason);
        END IF;
    END IF;

    SELECT ARRAY_AGG(id ORDER BY id) INTO v_locked_ids
    FROM (
        SELECT l.id
        FROM public.rymon_licenses l
        WHERE l.status != 'BANNED'
          AND (
              (p_pause_state AND l.status != 'WAITING' AND l.expires_at IS NOT NULL AND NOT (COALESCE(l.is_paused, false) OR l.status = 'PAUSED'))
              OR (NOT p_pause_state AND (COALESCE(l.is_paused, false) OR l.status = 'PAUSED') AND public.fn_rymon_creator_block_reason(l.creator_username, v_policy) IS NULL)
          )
          AND (v_filter IS NULL OR LOWER(l.creator_username) = v_filter)
          AND (
              LOWER(v_actor.username) = 'debajoyti'
              OR (LOWER(l.creator_username) != 'debajoyti' AND public.fn_rymon_is_in_downline(v_actor.username, l.creator_username, true))
          )
        ORDER BY l.id
        FOR UPDATE OF l
    ) AS locked_candidates;

    IF COALESCE(array_length(v_locked_ids, 1), 0) = 0 THEN
        RETURN jsonb_build_object('success', true, 'count', 0, 'message', CASE WHEN p_pause_state THEN 'Paused 0 keys.' ELSE 'Resumed 0 keys.' END);
    END IF;

    v_now := clock_timestamp();

    UPDATE public.rymon_licenses
    SET is_paused = p_pause_state,
        paused_at = CASE WHEN p_pause_state THEN v_now ELSE NULL END,
        pause_reason = NULL,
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
    VALUES (
        'Bulk ' || CASE WHEN p_pause_state THEN 'Pause' ELSE 'Resume' END,
        'MODERATION',
        CASE WHEN p_pause_state THEN 'Paused ' ELSE 'Resumed ' END || v_affected || ' key(s)' || CASE WHEN v_filter IS NOT NULL THEN ' for @' || v_filter ELSE '' END || ' by @' || v_actor.username,
        v_actor.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'count', v_affected,
        'message', CASE
            WHEN p_pause_state THEN 'Paused ' || v_affected || ' active key(s)' || CASE WHEN v_filter IS NOT NULL THEN ' (@' || v_filter || ')' ELSE '' END || '.'
            ELSE 'Resumed ' || v_affected || ' paused key(s)' || CASE WHEN v_filter IS NOT NULL THEN ' (@' || v_filter || ')' ELSE '' END || '.'
        END
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_pause_keys(BOOLEAN, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_pause_keys(BOOLEAN, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 11. Bulk Ban / Unban Keys RPC (per-user or scoped)
DROP FUNCTION IF EXISTS public.rpc_rymon_bulk_ban_keys(BOOLEAN, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.rpc_rymon_bulk_ban_keys(
    p_ban_state      BOOLEAN,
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
    IF v_filter = '__all__' THEN
        v_filter := NULL;
    END IF;

    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized.');
    END IF;
    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status != 'ACTIVE' OR (public.fn_rymon_resolve_session(p_session_token, v_actor.username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'count', 0, 'message', 'Unauthorized: Session revoked or account banned.');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied: Only Owners or Admins can bulk ban/unban keys.');
    END IF;

    IF LOWER(v_actor.username) != 'debajoyti' AND v_filter = 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'count', 0, 'message', 'Permission Denied: Root Founder keys are protected.');
    END IF;

    SELECT ARRAY_AGG(id ORDER BY id) INTO v_locked_ids
    FROM (
        SELECT id
        FROM public.rymon_licenses
        WHERE (
            (p_ban_state AND status != 'BANNED')
            OR (NOT p_ban_state AND status = 'BANNED')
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
        RETURN jsonb_build_object(
            'success', true,
            'count', 0,
            'message', CASE
                WHEN p_ban_state THEN 'No unbanned keys found' || CASE WHEN v_filter IS NOT NULL THEN ' for @' || v_filter ELSE '' END || '.'
                ELSE 'No banned keys found' || CASE WHEN v_filter IS NOT NULL THEN ' for @' || v_filter ELSE '' END || '.'
            END
        );
    END IF;

    v_now := clock_timestamp();

    IF p_ban_state THEN
        UPDATE public.rymon_licenses
        SET paused_at = CASE
                WHEN COALESCE(is_paused, false) OR status = 'PAUSED' THEN COALESCE(paused_at, v_now)
                ELSE paused_at
            END,
            is_paused = (COALESCE(is_paused, false) OR status = 'PAUSED'),
            status = 'BANNED',
            last_heartbeat = NULL,
            updated_at = v_now
        WHERE id = ANY(v_locked_ids);
    ELSE
        UPDATE public.rymon_licenses
        SET status = CASE
                WHEN (COALESCE(is_paused, false) OR status = 'PAUSED') AND expires_at IS NOT NULL AND expires_at <= COALESCE(paused_at, v_now) THEN 'EXPIRED'
                WHEN (COALESCE(is_paused, false) OR status = 'PAUSED') THEN 'PAUSED'
                WHEN expires_at IS NULL THEN 'WAITING'
                WHEN expires_at <= v_now THEN 'EXPIRED'
                ELSE 'ACTIVE'
            END,
            is_paused = CASE
                WHEN (COALESCE(is_paused, false) OR status = 'PAUSED') AND (expires_at IS NULL OR expires_at > COALESCE(paused_at, v_now)) THEN true
                ELSE false
            END,
            paused_at = CASE
                WHEN (COALESCE(is_paused, false) OR status = 'PAUSED') AND (expires_at IS NULL OR expires_at > COALESCE(paused_at, v_now)) THEN COALESCE(paused_at, v_now)
                ELSE NULL
            END,
            pause_reason = CASE
                WHEN (COALESCE(is_paused, false) OR status = 'PAUSED') AND (expires_at IS NULL OR expires_at > COALESCE(paused_at, v_now)) THEN pause_reason
                ELSE NULL
            END,
            updated_at = v_now
        WHERE id = ANY(v_locked_ids);
    END IF;
    GET DIAGNOSTICS v_affected = ROW_COUNT;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        'Bulk Key ' || CASE WHEN p_ban_state THEN 'Ban' ELSE 'Unban' END,
        'MODERATION',
        CASE WHEN p_ban_state THEN 'Banned ' ELSE 'Unbanned ' END || v_affected || ' key(s)' || CASE WHEN v_filter IS NOT NULL THEN ' for @' || v_filter ELSE '' END || ' by @' || v_actor.username,
        v_actor.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'count', v_affected,
        'message', CASE
            WHEN p_ban_state THEN 'Banned ' || v_affected || ' key(s)' || CASE WHEN v_filter IS NOT NULL THEN ' (@' || v_filter || ')' ELSE '' END || '.'
            ELSE 'Unbanned ' || v_affected || ' key(s)' || CASE WHEN v_filter IS NOT NULL THEN ' (@' || v_filter || ')' ELSE '' END || '.'
        END
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_bulk_ban_keys(BOOLEAN, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_bulk_ban_keys(BOOLEAN, TEXT, TEXT) TO anon, authenticated, service_role;

-- 12. Ban / Unban User or Key: freeze/clear active keys when banning user, restore ban-frozen keys on unban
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
    v_keys_affected  INT := 0;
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

            -- Freeze seller's currently active keys & clear all active heartbeats immediately
            UPDATE public.rymon_licenses
            SET is_paused = true,
                paused_at = v_now,
                pause_reason = 'ACCOUNT_BANNED',
                status = 'PAUSED',
                last_heartbeat = NULL,
                updated_at = v_now
            WHERE LOWER(creator_username) = LOWER(v_target_acc.username)
              AND status = 'ACTIVE'
              AND COALESCE(is_paused, false) = false
              AND expires_at IS NOT NULL
              AND expires_at > v_now;
            GET DIAGNOSTICS v_keys_affected = ROW_COUNT;

            UPDATE public.rymon_licenses
            SET last_heartbeat = NULL,
                updated_at = v_now
            WHERE LOWER(creator_username) = LOWER(v_target_acc.username)
              AND last_heartbeat IS NOT NULL;
        ELSE
            -- Restore only keys frozen specifically by ACCOUNT_BANNED (preserve manual pauses)
            UPDATE public.rymon_licenses
            SET is_paused = false,
                paused_at = NULL,
                pause_reason = NULL,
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
            WHERE LOWER(creator_username) = LOWER(v_target_acc.username)
              AND status != 'BANNED'
              AND pause_reason = 'ACCOUNT_BANNED';
            GET DIAGNOSTICS v_keys_affected = ROW_COUNT;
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
                pause_reason = CASE WHEN NOT v_next_is_paused THEN NULL ELSE pause_reason END,
                updated_at = v_now
            WHERE id = v_lic.id;
        END IF;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        'Status Change (' || UPPER(p_action) || ')',
        'MODERATION',
        p_type || ' ' || v_clean_target || ' marked as ' || v_status || CASE WHEN LOWER(COALESCE(p_type, '')) = 'user' AND v_keys_affected > 0 THEN ' (' || v_keys_affected || ' keys updated)' ELSE '' END || ' by @' || v_actor.username,
        v_actor.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'status', v_status,
        'keys_affected', v_keys_affected,
        'message', v_clean_target || ' has been ' || v_status || CASE WHEN LOWER(COALESCE(p_type, '')) = 'user' AND v_keys_affected > 0 THEN ' (' || v_keys_affected || ' active key(s) ' || CASE WHEN v_status = 'BANNED' THEN 'paused)' ELSE 'restored)' END ELSE '.' END
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_ban_unban(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_ban_unban(TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- 13. Renew Subscription: restore ACCOUNT_EXPIRED paused keys & un-swept ACTIVE seller keys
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
    v_actor        public.rymon_accounts%ROWTYPE;
    v_target       public.rymon_accounts%ROWTYPE;
    v_now          TIMESTAMPTZ := clock_timestamp();
    v_new_exp      TIMESTAMPTZ;
    v_is_owner     BOOLEAN := FALSE;
    v_days         INT := CASE WHEN p_days = 60 THEN 60 ELSE 30 END;
    v_fee          NUMERIC := 0;
    v_policy       JSONB := '{}'::jsonb;
    v_auto_pause   BOOLEAN := TRUE;
    v_new_bal      NUMERIC;
    v_prev_exp     TIMESTAMPTZ;
    v_unswept_adj  INTERVAL := INTERVAL '0';
    v_restored     INT := 0;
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

    SELECT COALESCE(NULLIF(value, 'null'::jsonb), '{}'::jsonb) INTO v_policy
    FROM public.rymon_system_config
    WHERE key = 'sovereign_security_policy';
    v_policy := COALESCE(v_policy, '{}'::jsonb);
    v_auto_pause := COALESCE((v_policy->>'auto_pause_keys_on_reseller_expiry')::BOOLEAN, true);

    IF NOT v_is_owner THEN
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

    v_prev_exp := v_target.expires_at;
    v_new_exp := LEAST(v_now + INTERVAL '60 days', GREATEST(v_now, COALESCE(v_target.expires_at, v_now)) + (v_days || ' days')::INTERVAL);
    UPDATE public.rymon_accounts
    SET expires_at = v_new_exp, status = 'ACTIVE', updated_at = v_now
    WHERE id = v_target.id;

    -- 1. Restore keys frozen by ACCOUNT_EXPIRED (and legacy pre-migration expired seller pauses not tagged ACCOUNT_BANNED)
    UPDATE public.rymon_licenses
    SET is_paused = false,
        paused_at = NULL,
        pause_reason = NULL,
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
      AND (
          pause_reason IN ('ACCOUNT_EXPIRED', 'ACCOUNT_BANNED')
          OR (
              pause_reason IS NULL
              AND (COALESCE(is_paused, false) = true OR status = 'PAUSED')
              AND v_prev_exp IS NOT NULL
              AND v_prev_exp <= v_now
              AND COALESCE(paused_at, v_prev_exp) >= v_prev_exp
          )
      );
    GET DIAGNOSTICS v_restored = ROW_COUNT;

    -- 2. Also credit frozen downtime on any un-swept ACTIVE keys if seller renewed between cron cycles
    IF v_auto_pause AND v_prev_exp IS NOT NULL AND v_prev_exp < v_now THEN
        v_unswept_adj := GREATEST(INTERVAL '0', v_now - v_prev_exp);
        IF v_unswept_adj > INTERVAL '0' THEN
            UPDATE public.rymon_licenses
            SET expires_at = LEAST(expires_at + LEAST(v_unswept_adj, GREATEST(INTERVAL '0', v_now - created_at)), v_now + INTERVAL '365 days'),
                status = CASE
                    WHEN LEAST(expires_at + LEAST(v_unswept_adj, GREATEST(INTERVAL '0', v_now - created_at)), v_now + INTERVAL '365 days') <= v_now THEN 'EXPIRED'
                    ELSE 'ACTIVE'
                END,
                updated_at = v_now
            WHERE LOWER(creator_username) = LOWER(v_target.username)
              AND status = 'ACTIVE'
              AND COALESCE(is_paused, false) = false
              AND expires_at IS NOT NULL
              AND expires_at > v_prev_exp;
        END IF;
    END IF;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Subscription Renewed', 'MODERATION', 'Renewed @' || v_target.username || ' for ' || v_days || ' days (' || v_restored || ' frozen keys restored) • Fee: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_fee END, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'expires_at', v_new_exp, 'remaining_balance', v_actor.balance, 'restored_keys', v_restored);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_renew_subscription(TEXT, INT, TEXT, NUMERIC, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_renew_subscription(TEXT, INT, TEXT, NUMERIC, TEXT) TO anon, authenticated, service_role;

-- 14. Scheduled Maintenance (pg_cron / login): freeze expired/banned seller keys cleanly before natural expiry
CREATE OR REPLACE FUNCTION public.rpc_rymon_run_maintenance()
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $maint$
DECLARE
    v_now        TIMESTAMPTZ := clock_timestamp();
    v_policy     JSONB := '{}'::jsonb;
    v_auto_pause BOOLEAN := TRUE;
BEGIN
    SELECT COALESCE(NULLIF(value, 'null'::jsonb), '{}'::jsonb) INTO v_policy
    FROM public.rymon_system_config
    WHERE key = 'sovereign_security_policy';
    v_policy := COALESCE(v_policy, '{}'::jsonb);
    v_auto_pause := COALESCE((v_policy->>'auto_pause_keys_on_reseller_expiry')::BOOLEAN, true);

    -- 1. Freeze active keys of BANNED/suspended accounts & clear stale heartbeats
    UPDATE public.rymon_licenses l
    SET is_paused = true,
        paused_at = COALESCE(l.paused_at, v_now),
        pause_reason = 'ACCOUNT_BANNED',
        status = 'PAUSED',
        last_heartbeat = NULL,
        updated_at = v_now
    FROM public.rymon_accounts a
    WHERE LOWER(l.creator_username) = LOWER(a.username)
      AND LOWER(a.username) != 'debajoyti'
      AND UPPER(COALESCE(a.status, 'ACTIVE')) != 'ACTIVE'
      AND l.status = 'ACTIVE'
      AND COALESCE(l.is_paused, false) = false
      AND l.expires_at IS NOT NULL;

    -- 2. Freeze active keys of expired non-owner accounts (admin & reseller) at their exact subscription expiry
    IF v_auto_pause THEN
        UPDATE public.rymon_licenses l
        SET is_paused = true,
            paused_at = GREATEST(l.created_at, LEAST(v_now, a.expires_at)),
            pause_reason = 'ACCOUNT_EXPIRED',
            status = 'PAUSED',
            last_heartbeat = NULL,
            updated_at = v_now
        FROM public.rymon_accounts a
        WHERE LOWER(l.creator_username) = LOWER(a.username)
          AND a.role != 'owner'
          AND UPPER(COALESCE(a.status, 'ACTIVE')) = 'ACTIVE'
          AND a.expires_at IS NOT NULL
          AND a.expires_at <= v_now
          AND l.status = 'ACTIVE'
          AND COALESCE(l.is_paused, false) = false
          AND l.expires_at IS NOT NULL
          AND l.expires_at > a.expires_at;
    END IF;

    -- 3. Expire naturally finished keys whose timers were running
    UPDATE public.rymon_licenses
    SET status = 'EXPIRED',
        pause_reason = NULL,
        last_heartbeat = NULL,
        updated_at = v_now
    WHERE status = 'ACTIVE'
      AND is_paused = false
      AND expires_at IS NOT NULL
      AND expires_at <= v_now;

    DELETE FROM public.rymon_sessions WHERE expires_at < (v_now - INTERVAL '1 day');
    DELETE FROM public.rymon_activities WHERE created_at < (v_now - INTERVAL '90 days');
END;
$maint$;
REVOKE ALL ON FUNCTION public.rpc_rymon_run_maintenance() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_run_maintenance() TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
