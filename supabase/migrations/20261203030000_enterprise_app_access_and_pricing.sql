-- ============================================================================
-- Migration: Enterprise Per-App Access Controls, Capability Overrides & App Pricing
-- Date: 2026-12-03
-- ============================================================================
-- Implements:
--   1. rymon_referrals.default_permissions + Admin/Reseller per-invite app scoping
--   2. Canonical Free Fire MAX detection (removes ILIKE '%Free Fire%' bypass)
--   3. Unified fn_rymon_is_app_allowed (revokable Free Fire MAX + explicit per-app lists
--      + active registered_apps check for non-owners)
--   4. Per-app pricing system ('app_key_prices' + user::app custom overrides) via
--      fn_rymon_get_key_unit_cost + extend/bulk_extend parity
--   5. Enforced per-user overrides in rpc_rymon_generate_key (generate_key switch,
--      allow_trial_keys, max_devices_override / allow_multi_device, max_bulk_override)
--      with account FOR UPDATE wallet lock & post-lock session check
--   6. Owner-only lock on rpc_rymon_update_permissions (blocks admin privilege escalation)
-- ============================================================================

BEGIN;

ALTER TABLE public.rymon_referrals
    ADD COLUMN IF NOT EXISTS default_permissions JSONB DEFAULT NULL;

DROP POLICY IF EXISTS "rymon_system_config_public_read" ON public.rymon_system_config;
CREATE POLICY "rymon_system_config_public_read" ON public.rymon_system_config
FOR SELECT TO anon, authenticated
USING (
    key = ANY (
        ARRAY[
            'global_key_prices'::text,
            'app_key_prices'::text,
            'user_custom_prices'::text,
            'sovereign_security_policy'::text,
            'paused_key_timestamps'::text,
            'referral_subscription_days'::text,
            'site_branding'::text,
            'single_device_login'::text,
            'trial_key_settings'::text
        ]
    )
);

CREATE OR REPLACE FUNCTION public.fn_rymon_lookup_price_slot(
    p_map  JSONB,
    p_slot TEXT
)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $function$
DECLARE
    v_raw TEXT;
