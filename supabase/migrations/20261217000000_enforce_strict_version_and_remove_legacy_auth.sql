-- ==============================================================================
-- MIGRATION: 20261217000000_enforce_strict_version_and_remove_legacy_auth.sql
-- Purpose:
--   1. Add SemVer parsing/comparison & per-app version resolution helpers in SQL
--      synchronized 1:1 with rymonKeyMath.ts and Cloudflare Gateway worker.js.
--   2. Enforce p_version & remove legacy blank-secret fallback (v_is_legacy_ff)
--      in rpc_rymon_verify_license and rpc_rymon_check_status so direct Supabase
--      calls cannot bypass strict version or app-secret checks.
--   3. Reset global & per-app default baseline in rymon_system_config cleanly
--      to v1.0.0 with strict version locking active for Free Fire MAX and all
--      custom applications (removing old 2.4 / 2.5.0 / optional defaults).
-- ==============================================================================

BEGIN;

-- 1. Pure SemVer helpers (1:1 parity with rymonKeyMath.ts & worker.js)
CREATE OR REPLACE FUNCTION public.fn_rymon_split_semver(p_raw TEXT)
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $function$
DECLARE
    v_trimmed      TEXT := regexp_replace(TRIM(COALESCE(p_raw, '')), '^v', '', 'i');
    v_plus_idx     INT;
    v_before_build TEXT;
    v_build_meta   TEXT;
    v_dash_idx     INT;
    v_core         TEXT;
    v_pre          TEXT;
    v_part         TEXT;
