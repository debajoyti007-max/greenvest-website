-- ==============================================================================
-- SECURITY & CLEANUP HARDENING MIGRATION
-- Target Project: zvjqpigduyvczidzafus
-- Objectives:
--   1. Remove 'registered_apps' (contains app secrets) and 'hwid_reset_daily_log'
--      from anon-readable rymon_system_config_public_read RLS policy
--   2. Enrich rpc_rymon_public_boot_config() with safe non-secret app display metadata
--   3. Add session-enforced rpc_rymon_get_registered_apps() (secrets for Owner only)
--   4. Add session-enforced rpc_rymon_get_streamer_controls() (no non-existent id col)
-- ==============================================================================

-- 1. Restrict rymon_system_config_public_read (exclude registered_apps & hwid_reset_daily_log)
DROP POLICY IF EXISTS "rymon_system_config_public_read" ON public.rymon_system_config;
CREATE POLICY "rymon_system_config_public_read" ON public.rymon_system_config
FOR SELECT TO anon, authenticated
USING (
    key IN (
        'global_key_prices',
        'user_custom_prices',
        'sovereign_security_policy',
        'paused_key_timestamps',
        'referral_subscription_days',
        'site_branding',
        'single_device_login',
        'trial_key_settings'
    )
);

-- 2. Enriched Sanitized Public Boot Config RPC (never exposes app secrets)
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
                    'package_name', COALESCE(elem->>'package_name', ''),
                    'platform', COALESCE(NULLIF(TRIM(COALESCE(elem->>'platform', '')), ''), 'Android Mobile'),
                    'icon', COALESCE(NULLIF(TRIM(COALESCE(elem->>'icon', '')), ''), '🎮'),
                    'description', COALESCE(elem->>'description', ''),
                    'created_at', COALESCE(elem->>'created_at', ''),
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

-- 3. Session-Enforced Registered Apps RPC (returns secrets ONLY to authenticated Owner)
CREATE OR REPLACE FUNCTION public.rpc_rymon_get_registered_apps(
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
    v_apps_raw JSONB := '[]'::jsonb;
    v_apps_out JSONB := '[]'::jsonb;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL THEN
        RETURN (public.rpc_rymon_public_boot_config()->'apps');
    END IF;

    IF v_actor.role = 'owner' OR LOWER(v_actor.username) = 'debajoyti' THEN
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
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_get_registered_apps(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_get_registered_apps(TEXT) TO anon, authenticated, service_role;

-- 4. Session-Enforced Streamer Controls RPC (matches actual rymon_streamer_controls columns)
CREATE OR REPLACE FUNCTION public.rpc_rymon_get_streamer_controls(
    p_session_token TEXT DEFAULT '',
    p_limit         INT  DEFAULT 250
)
RETURNS TABLE (
    license_key    TEXT,
    streamer_name  TEXT,
    is_active      BOOLEAN,
    is_online      BOOLEAN,
    is_paused      BOOLEAN,
    last_heartbeat TIMESTAMPTZ,
    creator        TEXT,
    updated_at     TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_lim   INT := GREATEST(1, LEAST(1000, COALESCE(p_limit, 250)));
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, '');
    IF v_actor.id IS NULL OR v_actor.role = 'streamer' THEN
        RETURN;
    END IF;

    IF LOWER(v_actor.username) = 'debajoyti' THEN
        RETURN QUERY
        SELECT sc.license_key, sc.streamer_name, sc.is_active, sc.is_online, sc.is_paused, sc.last_heartbeat, sc.creator, sc.updated_at
        FROM public.rymon_streamer_controls sc
        ORDER BY sc.updated_at DESC
        LIMIT v_lim;
        RETURN;
    END IF;

    IF v_actor.role IN ('owner', 'admin') THEN
        RETURN QUERY
        WITH RECURSIVE downline AS (
            SELECT LOWER(a.username) AS uname FROM public.rymon_accounts a WHERE LOWER(a.username) = LOWER(v_actor.username)
            UNION ALL
            SELECT LOWER(a.username) FROM public.rymon_accounts a INNER JOIN downline d ON LOWER(a.uplink) = d.uname
            WHERE LOWER(a.username) != 'debajoyti'
        )
        SELECT sc.license_key, sc.streamer_name, sc.is_active, sc.is_online, sc.is_paused, sc.last_heartbeat, sc.creator, sc.updated_at
        FROM public.rymon_streamer_controls sc
        WHERE LOWER(COALESCE(sc.creator, '')) IN (SELECT uname FROM downline)
          AND LOWER(COALESCE(sc.creator, '')) != 'debajoyti'
        ORDER BY sc.updated_at DESC
        LIMIT v_lim;
        RETURN;
    END IF;

    RETURN QUERY
    SELECT sc.license_key, sc.streamer_name, sc.is_active, sc.is_online, sc.is_paused, sc.last_heartbeat, sc.creator, sc.updated_at
    FROM public.rymon_streamer_controls sc
    WHERE LOWER(COALESCE(sc.creator, '')) = LOWER(v_actor.username)
    ORDER BY sc.updated_at DESC
    LIMIT v_lim;
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_rymon_get_streamer_controls(TEXT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_get_streamer_controls(TEXT, INT) TO anon, authenticated, service_role;
