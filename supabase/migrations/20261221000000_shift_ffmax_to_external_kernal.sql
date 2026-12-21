-- ==============================================================================
-- SHIFT ALL FREE FIRE MAX KEYS TO "external kernal" & REMOVE FF MAX BACKEND
-- Target primary app (existing live entry in registered_apps):
--   id:   'external_kernal_qr5v'
--   name: 'external kernal'
--
-- What this migration does atomically:
--   1. Shifts all rymon_licenses rows from Free Fire MAX / ff_max / blank -> 'external kernal'
--      (preserves license_key strings, expiry, HWIDs, paused state, devices, creator).
--   2. Shifts rymon_streamer_controls (if present) and rymon_activities labels.
--   3. Removes ff_max / Free Fire MAX from rymon_system_config.registered_apps while
--      PRESERVING external_kernal_qr5v and its real stored secret untouched.
--   4. Migrates app_key_prices, user_custom_prices, rymon_accounts.permissions, and
--      rymon_referrals.default_permissions (replaces allow_ff_max -> allow_primary_app
--      and replaces 'Free Fire MAX' in allowed_apps with 'external kernal').
--   5. Updates column defaults and all app/secret/auth/pricing/generation RPCs to
--      remove every Free Fire MAX / ff_max / ff_max_sec_* reference cleanly.
-- ==============================================================================

BEGIN;

-- 1. Shift existing keys (keeps exact key strings, expiry, HWID, status, creator intact)
UPDATE public.rymon_licenses
SET game = 'external kernal',
    updated_at = now()
WHERE LOWER(TRIM(COALESCE(game, ''))) IN ('free fire max', 'ff_max', 'ffmax', '');

ALTER TABLE public.rymon_licenses
    ALTER COLUMN game SET DEFAULT 'external kernal';

-- Optional legacy streamer table (safe if absent or dropped in future)
DO $$
BEGIN
    IF to_regclass('public.rymon_streamer_controls') IS NOT NULL THEN
        EXECUTE $q$
            UPDATE public.rymon_streamer_controls
            SET game_name = 'external kernal'
            WHERE LOWER(TRIM(COALESCE(game_name, ''))) IN ('free fire max', 'ff_max', 'ffmax', '')
        $q$;
        EXECUTE $q$
            ALTER TABLE public.rymon_streamer_controls
                ALTER COLUMN game_name SET DEFAULT 'external kernal'
        $q$;
    END IF;
END $$;

UPDATE public.rymon_activities
SET game = 'external kernal'
WHERE LOWER(TRIM(COALESCE(game, ''))) IN ('free fire max', 'ff_max', 'ffmax');

ALTER TABLE public.rymon_activities
    ALTER COLUMN game SET DEFAULT 'external kernal';

-- 2. Remove ff_max from registered_apps while preserving external_kernal_qr5v + its real secret
UPDATE public.rymon_system_config
SET value = COALESCE(
        (
            SELECT jsonb_agg(elem)
            FROM jsonb_array_elements(value) AS elem
            WHERE LOWER(TRIM(COALESCE(elem->>'id', ''))) NOT IN ('ff_max', 'ffmax')
              AND LOWER(TRIM(COALESCE(elem->>'name', ''))) NOT IN ('free fire max', 'ff_max', 'ffmax')
        ),
        '[]'::jsonb
    ),
    updated_at = now()
WHERE key = 'registered_apps'
  AND jsonb_typeof(value) = 'array';

-- Ensure external kernal exists if someone ran this against a fresh empty registry
UPDATE public.rymon_system_config
SET value = value || jsonb_build_array(
        jsonb_build_object(
            'id', 'external_kernal_qr5v',
            'name', 'external kernal',
            'package_name', '',
            'platform', 'Custom Platform',
            'icon', '🎮',
            'status', 'ACTIVE',
            'version', '1.0.0',
            'min_version', '1.0.0',
            'version_mode', 'strict',
            'force_update', true,
            'download_url', '',
            'announcement', '',
            'description', 'Custom KeyAuth Application',
            'created_at', now()::text
        )
    ),
    updated_at = now()