BEGIN
    IF p_map IS NULL OR jsonb_typeof(p_map) != 'object' THEN
        RETURN NULL;
    END IF;
    IF (p_map->>p_slot) IS NOT NULL THEN
        v_raw := TRIM(p_map->>p_slot);
    ELSIF p_slot = '2 Hours' AND (p_map->>'2 Hour') IS NOT NULL THEN
        v_raw := TRIM(p_map->>'2 Hour');
    ELSIF p_slot = '1 Day' AND (p_map->>'1 Days') IS NOT NULL THEN
        v_raw := TRIM(p_map->>'1 Days');
    ELSIF p_slot = '3 Days' AND (p_map->>'3 Day') IS NOT NULL THEN
        v_raw := TRIM(p_map->>'3 Day');
    ELSIF p_slot = '7 Days' AND (p_map->>'7 Day') IS NOT NULL THEN
        v_raw := TRIM(p_map->>'7 Day');
    ELSIF p_slot = '15 Days' AND (p_map->>'15 Day') IS NOT NULL THEN
        v_raw := TRIM(p_map->>'15 Day');
    ELSIF p_slot = '30 Days' AND (p_map->>'30 Day') IS NOT NULL THEN
        v_raw := TRIM(p_map->>'30 Day');
    END IF;
    IF v_raw ~ '^[0-9]+(\.[0-9]+)?$' THEN
        RETURN GREATEST(0, v_raw::NUMERIC);
    END IF;
    RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_rymon_lookup_price_slot(JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rymon_lookup_price_slot(JSONB, TEXT) TO service_role;

DROP FUNCTION IF EXISTS public.fn_rymon_get_key_unit_cost(TEXT, TEXT, INT);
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
    v_is_vip         BOOLEAN := FALSE;
    v_surcharge      NUMERIC := 50;
    v_days_val       INT;
    v_user_app_key   TEXT;
BEGIN
    IF v_clean_user IN ('debajoyti', 'ryzen') THEN
        RETURN 0;
    END IF;

    v_is_ff := (v_clean_game = '' OR LOWER(v_clean_game) IN ('free fire max', 'ff_max', 'ffmax'));
    v_canonical_game := CASE WHEN v_is_ff THEN 'free fire max' ELSE LOWER(v_clean_game) END;
    v_user_app_key := v_clean_user || '::' || v_canonical_game;
    v_is_vip := (COALESCE(p_plan, '') ILIKE '%[VIP]%');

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
    WHERE key IN ('user_custom_prices', 'app_key_prices', 'global_key_prices', 'sovereign_security_policy');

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

    IF v_is_vip THEN
        v_surcharge := COALESCE(((v_cfg_map->'sovereign_security_policy')->>'vip_price_surcharge_percent')::NUMERIC, 50);
        IF v_surcharge IS NULL THEN v_surcharge := 50; END IF;
        v_cost := ROUND(v_cost * (1.0 + (v_surcharge / 100.0)));
    END IF;

    RETURN GREATEST(0, v_cost);
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_rymon_get_key_unit_cost(TEXT, TEXT, INT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rymon_get_key_unit_cost(TEXT, TEXT, INT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.fn_rymon_is_app_allowed(
    p_account public.rymon_accounts,
    p_game    TEXT,
    p_policy  JSONB,
    p_apps    JSONB DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $function$
DECLARE
    v_clean_game         TEXT := TRIM(COALESCE(p_game, 'Free Fire MAX'));
    v_is_ff              BOOLEAN := FALSE;
    v_perms              JSONB := COALESCE(p_account.permissions, '{}'::jsonb);
    v_explicit           BOOLEAN := COALESCE((v_perms->>'app_access_explicit')::BOOLEAN, false);
    v_matched_elem       JSONB := NULL;
    v_app_elem           JSONB;
    v_matched_name_lower TEXT;
    v_matched_id_lower   TEXT;
    v_allowed_match      BOOLEAN := FALSE;
    v_role_custom        BOOLEAN := FALSE;
BEGIN
    IF p_account.role = 'owner' OR LOWER(COALESCE(p_account.username, '')) IN ('debajoyti', 'ryzen') THEN
        RETURN TRUE;
    END IF;

    IF v_clean_game = '' THEN
        v_clean_game := 'Free Fire MAX';
    END IF;
    v_is_ff := (LOWER(v_clean_game) IN ('free fire max', 'ff_max', 'ffmax'));

    IF v_is_ff THEN
        IF (v_perms ? 'allow_ff_max') AND (v_perms->>'allow_ff_max') IS NOT NULL THEN
            RETURN COALESCE((v_perms->>'allow_ff_max')::BOOLEAN, false);
        END IF;
        IF v_explicit THEN
            IF jsonb_typeof(v_perms->'allowed_apps') = 'array' THEN
                SELECT EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements_text(v_perms->'allowed_apps') AS entry
                    WHERE LOWER(TRIM(entry)) IN ('free fire max', 'ff_max', 'ffmax')
                ) INTO v_allowed_match;
                RETURN v_allowed_match;
            END IF;
            RETURN FALSE;
        END IF;
        RETURN TRUE;
    END IF;

    -- Custom apps for non-owners must exist as ACTIVE in registered_apps (when registry exists)
    v_matched_name_lower := LOWER(v_clean_game);
    v_matched_id_lower := LOWER(v_clean_game);
    IF p_apps IS NOT NULL AND jsonb_typeof(p_apps) = 'array' THEN
        FOR v_app_elem IN SELECT * FROM jsonb_array_elements(p_apps) LOOP
            IF LOWER(TRIM(COALESCE(v_app_elem->>'name', ''))) = LOWER(v_clean_game)
               OR LOWER(TRIM(COALESCE(v_app_elem->>'id', ''))) = LOWER(v_clean_game) THEN
                v_matched_elem := v_app_elem;
                v_matched_name_lower := LOWER(TRIM(COALESCE(v_app_elem->>'name', v_clean_game)));
                v_matched_id_lower := LOWER(TRIM(COALESCE(v_app_elem->>'id', v_clean_game)));
                EXIT;
            END IF;
        END LOOP;

        IF v_matched_elem IS NULL THEN
            RETURN FALSE;
        END IF;
        IF UPPER(TRIM(COALESCE(v_matched_elem->>'status', 'ACTIVE'))) IN ('INACTIVE', 'MAINTENANCE') THEN
            RETURN FALSE;
        END IF;
    END IF;

    IF jsonb_typeof(v_perms->'allowed_apps') = 'array' THEN
        SELECT EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(v_perms->'allowed_apps') AS entry
            WHERE LOWER(TRIM(entry)) IN (LOWER(v_clean_game), v_matched_name_lower, v_matched_id_lower)
        ) INTO v_allowed_match;
        IF v_allowed_match THEN
            RETURN TRUE;
        END IF;
    END IF;

    IF COALESCE((v_perms->>'allow_custom_apps')::BOOLEAN, false) = true THEN
        RETURN TRUE;
    END IF;

    IF v_explicit THEN
        RETURN FALSE;
    END IF;

    v_role_custom := CASE
        WHEN p_account.role = 'admin' THEN COALESCE((p_policy->>'allow_admin_custom_apps')::BOOLEAN, true)
        WHEN p_account.role = 'reseller' THEN COALESCE((p_policy->>'allow_reseller_custom_apps')::BOOLEAN, false)
        ELSE false
    END;

    RETURN v_role_custom;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_rymon_is_app_allowed(public.rymon_accounts, TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rymon_is_app_allowed(public.rymon_accounts, TEXT, JSONB, JSONB) TO service_role;

-- Update rpc_rymon_generate_key with atomic actor lock, per-app permission check, user limit overrides, and per-app pricing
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
    v_is_ff       BOOLEAN := FALSE;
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
    v_is_ff := (LOWER(v_clean_game) IN ('free fire max', 'ff_max', 'ffmax'));
    v_devices := GREATEST(1, LEAST(500, COALESCE(p_devices_max, 1)));
    v_qty := GREATEST(1, LEAST(50, COALESCE(p_quantity, 1)));
    v_is_owner := (v_creator.role = 'owner' OR LOWER(v_creator.username) IN ('debajoyti', 'ryzen'));
    v_is_trial := (COALESCE(p_plan, '') ILIKE '%hour%' OR COALESCE(p_plan, '') ILIKE '%trial%');
    v_perms := COALESCE(v_creator.permissions, '{}'::jsonb);

    IF NOT v_is_owner AND COALESCE((v_perms->>'generate_key')::BOOLEAN, true) = false THEN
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

    IF NOT v_is_owner THEN
        IF (v_perms ? 'allow_trial_keys') AND (v_perms->>'allow_trial_keys') IS NOT NULL THEN
            v_allow_trial := COALESCE((v_perms->>'allow_trial_keys')::BOOLEAN, false);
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

        IF v_creator.role = 'admin' THEN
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
        v_unit_cost := public.fn_rymon_get_key_unit_cost(v_creator.username, p_plan, NULL, v_clean_game);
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
        v_qty || ' x ' || p_plan || ' key(s) minted for ' || v_clean_game || ' • Cost: ' || CASE WHEN v_is_owner THEN 'FREE' ELSE '₹' || v_total_cost END,
        v_creator.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'key', v_keys[1],
        'keys', to_jsonb(v_keys),
        'game', v_clean_game,
        'plan', p_plan,
        'total_cost', v_total_cost,
        'license', row_to_json(v_last_lic),
        'remaining_balance', v_creator.balance
    );
END;
$function$;

-- Pass target key's game into fn_rymon_get_key_unit_cost for single & bulk key extensions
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
        v_unit_cost := public.fn_rymon_get_key_unit_cost(v_actor.username, CASE WHEN v_is_vip THEN '[VIP]' ELSE '' END, v_days, v_lic.game);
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
        SELECT id, license_key, game, creator_username, devices_max, plan_duration, expires_at, is_paused, paused_at, status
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
            v_unit_cost := public.fn_rymon_get_key_unit_cost(v_actor.username, CASE WHEN v_is_vip THEN '[VIP]' ELSE '' END, v_days, v_lic.game);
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

-- Lock rpc_rymon_update_permissions strictly to Owners (eliminating admin downline privilege escalation)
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
    v_actor public.rymon_accounts%ROWTYPE;
    v_target public.rymon_accounts%ROWTYPE;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;
    IF NOT (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen')) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Only Owners can modify account permissions & app access.');
    END IF;

    SELECT * INTO v_target FROM public.rymon_accounts WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_username, ''))) LIMIT 1 FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User not found.');
    END IF;

    IF LOWER(v_target.username) = 'debajoyti' AND LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Root Owner permissions cannot be modified.');
    END IF;
    IF LOWER(v_actor.username) != 'debajoyti' AND v_target.role = 'owner' AND LOWER(v_target.username) != LOWER(v_actor.username) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Cannot modify another Owner account.');
    END IF;

    UPDATE public.rymon_accounts
    SET permissions = COALESCE(p_permissions, '{}'::jsonb), updated_at = now()
    WHERE id = v_target.id;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Permissions Updated', 'MODERATION', 'Updated app access & capabilities for @' || v_target.username || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true);
