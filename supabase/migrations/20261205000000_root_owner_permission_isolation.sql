-- ============================================================================
-- Migration: Root Owner (debajoyti) vs Partner Owner (ryzen) Isolation
-- Date: 2026-12-05
-- ============================================================================
-- Fixes & Hardening:
--   1. fn_rymon_is_app_allowed: Only 'debajoyti' gets automatic access to all
--      registered/new KeyAuth apps. Non-root owners (e.g. 'ryzen') must have
--      explicit permission from debajoyti for custom/new apps (while preserving
--      Free Fire MAX until explicitly revoked).
--   2. rpc_rymon_generate_key: Keeps ₹0 free minting for 'ryzen' on permitted
--      apps, while enforcing debajoyti's generate_key pause switch and any
--      capability overrides (allow_trial_keys, max_devices_override, max_bulk).
--   3. rpc_rymon_update_permissions: Locked strictly to Root Owner (debajoyti)
--      — closes self-escalation ('ryzen' editing own permissions) and cross-team edits.
--   4. rpc_rymon_create_referral: Non-root owners cannot issue invite codes with
--      apps or capabilities they do not hold themselves.
--   5. rpc_rymon_get_referrals / rpc_rymon_delete_referral / rpc_rymon_get_accounts /
--      rpc_rymon_get_account / rpc_rymon_reset_password / rpc_rymon_ban_unban:
--      Enforce strict downline isolation for non-root owners (matching keys & logs).
--   6. rpc_rymon_set_system_config / rpc_rymon_get_registered_apps /
--      rpc_rymon_purge_expired_keys / rpc_rymon_delete_keys ('all') /
--      rpc_rymon_bulk_delete_keys ('all'): Restrict global apps, secrets,
--      global pricing, security policy, and full wipes strictly to debajoyti.
--   7. rpc_rymon_self_reset_hwid: Non-root owner override only applies to keys
--      inside that owner's own/downline scope (never debajoyti's keys).
-- ============================================================================

BEGIN;

-- 1. App Permission Check: only Root Owner (debajoyti) bypasses unconditionally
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
    IF LOWER(COALESCE(p_account.username, '')) = 'debajoyti' THEN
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

    -- Custom apps for non-root accounts must exist as ACTIVE in registered_apps (when registry exists)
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

    -- Non-root owners (e.g. ryzen) do not inherit role-wide custom app access;
    -- debajoyti must explicitly grant custom/new apps via allowed_apps or allow_custom_apps.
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

-- 2. Key Generation: keep ₹0 owner billing for permitted apps, enforce Root Owner permissions & overrides on non-root owners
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
    v_is_ff := (LOWER(v_clean_game) IN ('free fire max', 'ff_max', 'ffmax'));
    v_devices := GREATEST(1, LEAST(500, COALESCE(p_devices_max, 1)));
    v_qty := GREATEST(1, LEAST(50, COALESCE(p_quantity, 1)));
    v_is_root := (LOWER(v_creator.username) = 'debajoyti');
    v_is_owner := (v_creator.role = 'owner' OR LOWER(v_creator.username) IN ('debajoyti', 'ryzen'));
    v_is_trial := (COALESCE(p_plan, '') ILIKE '%hour%' OR COALESCE(p_plan, '') ILIKE '%trial%');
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

-- 3. Lock rpc_rymon_update_permissions strictly to Root Owner (debajoyti)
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

    UPDATE public.rymon_accounts
    SET permissions = COALESCE(p_permissions, '{}'::jsonb), updated_at = now()
    WHERE id = v_target.id;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Permissions Updated', 'MODERATION', 'Updated app access & capabilities for @' || v_target.username || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true);
END;
$function$;