BEGIN
    IF v_trimmed = '' THEN
        RETURN ARRAY['', ''];
    END IF;

    v_plus_idx := strpos(v_trimmed, '+');
    IF v_plus_idx > 0 THEN
        v_before_build := substr(v_trimmed, 1, v_plus_idx - 1);
        v_build_meta := substr(v_trimmed, v_plus_idx + 1);
        IF v_build_meta = '' THEN
            RETURN ARRAY['', ''];
        END IF;
        FOREACH v_part IN ARRAY string_to_array(v_build_meta, '.') LOOP
            IF v_part = '' OR v_part !~ '^[0-9A-Za-z-]+$' THEN
                RETURN ARRAY['', ''];
            END IF;
        END LOOP;
    ELSE
        v_before_build := v_trimmed;
    END IF;

    v_dash_idx := strpos(v_before_build, '-');
    IF v_dash_idx = 0 THEN
        RETURN ARRAY[v_before_build, ''];
    END IF;

    v_core := substr(v_before_build, 1, v_dash_idx - 1);
    v_pre := substr(v_before_build, v_dash_idx + 1);
    IF v_pre = '' THEN
        RETURN ARRAY['', ''];
    END IF;
    FOREACH v_part IN ARRAY string_to_array(v_pre, '.') LOOP
        IF v_part = '' OR v_part !~ '^[0-9A-Za-z-]+$' THEN
            RETURN ARRAY['', ''];
        END IF;
    END LOOP;

    RETURN ARRAY[v_core, v_pre];
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_split_semver(TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_rymon_is_comparable_semver(p_raw TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $function$
DECLARE
    v_parts TEXT[];
BEGIN
    v_parts := public.fn_rymon_split_semver(p_raw);
    RETURN COALESCE(v_parts[1], '') ~ '^[0-9]+(\.[0-9]+)*$';
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_is_comparable_semver(TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_rymon_compare_digit_str(p_a TEXT, p_b TEXT)
RETURNS INT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $function$
DECLARE
    v_a TEXT := COALESCE(NULLIF(regexp_replace(COALESCE(p_a, ''), '^0+', ''), ''), '0');
    v_b TEXT := COALESCE(NULLIF(regexp_replace(COALESCE(p_b, ''), '^0+', ''), ''), '0');
BEGIN
    IF length(v_a) <> length(v_b) THEN
        RETURN CASE WHEN length(v_a) < length(v_b) THEN -1 ELSE 1 END;
    END IF;
    IF v_a = v_b THEN
        RETURN 0;
    END IF;
    RETURN CASE WHEN v_a < v_b THEN -1 ELSE 1 END;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_compare_digit_str(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_rymon_compare_semver(p_a TEXT, p_b TEXT)
RETURNS INT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $function$
DECLARE
    v_a_split TEXT[];
    v_b_split TEXT[];
    v_a_core  TEXT;
    v_a_pre   TEXT;
    v_b_core  TEXT;
    v_b_pre   TEXT;
    v_a_parts TEXT[];
    v_b_parts TEXT[];
    v_len     INT;
    v_i       INT;
    v_diff    INT;
    v_ap      TEXT[];
    v_bp      TEXT[];
    v_p_len   INT;
    v_x       TEXT;
    v_y       TEXT;
    v_x_num   BOOLEAN;
    v_y_num   BOOLEAN;
BEGIN
    v_a_split := public.fn_rymon_split_semver(p_a);
    v_b_split := public.fn_rymon_split_semver(p_b);
    v_a_core := COALESCE(v_a_split[1], '');
    v_a_pre := COALESCE(v_a_split[2], '');
    v_b_core := COALESCE(v_b_split[1], '');
    v_b_pre := COALESCE(v_b_split[2], '');

    IF v_a_core !~ '^[0-9]+(\.[0-9]+)*$' OR v_b_core !~ '^[0-9]+(\.[0-9]+)*$' THEN
        RETURN 0;
    END IF;
    IF v_a_core = v_b_core AND v_a_pre = v_b_pre THEN
        RETURN 0;
    END IF;

    v_a_parts := string_to_array(v_a_core, '.');
    v_b_parts := string_to_array(v_b_core, '.');
    v_len := GREATEST(COALESCE(array_length(v_a_parts, 1), 0), COALESCE(array_length(v_b_parts, 1), 0));

    FOR v_i IN 1..v_len LOOP
        v_diff := public.fn_rymon_compare_digit_str(
            COALESCE(v_a_parts[v_i], '0'),
            COALESCE(v_b_parts[v_i], '0')
        );
        IF v_diff <> 0 THEN
            RETURN v_diff;
        END IF;
    END LOOP;

    IF v_a_pre = '' AND v_b_pre = '' THEN
        RETURN 0;
    END IF;
    IF v_a_pre != '' AND v_b_pre = '' THEN
        RETURN -1;
    END IF;
    IF v_a_pre = '' AND v_b_pre != '' THEN
        RETURN 1;
    END IF;

    v_ap := string_to_array(v_a_pre, '.');
    v_bp := string_to_array(v_b_pre, '.');
    v_p_len := GREATEST(COALESCE(array_length(v_ap, 1), 0), COALESCE(array_length(v_bp, 1), 0));

    FOR v_i IN 1..v_p_len LOOP
        v_x := v_ap[v_i];
        v_y := v_bp[v_i];
        IF v_x IS NULL THEN
            RETURN -1;
        END IF;
        IF v_y IS NULL THEN
            RETURN 1;
        END IF;
        v_x_num := v_x ~ '^[0-9]+$';
        v_y_num := v_y ~ '^[0-9]+$';
        IF v_x_num AND v_y_num THEN
            v_diff := public.fn_rymon_compare_digit_str(v_x, v_y);
            IF v_diff <> 0 THEN
                RETURN v_diff;
            END IF;
        ELSIF v_x_num <> v_y_num THEN
            RETURN CASE WHEN v_x_num THEN -1 ELSE 1 END;
        ELSIF v_x <> v_y THEN
            RETURN CASE WHEN v_x < v_y THEN -1 ELSE 1 END;
        END IF;
    END LOOP;

    RETURN 0;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_compare_semver(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- 2. Resolve effective per-app version policy matching worker.js & rymonKeyMath.ts
CREATE OR REPLACE FUNCTION public.fn_rymon_resolve_app_version_policy(
    p_effective_app TEXT,
    p_apps          JSONB,
    p_policy        JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $function$
DECLARE
    v_elem            JSONB;
    v_matched_app     JSONB := NULL;
    v_target_lower    TEXT := LOWER(TRIM(COALESCE(p_effective_app, '')));
    v_is_primary_apk  BOOLEAN := false;
    v_policy_latest   TEXT := TRIM(COALESCE(p_policy->>'apk_latest_version', ''));
    v_policy_min      TEXT := TRIM(COALESCE(p_policy->>'apk_min_version', ''));
    v_app_version     TEXT := '1.0.0';
    v_app_min         TEXT := '';
    v_raw_mode        TEXT := '';
    v_has_mode        BOOLEAN := false;
    v_has_force       BOOLEAN := false;
    v_has_config      BOOLEAN := false;
    v_current_ver     TEXT;
    v_min_ver         TEXT;
    v_version_mode    TEXT := 'optional';
    v_force_update    BOOLEAN := false;
    v_enforced_ver    TEXT;
    v_download_url    TEXT := '';
BEGIN
    IF p_apps IS NOT NULL AND jsonb_typeof(p_apps) = 'array' AND v_target_lower != '' THEN
        FOR v_elem IN SELECT * FROM jsonb_array_elements(p_apps) LOOP
            IF LOWER(TRIM(COALESCE(v_elem->>'name', ''))) = v_target_lower
               OR LOWER(TRIM(COALESCE(v_elem->>'id', ''))) = v_target_lower THEN
                v_matched_app := v_elem;
                EXIT;
            END IF;
        END LOOP;
    END IF;

    v_is_primary_apk := (v_target_lower = 'free fire max')
                        OR LOWER(TRIM(COALESCE(v_matched_app->>'id', ''))) = 'ff_max';
    v_app_version := COALESCE(NULLIF(TRIM(COALESCE(v_matched_app->>'version', '')), ''), '1.0.0');
    v_app_min := TRIM(COALESCE(v_matched_app->>'min_version', ''));
    v_download_url := TRIM(COALESCE(v_matched_app->>'download_url', ''));
    v_raw_mode := LOWER(TRIM(COALESCE(v_matched_app->>'version_mode', '')));
    v_has_mode := v_raw_mode IN ('optional', 'minimum', 'strict');
    v_has_force := (v_matched_app IS NOT NULL)
                   AND (v_matched_app ? 'force_update')
                   AND jsonb_typeof(v_matched_app->'force_update') = 'boolean';
    v_has_config := v_has_mode OR v_has_force;

    IF NOT v_has_config AND v_is_primary_apk AND v_policy_latest != '' THEN
        v_current_ver := v_policy_latest;
    ELSE
        v_current_ver := v_app_version;
    END IF;

    IF v_has_config THEN
        v_min_ver := v_app_min;
    ELSIF v_is_primary_apk AND v_policy_min != '' THEN
        v_min_ver := v_policy_min;
    ELSE
        v_min_ver := v_app_min;
    END IF;

    IF v_min_ver = '' THEN
        v_min_ver := v_current_ver;
    END IF;

    v_enforced_ver := v_current_ver;

    IF v_has_mode THEN
        v_version_mode := v_raw_mode;
        v_force_update := (v_raw_mode != 'optional');
        IF v_raw_mode = 'minimum' THEN
            v_enforced_ver := v_min_ver;
        END IF;
    ELSIF v_has_force THEN
        v_force_update := COALESCE((v_matched_app->>'force_update')::BOOLEAN, false);
        IF NOT v_force_update THEN
            v_version_mode := 'optional';
        ELSIF v_min_ver != '' AND public.fn_rymon_compare_semver(v_min_ver, v_current_ver) < 0 THEN
            v_version_mode := 'minimum';
            v_enforced_ver := v_min_ver;
        ELSE
            v_version_mode := 'strict';
        END IF;
    ELSE
        v_force_update := CASE WHEN v_is_primary_apk THEN COALESCE((p_policy->>'apk_force_update')::BOOLEAN, true) ELSE false END;
        IF NOT v_force_update THEN
            v_version_mode := 'optional';
        ELSIF v_min_ver != '' AND public.fn_rymon_compare_semver(v_min_ver, v_current_ver) < 0 THEN
            v_version_mode := 'minimum';
            v_enforced_ver := v_min_ver;
        ELSE
            v_version_mode := 'strict';
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'current_version', v_current_ver,
        'min_version', v_min_ver,
        'enforced_version', v_enforced_ver,
        'version_mode', v_version_mode,
        'force_update', v_force_update,
        'download_url', v_download_url
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_resolve_app_version_policy(TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated;

-- 3. Migrate rymon_system_config rows cleanly to v1.0.0 + strict mode (no legacy 2.4 / 2.5.0 / optional defaults)
UPDATE public.rymon_system_config
SET value = COALESCE(value, '{}'::jsonb) || jsonb_build_object(
    'apk_latest_version', '1.0.0',
    'apk_min_version', '1.0.0',
    'apk_force_update', true,
    'apk_release_notes', 'v1.0.0 Strict KeyAuth Connect Release'
)
WHERE key = 'sovereign_security_policy';

INSERT INTO public.rymon_system_config (key, value)
SELECT 'sovereign_security_policy', jsonb_build_object(
    'client_hwid_limit_per_day', 1,
    'allow_client_self_reset', true,
    'reseller_hwid_limit_per_day', 2,
    'auto_pause_keys_on_reseller_expiry', true,
    'admin_sub_renew_fee_30d', 0,
    'admin_sub_renew_fee_60d', 0,
    'apk_latest_version', '1.0.0',
    'apk_min_version', '1.0.0',
    'apk_force_update', true,
    'apk_release_notes', 'v1.0.0 Strict KeyAuth Connect Release',
    'allow_reseller_custom_apps', false,
    'allow_admin_custom_apps', true,
    'reseller_max_devices_limit', 1,
    'reseller_max_bulk_limit', 10,
    'admin_single_device_only', false,
    'allow_admin_trial_keys', true,
    'allow_reseller_trial_keys', false
)
WHERE NOT EXISTS (SELECT 1 FROM public.rymon_system_config WHERE key = 'sovereign_security_policy');

UPDATE public.rymon_system_config
SET value = (
    SELECT COALESCE(
        jsonb_agg(
            elem || jsonb_build_object(
                'version', '1.0.0',
                'min_version', '1.0.0',
                'version_mode', 'strict',
                'force_update', true
            ) || CASE
                WHEN LOWER(TRIM(COALESCE(elem->>'name', ''))) = 'free fire max'
                     AND COALESCE(elem->>'description', '') = 'Universal RTDev Kernel Engine'
                    THEN jsonb_build_object('description', 'KeyAuth Strict Protected Application')
                ELSE '{}'::jsonb
            END
        ),
        '[]'::jsonb
    )
    FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(value) = 'array' THEN value ELSE '[]'::jsonb END
    ) AS elem
)
WHERE key = 'registered_apps'
  AND jsonb_typeof(value) = 'array'
  AND jsonb_array_length(value) > 0;

INSERT INTO public.rymon_system_config (key, value)
SELECT 'registered_apps', jsonb_build_array(
    jsonb_build_object(
        'id', 'ff_max',
        'name', 'Free Fire MAX',
        'package_name', 'com.dts.freefiremax',
        'platform', 'Android Mobile',
        'icon', '🔥',
        'status', 'ACTIVE',
        'secret', 'ff_max_sec_7a8b9c1d2e3f405162738495a6b7c8d9e0f1',
        'version', '1.0.0',
        'min_version', '1.0.0',
        'version_mode', 'strict',
        'force_update', true,
        'description', 'KeyAuth Strict Protected Application',
        'created_at', '2026-10-11T00:00:00Z'
    )
)
WHERE NOT EXISTS (SELECT 1 FROM public.rymon_system_config WHERE key = 'registered_apps')
   OR EXISTS (
       SELECT 1 FROM public.rymon_system_config
       WHERE key = 'registered_apps'
         AND (jsonb_typeof(value) != 'array' OR jsonb_array_length(value) = 0)
   )
ON CONFLICT (key) DO UPDATE
SET value = EXCLUDED.value;

UPDATE public.rymon_system_config
SET value = jsonb_build_array(
    jsonb_build_object(
        'id', 'ff_max',
        'name', 'Free Fire MAX',
        'package_name', 'com.dts.freefiremax',
        'platform', 'Android Mobile',
        'icon', '🔥',
        'status', 'ACTIVE',
        'secret', 'ff_max_sec_7a8b9c1d2e3f405162738495a6b7c8d9e0f1',
        'version', '1.0.0',
        'min_version', '1.0.0',
        'version_mode', 'strict',
        'force_update', true,
        'description', 'KeyAuth Strict Protected Application',
        'created_at', '2026-10-11T00:00:00Z'
    )
) || value
WHERE key = 'registered_apps'
  AND jsonb_typeof(value) = 'array'
  AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(value) AS elem
      WHERE LOWER(TRIM(COALESCE(elem->>'id', ''))) = 'ff_max'
         OR LOWER(TRIM(COALESCE(elem->>'name', ''))) = 'free fire max'
  );

-- 4. Update rpc_rymon_public_boot_config default apk_force_update fallback to true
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
                    'name', COALESCE(NULLIF(TRIM(COALESCE(elem->>'name', '')), ''), elem->>'id', ''),
                    'package_name', COALESCE(elem->>'package_name', ''),
                    'platform', COALESCE(NULLIF(TRIM(COALESCE(elem->>'platform', '')), ''), 'Android Mobile'),
                    'icon', COALESCE(NULLIF(TRIM(COALESCE(elem->>'icon', '')), ''), '🎮'),
                    'description', COALESCE(elem->>'description', ''),
                    'created_at', COALESCE(elem->>'created_at', ''),
                    'status', COALESCE(NULLIF(TRIM(COALESCE(elem->>'status', '')), ''), 'ACTIVE'),
                    'version', COALESCE(NULLIF(TRIM(COALESCE(elem->>'version', '')), ''), '1.0.0'),
                    'min_version', COALESCE(NULLIF(TRIM(COALESCE(elem->>'min_version', '')), ''), '1.0.0'),
                    'version_mode', COALESCE(NULLIF(TRIM(COALESCE(elem->>'version_mode', '')), ''), 'strict'),
                    'download_url', COALESCE(elem->>'download_url', ''),
                    'announcement', COALESCE(elem->>'announcement', '')
                ) || CASE
                    WHEN elem ? 'force_update' AND jsonb_typeof(elem->'force_update') = 'boolean'
                        THEN jsonb_build_object('force_update', ((elem->>'force_update')::BOOLEAN))
                    ELSE '{}'::jsonb
                END
            ) FILTER (WHERE TRIM(COALESCE(elem->>'name', elem->>'id', '')) != ''),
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
            'apk_force_update', COALESCE((v_policy->>'apk_force_update')::BOOLEAN, true),
            'apk_latest_version', COALESCE(NULLIF(TRIM(COALESCE(v_policy->>'apk_latest_version', '')), ''), '1.0.0'),
            'apk_min_version', COALESCE(NULLIF(TRIM(COALESCE(v_policy->>'apk_min_version', '')), ''), '1.0.0'),
            'apk_release_notes', COALESCE(v_policy->>'apk_release_notes', '')
        ),
        'server_now', now()
    );
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_public_boot_config() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_public_boot_config() TO anon, authenticated, service_role;

-- 5. Replace rpc_rymon_verify_license (drop 6-arg overload to prevent PGRST203)
DROP FUNCTION IF EXISTS public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB);