END;
$function$;

-- Referral invite codes: support per-invite default_permissions (Owner-controlled; safe defaults for Admin invites)
DROP FUNCTION IF EXISTS public.rpc_rymon_create_referral(TEXT, TEXT, NUMERIC, INT, INT, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.rpc_rymon_create_referral(
    p_code              TEXT,
    p_target_role       TEXT,
    p_initial_balance   NUMERIC DEFAULT 0,
    p_max_uses          INT DEFAULT 1,
    p_subscription_days INT DEFAULT 30,
    p_actor_username    TEXT DEFAULT 'debajoyti',
    p_actor_password    TEXT DEFAULT '',
    p_session_token     TEXT DEFAULT '',
    p_permissions       JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor      public.rymon_accounts%ROWTYPE;
    v_clean_code TEXT := UPPER(TRIM(COALESCE(p_code, '')));
    v_clean_role TEXT := LOWER(TRIM(COALESCE(p_target_role, 'reseller')));
    v_is_owner   BOOLEAN := FALSE;
    v_total_cost NUMERIC := 0;
    v_init_bal   NUMERIC := GREATEST(0, COALESCE(p_initial_balance, 0));
    v_uses       INT := GREATEST(1, LEAST(100, COALESCE(p_max_uses, 1)));
    v_sub_days   INT := CASE WHEN p_subscription_days = 60 THEN 60 ELSE 30 END;
    v_new_bal    NUMERIC;
    v_eff_perms  JSONB := NULL;
    v_policy     JSONB := '{}'::jsonb;
    v_admin_ff   BOOLEAN := TRUE;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;

    SELECT * INTO v_actor FROM public.rymon_accounts WHERE id = v_actor.id FOR UPDATE;
    IF NOT FOUND OR v_actor.status = 'BANNED' OR (public.fn_rymon_resolve_session(p_session_token, p_actor_username)).id IS DISTINCT FROM v_actor.id THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Session revoked or account banned.');
    END IF;

    IF v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Only Owners or Admins can create referral codes.');
    END IF;
    IF v_clean_code = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Referral code cannot be empty.');
    END IF;
    IF v_clean_role NOT IN ('admin', 'reseller') THEN
        v_clean_role := 'reseller';
    END IF;

    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));
    IF NOT v_is_owner AND v_clean_role = 'admin' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Only Owners (debajoyti & ryzen) can create Admin invite codes');
    END IF;
    IF EXISTS (SELECT 1 FROM public.rymon_referrals WHERE code = v_clean_code) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Referral code already exists: ' || v_clean_code);
    END IF;

    IF v_is_owner THEN
        IF p_permissions IS NOT NULL AND jsonb_typeof(p_permissions) = 'object' THEN
            v_eff_perms := p_permissions;
        END IF;
    ELSE
        SELECT COALESCE(value, '{}'::jsonb) INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
        v_admin_ff := public.fn_rymon_is_app_allowed(v_actor, 'Free Fire MAX', v_policy, NULL);
        v_eff_perms := jsonb_build_object(
            'dashboard', true,
            'generate_key', true,
            'license_keys', true,
            'telegram_bot', false,
            'account_settings', true,
            'allow_custom_apps', false,
            'allow_ff_max', v_admin_ff,
            'allowed_apps', CASE WHEN v_admin_ff THEN jsonb_build_array('Free Fire MAX') ELSE '[]'::jsonb END,
            'app_access_explicit', true
        );
    END IF;

    IF NOT v_is_owner AND v_init_bal > 0 THEN
        v_total_cost := v_init_bal * v_uses;
        UPDATE public.rymon_accounts
        SET balance = balance - v_total_cost, updated_at = now()
        WHERE id = v_actor.id AND balance >= v_total_cost
        RETURNING balance INTO v_new_bal;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('success', false, 'error', 'Insufficient wallet balance! Creating this code requires ₹' || v_total_cost || ', balance is ₹' || v_actor.balance);
        END IF;
        v_actor.balance := v_new_bal;
    END IF;

    INSERT INTO public.rymon_referrals (
        code, target_role, initial_balance, max_uses, subscription_days, default_permissions, created_by, is_active, times_used, created_at, updated_at
    ) VALUES (
        v_clean_code, v_clean_role, v_init_bal, v_uses, v_sub_days, v_eff_perms, v_actor.username, true, 0, now(), now()
    );

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Invite Code Created (' || UPPER(v_clean_role) || ' • ' || v_sub_days || 'D)', 'REFERRAL_CREATE', 'Code ' || v_clean_code || ' created by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'code', v_clean_code, 'target_role', v_clean_role, 'subscription_days', v_sub_days, 'default_permissions', v_eff_perms, 'initial_balance', v_init_bal, 'max_uses', v_uses, 'remaining_balance', v_actor.balance);
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_rymon_create_referral(TEXT, TEXT, NUMERIC, INT, INT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_create_referral(TEXT, TEXT, NUMERIC, INT, INT, TEXT, TEXT, TEXT, JSONB) TO anon, authenticated, service_role;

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

    v_clean_email := COALESCE(NULLIF(TRIM(p_email), ''), v_clean_user || '@rymon.vip');
    v_exp := now() + (COALESCE(v_ref.subscription_days, 30) || ' days')::INTERVAL;
    v_perms := COALESCE(
        v_ref.default_permissions,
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

CREATE OR REPLACE FUNCTION public.rpc_rymon_set_system_config(
    p_key           TEXT,
    p_value         JSONB,
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor     public.rymon_accounts%ROWTYPE;
    v_clean_key TEXT := TRIM(COALESCE(p_key, ''));
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized');
    END IF;

    IF v_clean_key IN ('global_key_prices', 'app_key_prices', 'sovereign_security_policy', 'registered_apps', 'site_branding') THEN
        IF LOWER(v_actor.username) != 'debajoyti' AND v_actor.role != 'owner' THEN
            RETURN jsonb_build_object('success', false, 'error', 'Owner access required for ' || v_clean_key);
        END IF;
    ELSIF v_clean_key IN ('user_custom_prices', 'paused_key_timestamps', 'referral_subscription_days', 'hwid_reset_daily_log') THEN
        IF v_actor.role NOT IN ('owner', 'admin', 'reseller') THEN
            RETURN jsonb_build_object('success', false, 'error', 'Staff access required.');
        END IF;
    ELSE
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden configuration key: ' || v_clean_key);
    END IF;

    INSERT INTO public.rymon_system_config (key, value, updated_at)
    VALUES (v_clean_key, p_value, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

    RETURN jsonb_build_object('success', true);
END;
$function$;

COMMIT;

NOTIFY pgrst, 'reload schema';