WHERE key = 'registered_apps'
  AND jsonb_typeof(value) = 'array'
  AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(value) AS elem
      WHERE LOWER(TRIM(COALESCE(elem->>'id', ''))) = 'external_kernal_qr5v'
         OR LOWER(TRIM(COALESCE(elem->>'name', ''))) = 'external kernal'
  );

-- 3. Migrate app_key_prices ('free fire max' -> 'external kernal', never overwrites existing external kernal price)
UPDATE public.rymon_system_config
SET value = COALESCE(
        (
            SELECT jsonb_object_agg(
                CASE
                    WHEN LOWER(TRIM(k)) IN ('free fire max', 'ff_max', 'ffmax') THEN 'external kernal'
                    ELSE k
                END,
                v
            )
            FROM (
                SELECT k, v
                FROM jsonb_each(value) AS e(k, v)
                WHERE NOT (
                    LOWER(TRIM(k)) IN ('free fire max', 'ff_max', 'ffmax')
                    AND EXISTS (
                        SELECT 1 FROM jsonb_each(value) AS ex(ek, ev)
                        WHERE LOWER(TRIM(ek)) = 'external kernal'
                    )
                )
            ) filtered
        ),
        '{}'::jsonb
    ),
    updated_at = now()
WHERE key = 'app_key_prices'
  AND jsonb_typeof(value) = 'object';

-- 4. Migrate user_custom_prices ('<user>::free fire max' -> '<user>::external kernal', never overwrites existing override)
UPDATE public.rymon_system_config
SET value = COALESCE(
        (
            SELECT jsonb_object_agg(
                CASE
                    WHEN LOWER(TRIM(k)) LIKE '%::free fire max' THEN REGEXP_REPLACE(k, '::free fire max$', '::external kernal', 'i')
                    WHEN LOWER(TRIM(k)) LIKE '%::ff_max' THEN REGEXP_REPLACE(k, '::ff_max$', '::external kernal', 'i')
                    WHEN LOWER(TRIM(k)) LIKE '%::ffmax' THEN REGEXP_REPLACE(k, '::ffmax$', '::external kernal', 'i')
                    ELSE k
                END,
                v
            )
            FROM (
                SELECT k, v
                FROM jsonb_each(value) AS e(k, v)
                WHERE NOT (
                    (
                        LOWER(TRIM(k)) LIKE '%::free fire max'
                        OR LOWER(TRIM(k)) LIKE '%::ff_max'
                        OR LOWER(TRIM(k)) LIKE '%::ffmax'
                    )
                    AND EXISTS (
                        SELECT 1 FROM jsonb_each(value) AS ex(ek, ev)
                        WHERE LOWER(TRIM(ek)) = REGEXP_REPLACE(LOWER(TRIM(k)), '::(free fire max|ff_max|ffmax)$', '::external kernal')
                    )
                )
            ) filtered
        ),
        '{}'::jsonb
    ),
    updated_at = now()
WHERE key = 'user_custom_prices'
  AND jsonb_typeof(value) = 'object';

-- 5. Migrate account permissions: replace allow_ff_max -> allow_primary_app and FF MAX allowed_apps entries -> 'external kernal'
UPDATE public.rymon_accounts
SET permissions = (
    (COALESCE(permissions, '{}'::jsonb) - 'allow_ff_max')
    || CASE
        WHEN (COALESCE(permissions, '{}'::jsonb) ? 'allow_ff_max')
             AND (permissions->>'allow_ff_max') IS NOT NULL THEN
            jsonb_build_object('allow_primary_app', COALESCE((permissions->>'allow_ff_max')::BOOLEAN, false))
        ELSE '{}'::jsonb
    END
    || CASE
        WHEN jsonb_typeof(COALESCE(permissions, '{}'::jsonb)->'allowed_apps') = 'array' THEN
            jsonb_build_object(
                'allowed_apps',
                COALESCE(
                    (
                        SELECT jsonb_agg(DISTINCT mapped)
                        FROM (
                            SELECT CASE
                                WHEN LOWER(TRIM(entry)) IN ('free fire max', 'ff_max', 'ffmax') THEN 'external kernal'
                                ELSE TRIM(entry)
                            END AS mapped
                            FROM jsonb_array_elements_text(permissions->'allowed_apps') AS entry
                            WHERE TRIM(COALESCE(entry, '')) != ''
                        ) m
                    ),
                    '[]'::jsonb
                )
            )
        ELSE '{}'::jsonb
    END
),
updated_at = now()
WHERE permissions IS NOT NULL
  AND (
      permissions ? 'allow_ff_max'
      OR (
          jsonb_typeof(permissions->'allowed_apps') = 'array'
          AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(permissions->'allowed_apps') AS entry
              WHERE LOWER(TRIM(entry)) IN ('free fire max', 'ff_max', 'ffmax')
          )
      )
  );