CREATE OR REPLACE FUNCTION public.rpc_rymon_verify_license(
    p_license_key       TEXT,
    p_hwid              TEXT    DEFAULT '',
    p_game              TEXT    DEFAULT '',
    p_secret            TEXT    DEFAULT '',
    p_edge_verified_app BOOLEAN DEFAULT false,
    p_edge_policy       JSONB   DEFAULT NULL,
    p_version           TEXT    DEFAULT ''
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
    v_clean_version     TEXT;
    v_expected_secret   TEXT;
    v_lic               public.rymon_licenses%ROWTYPE;
    v_now               TIMESTAMPTZ;
    v_calc_expiry       TIMESTAMPTZ;
    v_duration_interval INTERVAL := INTERVAL '30 days';
    v_lic_game          TEXT;
    v_effective_app     TEXT;
    v_policy            JSONB := '{}'::jsonb;
    v_gf                TEXT := '0xAD68E18';
    v_hwid_parts        TEXT[];
    v_hwid_matched      BOOLEAN := false;
    v_part              TEXT;
    v_new_hwids         TEXT;
    v_used_count        INT := 1;
    v_apps              JSONB;
    v_app_elem          JSONB;
    v_app_found         BOOLEAN := false;
    v_app_status        TEXT;
    v_app_announcement  TEXT;
    v_ver_policy        JSONB;
    v_enforced_ver      TEXT;
    v_cur_ver           TEXT;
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
    v_clean_version  := TRIM(COALESCE(p_version, ''));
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
        IF v_req_game = '' THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Application name (app) is required. Legacy client requests without app & secret are blocked.'
            );
        END IF;
        IF v_clean_secret = '' THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'App Secret (secret) is required. Legacy blank-secret authentication is disabled.'
            );
        END IF;
        v_expected_secret := public.fn_rymon_expected_app_secret(v_req_game);
        IF COALESCE(v_expected_secret, '') = '' OR v_clean_secret IS DISTINCT FROM v_expected_secret THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Invalid App Secret! Please verify your application secret credential.'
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

    IF v_req_game != '' THEN
        v_effective_app := v_req_game;
    ELSIF UPPER(v_lic_game) IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL') THEN
        v_effective_app := 'Free Fire MAX';
    ELSE
        v_effective_app := v_lic_game;
    END IF;

    IF NOT v_edge_secret_ok THEN
        IF v_apps IS NULL OR jsonb_typeof(v_apps) != 'array' OR jsonb_array_length(v_apps) = 0 THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Application registry unavailable. Contact administrator.'
            );
        END IF;

        FOR v_app_elem IN SELECT * FROM jsonb_array_elements(v_apps) LOOP
            IF LOWER(TRIM(COALESCE(v_app_elem->>'name', ''))) = LOWER(v_effective_app)
               OR LOWER(TRIM(COALESCE(v_app_elem->>'id', ''))) = LOWER(v_effective_app) THEN
                v_app_found := true;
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

        IF NOT v_app_found THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Unknown or unregistered application "' || v_effective_app || '".'
            );
        END IF;

        v_ver_policy := public.fn_rymon_resolve_app_version_policy(v_effective_app, v_apps, v_policy);
        IF COALESCE((v_ver_policy->>'force_update')::BOOLEAN, false) THEN
            v_enforced_ver := COALESCE(v_ver_policy->>'enforced_version', '');
            v_cur_ver := COALESCE(v_ver_policy->>'current_version', '1.0.0');
            IF NOT public.fn_rymon_is_comparable_semver(v_enforced_ver) THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'error', 'Version enforcement configuration is invalid. Contact administrator.'
                );
            END IF;
            IF v_clean_version = '' OR NOT public.fn_rymon_is_comparable_semver(v_clean_version) THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'status', false,
                    'update_required', true,
                    'force_update', true,
                    'current_version', v_cur_ver,
                    'min_version', COALESCE(v_ver_policy->>'min_version', v_cur_ver),
                    'download_url', COALESCE(v_ver_policy->>'download_url', ''),
                    'error', 'Update required: Client version parameter is required (latest: v' || v_cur_ver || ').'
                );
            END IF;
            IF public.fn_rymon_compare_semver(v_clean_version, v_enforced_ver) < 0 THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'status', false,
                    'update_required', true,
                    'force_update', true,
                    'current_version', v_cur_ver,
                    'min_version', COALESCE(v_ver_policy->>'min_version', v_cur_ver),
                    'download_url', COALESCE(v_ver_policy->>'download_url', ''),
                    'error', 'Update required: Please install v' || v_cur_ver || ' (current: v' || v_clean_version || ').'
                );
            END IF;
        END IF;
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
REVOKE ALL ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_verify_license(TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT) TO anon, authenticated, service_role;