-- 4. Referral Creation: clamp non-root owner invites strictly to actor's own permitted apps & capability caps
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
    v_actor          public.rymon_accounts%ROWTYPE;
    v_clean_code     TEXT := UPPER(TRIM(COALESCE(p_code, '')));
    v_clean_role     TEXT := LOWER(TRIM(COALESCE(p_target_role, 'reseller')));
    v_is_root        BOOLEAN := FALSE;
    v_is_owner       BOOLEAN := FALSE;
    v_total_cost     NUMERIC := 0;
    v_init_bal       NUMERIC := GREATEST(0, COALESCE(p_initial_balance, 0));
    v_uses           INT := GREATEST(1, LEAST(100, COALESCE(p_max_uses, 1)));
    v_sub_days       INT := CASE WHEN p_subscription_days = 60 THEN 60 ELSE 30 END;
    v_new_bal        NUMERIC;
    v_eff_perms      JSONB := NULL;
    v_cfg_map        JSONB := '{}'::jsonb;
    v_policy         JSONB := '{}'::jsonb;
    v_apps           JSONB := NULL;
    v_admin_ff       BOOLEAN := TRUE;
    v_actor_perms    JSONB := '{}'::jsonb;
    v_actor_ff       BOOLEAN := FALSE;
    v_actor_wildcard BOOLEAN := FALSE;
    v_actor_can_gen  BOOLEAN := TRUE;
    v_actor_trial    BOOLEAN := TRUE;
    v_actor_max_dev  INT := 300;
    v_actor_max_bulk INT := 50;
    v_req_ff         BOOLEAN := FALSE;
    v_req_wildcard   BOOLEAN := FALSE;
    v_req_can_gen    BOOLEAN := TRUE;
    v_req_trial      JSONB := 'null'::jsonb;
    v_req_dev_ovr    JSONB := 'null'::jsonb;
    v_req_bulk_ovr   JSONB := 'null'::jsonb;
    v_req_multi      JSONB := 'null'::jsonb;
    v_filtered_apps  JSONB := '[]'::jsonb;
    v_app_entry      TEXT;
    v_app_clean      TEXT;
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

    v_is_root := (LOWER(v_actor.username) = 'debajoyti');
    v_is_owner := (v_actor.role = 'owner' OR LOWER(v_actor.username) IN ('debajoyti', 'ryzen'));
    IF NOT v_is_owner AND v_clean_role = 'admin' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Only Owners (debajoyti & ryzen) can create Admin invite codes');
    END IF;
    IF EXISTS (SELECT 1 FROM public.rymon_referrals WHERE code = v_clean_code) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Referral code already exists: ' || v_clean_code);
    END IF;

    IF v_is_root THEN
        IF p_permissions IS NOT NULL AND jsonb_typeof(p_permissions) = 'object' THEN
            v_eff_perms := p_permissions;
        END IF;
    ELSIF v_is_owner THEN
        SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
        INTO v_cfg_map
        FROM public.rymon_system_config
        WHERE key IN ('sovereign_security_policy', 'registered_apps');

        v_policy := COALESCE(NULLIF(v_cfg_map->'sovereign_security_policy', 'null'::jsonb), '{}'::jsonb);
        IF jsonb_typeof(v_policy) != 'object' THEN v_policy := '{}'::jsonb; END IF;
        v_apps := v_cfg_map->'registered_apps';

        v_actor_perms := COALESCE(v_actor.permissions, '{}'::jsonb);
        v_actor_ff := public.fn_rymon_is_app_allowed(v_actor, 'Free Fire MAX', v_policy, v_apps);
        v_actor_wildcard := COALESCE((v_actor_perms->>'allow_custom_apps')::BOOLEAN, false);
        v_actor_can_gen := COALESCE((v_actor_perms->>'generate_key')::BOOLEAN, true);
        v_actor_trial := CASE
            WHEN (v_actor_perms ? 'allow_trial_keys') AND (v_actor_perms->>'allow_trial_keys') IS NOT NULL
                THEN COALESCE((v_actor_perms->>'allow_trial_keys')::BOOLEAN, false)
            ELSE TRUE
        END;

        IF (v_actor_perms ? 'max_devices_override') AND NULLIF(TRIM(COALESCE(v_actor_perms->>'max_devices_override', '')), '') ~ '^[0-9]+$' THEN
            v_actor_max_dev := GREATEST(1, LEAST(300, (v_actor_perms->>'max_devices_override')::INT));
        ELSIF (v_actor_perms ? 'allow_multi_device') AND (v_actor_perms->>'allow_multi_device') IS NOT NULL AND COALESCE((v_actor_perms->>'allow_multi_device')::BOOLEAN, false) = false THEN
            v_actor_max_dev := 1;
        END IF;

        IF (v_actor_perms ? 'max_bulk_override') AND NULLIF(TRIM(COALESCE(v_actor_perms->>'max_bulk_override', '')), '') ~ '^[0-9]+$' THEN
            v_actor_max_bulk := GREATEST(1, LEAST(50, (v_actor_perms->>'max_bulk_override')::INT));
        END IF;

        IF p_permissions IS NOT NULL AND jsonb_typeof(p_permissions) = 'object' THEN
            v_req_ff := COALESCE((p_permissions->>'allow_ff_max')::BOOLEAN, v_actor_ff) AND v_actor_ff;
            v_req_wildcard := COALESCE((p_permissions->>'allow_custom_apps')::BOOLEAN, false) AND v_actor_wildcard;
            v_req_can_gen := COALESCE((p_permissions->>'generate_key')::BOOLEAN, true) AND v_actor_can_gen;

            IF v_req_ff THEN
                v_filtered_apps := v_filtered_apps || jsonb_build_array('Free Fire MAX');
            END IF;
            IF jsonb_typeof(p_permissions->'allowed_apps') = 'array' THEN
                FOR v_app_entry IN SELECT jsonb_array_elements_text(p_permissions->'allowed_apps') LOOP
                    v_app_clean := TRIM(COALESCE(v_app_entry, ''));
                    IF v_app_clean != '' AND LOWER(v_app_clean) NOT IN ('free fire max', 'ff_max', 'ffmax') THEN
                        IF public.fn_rymon_is_app_allowed(v_actor, v_app_clean, v_policy, v_apps) THEN
                            v_filtered_apps := v_filtered_apps || jsonb_build_array(v_app_clean);
                        END IF;
                    END IF;
                END LOOP;
            END IF;

            IF NOT v_actor_trial THEN
                v_req_trial := to_jsonb(false);
            ELSIF (p_permissions ? 'allow_trial_keys') AND jsonb_typeof(p_permissions->'allow_trial_keys') = 'boolean' THEN
                v_req_trial := p_permissions->'allow_trial_keys';
            END IF;

            IF (p_permissions ? 'max_devices_override') AND NULLIF(TRIM(COALESCE(p_permissions->>'max_devices_override', '')), '') ~ '^[0-9]+$' THEN
                v_req_dev_ovr := to_jsonb(GREATEST(1, LEAST(v_actor_max_dev, (p_permissions->>'max_devices_override')::INT)));
            ELSIF v_actor_max_dev < 300 THEN
                v_req_dev_ovr := to_jsonb(v_actor_max_dev);
            END IF;

            IF v_actor_max_dev <= 1 THEN
                v_req_multi := to_jsonb(false);
            ELSIF (p_permissions ? 'allow_multi_device') AND jsonb_typeof(p_permissions->'allow_multi_device') = 'boolean' THEN
                v_req_multi := p_permissions->'allow_multi_device';
            END IF;

            IF (p_permissions ? 'max_bulk_override') AND NULLIF(TRIM(COALESCE(p_permissions->>'max_bulk_override', '')), '') ~ '^[0-9]+$' THEN
                v_req_bulk_ovr := to_jsonb(GREATEST(1, LEAST(v_actor_max_bulk, (p_permissions->>'max_bulk_override')::INT)));
            ELSIF v_actor_max_bulk < 50 THEN
                v_req_bulk_ovr := to_jsonb(v_actor_max_bulk);
            END IF;
        ELSE
            v_req_ff := v_actor_ff;
            v_req_wildcard := v_actor_wildcard;
            v_req_can_gen := v_actor_can_gen;
            IF v_req_ff THEN
                v_filtered_apps := v_filtered_apps || jsonb_build_array('Free Fire MAX');
            END IF;
            IF jsonb_typeof(v_actor_perms->'allowed_apps') = 'array' THEN
                FOR v_app_entry IN SELECT jsonb_array_elements_text(v_actor_perms->'allowed_apps') LOOP
                    v_app_clean := TRIM(COALESCE(v_app_entry, ''));
                    IF v_app_clean != '' AND LOWER(v_app_clean) NOT IN ('free fire max', 'ff_max', 'ffmax') THEN
                        IF public.fn_rymon_is_app_allowed(v_actor, v_app_clean, v_policy, v_apps) THEN
                            v_filtered_apps := v_filtered_apps || jsonb_build_array(v_app_clean);
                        END IF;
                    END IF;
                END LOOP;
            END IF;
            IF NOT v_actor_trial THEN v_req_trial := to_jsonb(false); END IF;
            IF v_actor_max_dev < 300 THEN v_req_dev_ovr := to_jsonb(v_actor_max_dev); END IF;
            IF v_actor_max_dev <= 1 THEN v_req_multi := to_jsonb(false); END IF;
            IF v_actor_max_bulk < 50 THEN v_req_bulk_ovr := to_jsonb(v_actor_max_bulk); END IF;
        END IF;

        v_eff_perms := jsonb_build_object(
            'dashboard', true,
            'generate_key', v_req_can_gen,
            'license_keys', true,
            'telegram_bot', false,
            'account_settings', true,
            'app_access_explicit', true,
            'allow_ff_max', v_req_ff,
            'allow_custom_apps', v_req_wildcard,
            'allowed_apps', v_filtered_apps,
            'allow_trial_keys', v_req_trial,
            'allow_multi_device', v_req_multi,
            'max_devices_override', v_req_dev_ovr,
            'max_bulk_override', v_req_bulk_ovr
        );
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

