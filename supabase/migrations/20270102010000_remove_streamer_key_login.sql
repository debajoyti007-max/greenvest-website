-- ==============================================================================
-- REMOVE STREAMER KEY LOGIN & LOCK LICENSE VERIFICATION TO EDGE GATEWAY ONLY
-- Idempotent migration (safe to re-run, wrapped in BEGIN/COMMIT).
--
-- Changes:
--   1. Drops public.rpc_rymon_verify_web_key(TEXT) (Streamer Key web login RPC).
--   2. Revokes PUBLIC, anon, authenticated EXECUTE on public.rpc_rymon_verify_license
--      so ALL license verification traffic must flow through the Cloudflare Edge
--      Gateway (service_role) and can no longer bypass edge rate limits/WAF.
--   3. Deletes any active rymon_sessions belonging to role = 'streamer' and
--      rejects streamer accounts in rpc_rymon_login.
-- ==============================================================================

BEGIN;

-- 1. Drop obsolete Streamer Key web login RPC
DROP FUNCTION IF EXISTS public.rpc_rymon_verify_web_key(TEXT);

-- 2. Lock rpc_rymon_verify_license strictly to service_role (Edge Gateway only)
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT p.oid::regprocedure AS sig
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'rpc_rymon_verify_license'
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
    END LOOP;
END $$;

-- 3. Purge any existing streamer sessions
DELETE FROM public.rymon_sessions s
USING public.rymon_accounts a
WHERE s.account_id = a.id
  AND LOWER(COALESCE(a.role, '')) = 'streamer';

-- 4. Reject streamer role inside rpc_rymon_login
CREATE OR REPLACE FUNCTION public.rpc_rymon_login(p_username TEXT, p_password TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_acc           public.rymon_accounts%ROWTYPE;
    v_is_valid      BOOLEAN := false;
    v_new_attempts  INT;
    v_session_token TEXT;
    v_token_hash    TEXT;
    v_cron_active   BOOLEAN := false;
    v_login_at      TIMESTAMPTZ := now();
    v_dummy_hash    CONSTANT TEXT := '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
BEGIN
    IF p_password IS NULL OR p_password = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid username or password.');
    END IF;

    SELECT * INTO v_acc
    FROM public.rymon_accounts
    WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_username, '')))
    FOR UPDATE;

    IF NOT FOUND THEN
        PERFORM extensions.crypt(p_password, v_dummy_hash);
        RETURN jsonb_build_object('success', false, 'error', 'Invalid username or password.');
    END IF;

    IF v_acc.locked_until IS NOT NULL AND v_acc.locked_until > now() THEN
        PERFORM extensions.crypt(p_password, v_dummy_hash);
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account temporarily locked due to consecutive failed attempts. Please try again shortly.'
        );
    END IF;

    IF v_acc.password_hash LIKE '$2%' THEN
        v_is_valid := (extensions.crypt(p_password, v_acc.password_hash) = v_acc.password_hash);
    ELSE
        PERFORM extensions.crypt(p_password, v_dummy_hash);
        v_is_valid := false;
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
                'error', 'Account temporarily locked due to consecutive failed attempts. Please try again in 5 minutes.'
            );
        ELSE
            UPDATE public.rymon_accounts
            SET failed_attempts = v_new_attempts,
                updated_at = now()
            WHERE id = v_acc.id;
            RETURN jsonb_build_object('success', false, 'error', 'Invalid username or password.');
        END IF;
    END IF;

    IF LOWER(COALESCE(v_acc.role, '')) = 'streamer' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Streamer web login has been retired.');
    END IF;

    IF v_acc.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Account suspended / banned by Administrator.');
    END IF;

    IF v_acc.role != 'owner' AND v_acc.expires_at IS NOT NULL AND v_acc.expires_at < now() THEN
        RETURN jsonb_build_object('success', false, 'error', 'Account expired on ' || to_char(v_acc.expires_at, 'DD/MM/YYYY'));
    END IF;

    IF v_acc.password_hash ~ '^\$2[abx]\$0[4-9]\$' THEN
        UPDATE public.rymon_accounts
        SET password_hash = extensions.crypt(p_password, extensions.gen_salt('bf', 10)),
            failed_attempts = 0,
            locked_until = NULL,
            last_login_at = v_login_at,
            updated_at = v_login_at
        WHERE id = v_acc.id;
    ELSE
        UPDATE public.rymon_accounts
        SET failed_attempts = 0,
            locked_until = NULL,
            last_login_at = v_login_at,
            updated_at = v_login_at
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
    v_token_hash := public.fn_rymon_hash_session_token(v_session_token);

    DELETE FROM public.rymon_sessions WHERE account_id = v_acc.id AND expires_at <= now();
    INSERT INTO public.rymon_sessions (account_id, session_token, token_is_hashed, expires_at)
    VALUES (v_acc.id, v_token_hash, true, now() + INTERVAL '7 days');

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('User Sign In', 'LOGIN', 'Signed in as ' || v_acc.role || ' (' || v_acc.username || ')', v_acc.username, 'SUCCESS');

    RETURN jsonb_build_object(
        'success', true,
        'user', jsonb_build_object(
            'id', v_acc.id,
            'username', v_acc.username,
            'role', v_acc.role,
            'is_root_owner', (LOWER(v_acc.username) = 'debajoyti'),
            'balance', v_acc.balance,
            'email', v_acc.email,
            'uplink', v_acc.uplink,
            'referral_code', v_acc.referral_code,
            'status', v_acc.status,
            'expires_at', v_acc.expires_at,
            'last_login_at', v_login_at,
            'permissions', v_acc.permissions,
            'session_token', v_session_token
        )
    );
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_login(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_login(TEXT, TEXT) TO anon, authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