-- 6. Replace rpc_rymon_check_status (drop 5-arg overload to prevent PGRST203)
DROP FUNCTION IF EXISTS public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB);

CREATE OR REPLACE FUNCTION public.rpc_rymon_check_status(
    p_license_key       TEXT,
    p_hwid              TEXT    DEFAULT '',
    p_game              TEXT    DEFAULT '',
    p_edge_verified_app BOOLEAN DEFAULT false,
    p_edge_policy       JSONB   DEFAULT NULL,
    p_secret            TEXT    DEFAULT '',
    p_version           TEXT    DEFAULT ''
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
    v_clean_secret      TEXT := TRIM(COALESCE(p_secret, ''));
    v_clean_version     TEXT := TRIM(COALESCE(p_version, ''));
    v_expected_secret   TEXT;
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
    v_app_found         BOOLEAN := false;
    v_app_status        TEXT;
    v_app_announcement  TEXT;
    v_ver_policy        JSONB;
    v_enforced_ver      TEXT;
    v_cur_ver           TEXT;
    v_cfg_map           JSONB := '{}'::jsonb;
    v_now               TIMESTAMPTZ := clock_timestamp();
    v_edge_secret_ok    BOOLEAN := (auth.role() IS NOT DISTINCT FROM 'service_role')
                                   AND COALESCE(p_edge_verified_app, false)
                                   AND v_req_game != '';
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

    IF NOT v_edge_secret_ok THEN
        IF v_req_game = '' OR v_clean_secret = '' THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Application name (app) and App Secret (secret) are required.'
            );
        END IF;
        v_expected_secret := public.fn_rymon_expected_app_secret(v_req_game);
        IF COALESCE(v_expected_secret, '') = '' OR v_clean_secret IS DISTINCT FROM v_expected_secret THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Invalid App Secret! Please verify your application secret credential.'
            );
        END IF;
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

        IF v_apps IS NULL OR jsonb_typeof(v_apps) != 'array' OR jsonb_array_length(v_apps) = 0 THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Application registry unavailable. Contact administrator.'
            );
        END IF;

        FOR v_app_elem IN SELECT * FROM jsonb_array_elements(v_apps) LOOP
            IF LOWER(TRIM(COALESCE(v_app_elem->>'name', ''))) = LOWER(v_effective_app)
               OR LOWER(TRIM(COALESCE(v_app_elem->>'id', ''))) = LOWER(v_effective_app) THEN
                v_app_found := true;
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

        IF NOT v_app_found THEN
            RETURN jsonb_build_object(
                'valid', false,
                'error', 'Unknown or unregistered application "' || v_effective_app || '".'
            );
        END IF;

        v_ver_policy := public.fn_rymon_resolve_app_version_policy(v_effective_app, v_apps, v_policy);
        IF COALESCE((v_ver_policy->>'force_update')::BOOLEAN, false) THEN
            v_enforced_ver := COALESCE(v_ver_policy->>'enforced_version', '');
            v_cur_ver := COALESCE(v_ver_policy->>'current_version', '1.0.0');
            IF NOT public.fn_rymon_is_comparable_semver(v_enforced_ver) THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'error', 'Version enforcement configuration is invalid. Contact administrator.'
                );
            END IF;
            IF v_clean_version = '' OR NOT public.fn_rymon_is_comparable_semver(v_clean_version) THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'status', false,
                    'update_required', true,
                    'force_update', true,
                    'current_version', v_cur_ver,
                    'min_version', COALESCE(v_ver_policy->>'min_version', v_cur_ver),
                    'download_url', COALESCE(v_ver_policy->>'download_url', ''),
                    'error', 'Update required: Client version parameter is required (latest: v' || v_cur_ver || ').'
                );
            END IF;
            IF public.fn_rymon_compare_semver(v_clean_version, v_enforced_ver) < 0 THEN
                RETURN jsonb_build_object(
                    'valid', false,
                    'status', false,
                    'update_required', true,
                    'force_update', true,
                    'current_version', v_cur_ver,
                    'min_version', COALESCE(v_ver_policy->>'min_version', v_cur_ver),
                    'download_url', COALESCE(v_ver_policy->>'download_url', ''),
                    'error', 'Update required: Please install v' || v_cur_ver || ' (current: v' || v_clean_version || ').'
                );
            END IF;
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
REVOKE ALL ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT, TEXT) TO anon, authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