-- 5. Referral Read & Delete: non-root owners scoped strictly to own + downline referrals
CREATE OR REPLACE FUNCTION public.rpc_rymon_get_referrals(
    p_actor_username TEXT DEFAULT '',
    p_actor_password TEXT DEFAULT '',
    p_session_token TEXT DEFAULT ''
)
RETURNS SETOF public.rymon_referrals
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL OR v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN;
    END IF;

    IF LOWER(v_actor.username) = 'debajoyti' THEN
        RETURN QUERY SELECT * FROM public.rymon_referrals ORDER BY created_at DESC;
    ELSE
        RETURN QUERY
        SELECT * FROM public.rymon_referrals
        WHERE LOWER(COALESCE(created_by, '')) != 'debajoyti'
          AND public.fn_rymon_is_in_downline(v_actor.username, created_by, true)
        ORDER BY created_at DESC;
    END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_rymon_delete_referral(
    p_id BIGINT,
    p_code TEXT DEFAULT NULL,
    p_actor_username TEXT DEFAULT 'debajoyti',
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_ref public.rymon_referrals%ROWTYPE;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized');
    END IF;
    IF v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied');
    END IF;

    SELECT * INTO v_ref FROM public.rymon_referrals
    WHERE id = p_id OR (p_code IS NOT NULL AND UPPER(code) = UPPER(TRIM(p_code)))
    LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Referral code not found');
    END IF;

    IF LOWER(v_actor.username) != 'debajoyti' THEN
        IF LOWER(COALESCE(v_ref.created_by, '')) = 'debajoyti'
           OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_ref.created_by, true) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Cannot delete invite codes outside your downline.');
        END IF;
    END IF;

    DELETE FROM public.rymon_referrals WHERE id = v_ref.id;
    RETURN jsonb_build_object('success', true);
