-- ============================================================================
-- Migration: 20261203000000_expose_per_app_version_controls.sql
-- Purpose:
--   Expose per-app KeyAuth versioning metadata (`min_version`, `version_mode`,
--   and explicit boolean `force_update` when configured) from
--   public.rpc_rymon_public_boot_config() with zero additional DB queries so
--   both Cloudflare Edge boot config (?action=config) and non-owner dashboard
--   sessions stay aligned with registered_apps rules.
-- ============================================================================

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
                    'min_version', COALESCE(NULLIF(TRIM(COALESCE(elem->>'min_version', '')), ''), ''),
                    'version_mode', COALESCE(NULLIF(TRIM(COALESCE(elem->>'version_mode', '')), ''), ''),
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