-- 6. Migrate referral default_permissions the exact same way
UPDATE public.rymon_referrals
SET default_permissions = (
    (COALESCE(default_permissions, '{}'::jsonb) - 'allow_ff_max')
    || CASE
        WHEN (COALESCE(default_permissions, '{}'::jsonb) ? 'allow_ff_max')
             AND (default_permissions->>'allow_ff_max') IS NOT NULL THEN
            jsonb_build_object('allow_primary_app', COALESCE((default_permissions->>'allow_ff_max')::BOOLEAN, false))
        ELSE '{}'::jsonb
    END
    || CASE
        WHEN jsonb_typeof(COALESCE(default_permissions, '{}'::jsonb)->'allowed_apps') = 'array' THEN
            jsonb_build_object(
                'allowed_apps',
                COALESCE(
                    (
                        SELECT jsonb_agg(DISTINCT mapped)
                        FROM (
                            SELECT CASE
                                WHEN LOWER(TRIM(entry)) IN ('free fire max', 'ff_max', 'ffmax') THEN 'external kernal'
                                ELSE TRIM(entry)
                            END AS mapped
                            FROM jsonb_array_elements_text(default_permissions->'allowed_apps') AS entry
                            WHERE TRIM(COALESCE(entry, '')) != ''
                        ) m
                    ),
                    '[]'::jsonb
                )
            )
        ELSE '{}'::jsonb
    END
),
updated_at = now()
WHERE default_permissions IS NOT NULL
  AND (
      default_permissions ? 'allow_ff_max'
      OR (
          jsonb_typeof(default_permissions->'allowed_apps') = 'array'
          AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(default_permissions->'allowed_apps') AS entry
              WHERE LOWER(TRIM(entry)) IN ('free fire max', 'ff_max', 'ffmax')
          )
      )
  );