END;
$function$;

-- 6. Account Read, Password Reset & Ban: strict downline isolation for non-root owners
CREATE OR REPLACE FUNCTION public.rpc_rymon_get_account(
    p_username TEXT,
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_acc public.rymon_accounts%ROWTYPE;
    v_clean_target TEXT := LOWER(TRIM(COALESCE(p_username, '')));
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('found', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;

    IF v_clean_target = '' THEN
        v_clean_target := LOWER(v_actor.username);
    END IF;

    IF LOWER(v_actor.username) != v_clean_target THEN
        IF LOWER(v_actor.username) != 'debajoyti' THEN
            IF v_clean_target = 'debajoyti' THEN
                RETURN jsonb_build_object('found', false, 'error', 'Forbidden');
            ELSIF v_actor.role IN ('owner', 'admin') THEN
                IF NOT public.fn_rymon_is_in_downline(v_actor.username, v_clean_target, true) THEN
                    RETURN jsonb_build_object('found', false, 'error', 'Forbidden');
                END IF;
            ELSE
                RETURN jsonb_build_object('found', false, 'error', 'Forbidden');
            END IF;
        END IF;
    END IF;

    SELECT * INTO v_acc FROM public.rymon_accounts WHERE LOWER(username) = v_clean_target LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('found', false);
    END IF;

    RETURN jsonb_build_object(
        'found', true,
        'id', v_acc.id,
        'username', v_acc.username,
        'email', v_acc.email,
        'role', v_acc.role,
        'balance', v_acc.balance,
        'uplink', v_acc.uplink,
        'referral_code', v_acc.referral_code,
        'status', v_acc.status,
        'expires_at', v_acc.expires_at,
        'permissions', v_acc.permissions
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_rymon_get_accounts(
    p_session_token TEXT DEFAULT ''
)
RETURNS TABLE (
    id UUID,
    username TEXT,
    email TEXT,
    role TEXT,
    balance NUMERIC,
    uplink TEXT,
    referral_code TEXT,
    status TEXT,
    expires_at TIMESTAMPTZ,
    permissions JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN;
    END IF;
    IF v_actor.role IN ('reseller', 'streamer', 'user') THEN
        RETURN;
    END IF;

    IF LOWER(v_actor.username) = 'debajoyti' THEN
        RETURN QUERY
        SELECT a.id, a.username, a.email, a.role, a.balance, a.uplink, a.referral_code, a.status, a.expires_at, a.permissions
        FROM public.rymon_accounts a
        ORDER BY a.balance DESC;
    ELSE
        RETURN QUERY
        WITH RECURSIVE dl AS (
            SELECT LOWER(a.username) AS uname FROM public.rymon_accounts a WHERE LOWER(a.username) = LOWER(v_actor.username)
            UNION ALL
            SELECT LOWER(c.username) FROM public.rymon_accounts c JOIN dl ON LOWER(c.uplink) = dl.uname
            WHERE LOWER(c.username) != 'debajoyti'
        )
        SELECT a.id, a.username, a.email, a.role, a.balance, a.uplink, a.referral_code, a.status, a.expires_at, a.permissions
        FROM public.rymon_accounts a
        WHERE LOWER(a.username) IN (SELECT uname FROM dl)
          AND LOWER(a.username) != 'debajoyti'
        ORDER BY a.balance DESC;
    END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.rpc_rymon_reset_password(
    p_target_username TEXT,
    p_new_password    TEXT,
    p_actor_username  TEXT DEFAULT 'debajoyti',
    p_session_token   TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_target public.rymon_accounts%ROWTYPE;
    v_clean_pass TEXT := TRIM(COALESCE(p_new_password, ''));
    v_hash TEXT;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    IF LENGTH(v_clean_pass) < 4 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Password must be at least 4 characters long.');
    END IF;

    SELECT * INTO v_target FROM public.rymon_accounts WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_target_username, ''))) LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'message', 'User not found.');
    END IF;

    IF LOWER(v_target.username) != LOWER(v_actor.username) THEN
        IF LOWER(v_target.username) = 'debajoyti' AND LOWER(v_actor.username) != 'debajoyti' THEN
            RETURN jsonb_build_object('success', false, 'message', 'Forbidden: Only the Root Owner can modify Root Owner password.');
        END IF;
        IF LOWER(v_actor.username) != 'debajoyti' THEN
            IF v_actor.role IN ('owner', 'admin') THEN
                IF v_target.role = 'owner' OR NOT public.fn_rymon_is_in_downline(v_actor.username, v_target.username, false) THEN
                    RETURN jsonb_build_object('success', false, 'message', 'Power restriction: You can only reset passwords for accounts in your downline.');
                END IF;
            ELSE
                RETURN jsonb_build_object('success', false, 'message', 'Permission Denied.');
            END IF;
        END IF;
    END IF;

    v_hash := extensions.crypt(v_clean_pass, extensions.gen_salt('bf', 8));
    UPDATE public.rymon_accounts
    SET password_hash = v_hash,
        failed_attempts = 0,
        locked_until = NULL,
        updated_at = now()
    WHERE id = v_target.id;

    DELETE FROM public.rymon_sessions
    WHERE account_id = v_target.id
      AND session_token != TRIM(COALESCE(p_session_token, ''));

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('User Password Reset', 'PASSWORD_RESET', 'Password reset for @' || v_target.username || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'message', 'Password updated.');
END;
$function$;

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

-- 7. Global Config Writes & App Secrets: strictly Root Owner (debajoyti) only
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
        IF LOWER(v_actor.username) != 'debajoyti' THEN
            RETURN jsonb_build_object('success', false, 'error', 'Root Owner (@debajoyti) access required for ' || v_clean_key);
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

CREATE OR REPLACE FUNCTION public.rpc_rymon_get_registered_apps(
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_apps_raw JSONB := '[]'::jsonb;
    v_apps_out JSONB := '[]'::jsonb;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN (public.rpc_rymon_public_boot_config()->'apps');
    END IF;

    IF LOWER(v_actor.username) = 'debajoyti' THEN
        SELECT COALESCE(value, '[]'::jsonb) INTO v_apps_raw
        FROM public.rymon_system_config
        WHERE key = 'registered_apps'
        LIMIT 1;
        IF jsonb_typeof(v_apps_raw) = 'array' THEN
            RETURN v_apps_raw;
        END IF;
        RETURN '[]'::jsonb;
    END IF;

    v_apps_out := public.rpc_rymon_public_boot_config()->'apps';
    RETURN COALESCE(v_apps_out, '[]'::jsonb);
END;
$function$;

-- 8. Destructive Full Purge & 'all' Wipes: strictly Root Owner (debajoyti) only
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
    IF v_actor.id IS NULL OR LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Root Owner (@debajoyti) access required.');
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
$function$;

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
    IF v_key_type = 'all' AND LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Full key purge ("all") requires Root Owner privileges.', 'deleted_count', 0);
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
    IF v_key_type = 'all' AND LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Permission Denied: Full key purge ("all") requires Root Owner privileges.', 'count', 0);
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

-- 9. Self HWID Reset Override: non-root owner override only applies within own/downline keys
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

COMMIT;

NOTIFY pgrst, 'reload schema';