-- 7. Remove hardcoded ff_max_sec_* secret fallback from fn_rymon_compute_app_secret
CREATE OR REPLACE FUNCTION public.fn_rymon_compute_app_secret(p_app_name TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
    v_name TEXT := TRIM(COALESCE(p_app_name, ''));
    v_h1   BIGINT := 2166136261; -- 0x811c9dc5
    v_h2   BIGINT := 1431655765; -- 0x55555555
    v_i    INT;
    v_ch   INT;
    v_p1   TEXT;
    v_p2   TEXT;
BEGIN
    IF v_name = '' THEN
        RETURN '';
    END IF;
    FOR v_i IN 1..char_length(v_name) LOOP
        v_ch := ascii(substr(v_name, v_i, 1));
        v_h1 := ((v_h1 # v_ch::BIGINT) * 16777619::BIGINT) & 4294967295::BIGINT;
        v_h2 := ((v_h2 * 33::BIGINT) + v_ch::BIGINT) & 4294967295::BIGINT;
    END LOOP;
    v_p1 := lpad(to_hex(v_h1), 8, '0');
    v_p2 := lpad(to_hex(v_h2), 8, '0');
    RETURN substring(v_p1 || v_p2 || '1e584eab26bac5030d2a5fbfec013059afac1d348431d892632d8961' FROM 1 FOR 48);
END;
$$;
REVOKE ALL ON FUNCTION public.fn_rymon_compute_app_secret(TEXT) FROM PUBLIC, anon, authenticated;

-- 8. Update fn_rymon_resolve_app_version_policy -> primary app is external kernal (external_kernal_qr5v)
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

    v_is_primary_apk := (v_target_lower IN ('external kernal', 'external_kernal_qr5v'))
                        OR LOWER(TRIM(COALESCE(v_matched_app->>'id', ''))) = 'external_kernal_qr5v'
                        OR LOWER(TRIM(COALESCE(v_matched_app->>'name', ''))) = 'external kernal';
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

-- 9. Update fn_rymon_get_key_unit_cost -> primary app is 'external kernal'
CREATE OR REPLACE FUNCTION public.fn_rymon_get_key_unit_cost(
    p_username TEXT,
    p_plan     TEXT DEFAULT '1 Day',
    p_days     INT  DEFAULT NULL,
    p_game     TEXT DEFAULT 'external kernal'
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
    v_is_primary     BOOLEAN := TRUE;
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

    v_is_primary := (v_clean_game = '' OR LOWER(v_clean_game) IN ('external kernal', 'external_kernal_qr5v'));
    v_canonical_game := CASE WHEN v_is_primary THEN 'external kernal' ELSE LOWER(v_clean_game) END;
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
        IF v_is_primary THEN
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
        IF v_is_primary THEN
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

-- 10. Update fn_rymon_is_app_allowed -> primary app is 'external kernal' (preserves root owner isolation)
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
    v_clean_game         TEXT := TRIM(COALESCE(p_game, 'external kernal'));
    v_is_primary         BOOLEAN := FALSE;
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
        v_clean_game := 'external kernal';
    END IF;
    v_is_primary := (LOWER(v_clean_game) IN ('external kernal', 'external_kernal_qr5v'));

    IF v_is_primary THEN
        IF (v_perms ? 'allow_primary_app') AND (v_perms->>'allow_primary_app') IS NOT NULL THEN
            RETURN COALESCE((v_perms->>'allow_primary_app')::BOOLEAN, false);
        END IF;
        IF v_explicit THEN
            IF jsonb_typeof(v_perms->'allowed_apps') = 'array' THEN
                SELECT EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements_text(v_perms->'allowed_apps') AS entry
                    WHERE LOWER(TRIM(entry)) IN ('external kernal', 'external_kernal_qr5v')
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

-- 11. Update rpc_rymon_generate_key (single-table rymon_licenses, default 'external kernal')
CREATE OR REPLACE FUNCTION public.rpc_rymon_generate_key(
    p_creator_username TEXT,
    p_game             TEXT DEFAULT 'external kernal',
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
    v_is_primary  BOOLEAN := FALSE;
    v_is_root     BOOLEAN := FALSE;
    v_is_owner    BOOLEAN := FALSE;
    v_is_trial    BOOLEAN := FALSE;
    v_allow_trial BOOLEAN := FALSE;
    v_game_tag    TEXT := 'EK';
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

    v_clean_game := TRIM(COALESCE(p_game, 'external kernal'));
    IF v_clean_game = '' THEN v_clean_game := 'external kernal'; END IF;
    v_clean_plan := COALESCE(NULLIF(TRIM(REGEXP_REPLACE(COALESCE(p_plan, '1 Day'), '\s*\[VIP\]', '', 'gi')), ''), '1 Day');
    v_is_primary := (LOWER(v_clean_game) IN ('external kernal', 'external_kernal_qr5v'));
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

    IF v_is_primary THEN
        v_game_tag := 'EK';
        v_clean_game := 'external kernal';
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

-- 12. Update rpc_rymon_create_referral -> uses allow_primary_app & 'external kernal'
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
    v_admin_primary  BOOLEAN := TRUE;
    v_actor_perms    JSONB := '{}'::jsonb;
    v_actor_primary  BOOLEAN := FALSE;
    v_actor_wildcard BOOLEAN := FALSE;
    v_actor_can_gen  BOOLEAN := TRUE;
    v_actor_trial    BOOLEAN := TRUE;
    v_actor_max_dev  INT := 300;
    v_actor_max_bulk INT := 50;
    v_req_primary    BOOLEAN := FALSE;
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
        v_actor_primary := public.fn_rymon_is_app_allowed(v_actor, 'external kernal', v_policy, v_apps);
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
            v_req_primary := COALESCE((p_permissions->>'allow_primary_app')::BOOLEAN, v_actor_primary) AND v_actor_primary;
            v_req_wildcard := COALESCE((p_permissions->>'allow_custom_apps')::BOOLEAN, false) AND v_actor_wildcard;
            v_req_can_gen := COALESCE((p_permissions->>'generate_key')::BOOLEAN, true) AND v_actor_can_gen;

            IF v_req_primary THEN
                v_filtered_apps := v_filtered_apps || jsonb_build_array('external kernal');
            END IF;
            IF jsonb_typeof(p_permissions->'allowed_apps') = 'array' THEN
                FOR v_app_entry IN SELECT jsonb_array_elements_text(p_permissions->'allowed_apps') LOOP
                    v_app_clean := TRIM(COALESCE(v_app_entry, ''));
                    IF v_app_clean != '' AND LOWER(v_app_clean) NOT IN ('external kernal', 'external_kernal_qr5v') THEN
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
            v_req_primary := v_actor_primary;
            v_req_wildcard := v_actor_wildcard;
            v_req_can_gen := v_actor_can_gen;
            IF v_req_primary THEN
                v_filtered_apps := v_filtered_apps || jsonb_build_array('external kernal');
            END IF;
            IF jsonb_typeof(v_actor_perms->'allowed_apps') = 'array' THEN
                FOR v_app_entry IN SELECT jsonb_array_elements_text(v_actor_perms->'allowed_apps') LOOP
                    v_app_clean := TRIM(COALESCE(v_app_entry, ''));
                    IF v_app_clean != '' AND LOWER(v_app_clean) NOT IN ('external kernal', 'external_kernal_qr5v') THEN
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
            'allow_primary_app', v_req_primary,
            'allow_custom_apps', v_req_wildcard,
            'allowed_apps', v_filtered_apps,
            'allow_trial_keys', v_req_trial,
            'allow_multi_device', v_req_multi,
            'max_devices_override', v_req_dev_ovr,
            'max_bulk_override', v_req_bulk_ovr
        );
    ELSE
        SELECT COALESCE(value, '{}'::jsonb) INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
        v_admin_primary := public.fn_rymon_is_app_allowed(v_actor, 'external kernal', v_policy, NULL);
        v_eff_perms := jsonb_build_object(
            'dashboard', true,
            'generate_key', true,
            'license_keys', true,
            'telegram_bot', false,
            'account_settings', true,
            'allow_custom_apps', false,
            'allow_primary_app', v_admin_primary,
            'allowed_apps', CASE WHEN v_admin_primary THEN jsonb_build_array('external kernal') ELSE '[]'::jsonb END,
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

-- 13. Update rpc_rymon_verify_license -> default app 'external kernal'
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

    v_lic_game := TRIM(COALESCE(v_lic.game, 'external kernal'));
    IF v_lic_game = '' THEN v_lic_game := 'external kernal'; END IF;

    IF v_req_game != '' THEN
        v_effective_app := v_req_game;
    ELSIF UPPER(v_lic_game) IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL') THEN
        v_effective_app := 'external kernal';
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

-- 14. Update rpc_rymon_check_status -> default app 'external kernal'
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

    v_lic_game := TRIM(COALESCE(v_lic.game, 'external kernal'));
    IF v_lic_game = '' THEN v_lic_game := 'external kernal'; END IF;
    IF v_req_game != '' THEN
        v_effective_app := v_req_game;
    ELSIF UPPER(v_lic_game) IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL') THEN
        v_effective_app := 'external kernal';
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

-- 15. Update rpc_rymon_verify_web_key -> default app 'external kernal'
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

    v_lic_game := TRIM(COALESCE(v_lic.game, 'external kernal'));
    IF v_lic_game = '' THEN v_lic_game := 'external kernal'; END IF;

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

COMMIT;

NOTIFY pgrst, 'reload schema';
