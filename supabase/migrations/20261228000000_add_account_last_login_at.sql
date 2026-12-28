-- ==============================================================================
-- ZERO-OVERHEAD USER LAST LOGIN TRACKING (Supabase Free Tier Friendly)
-- What this migration does:
--   1. Adds nullable last_login_at TIMESTAMPTZ on public.rymon_accounts
--      (metadata-only DDL on Postgres 11+, no table rewrite).
--   2. One-time backfill from existing rymon_sessions.created_at (with fallback
--      to rymon_activities LOGIN rows) so existing users show real history.
--   3. Updates rpc_rymon_login to stamp last_login_at = now() inside the EXACT
--      same UPDATE statement it already runs on sign-in (0 extra DB queries!).
--   4. Includes last_login_at in rpc_rymon_get_account and rpc_rymon_get_accounts
--      (0 extra DB queries; ~25 bytes per user row).
-- Safe to re-run (idempotent, wrapped in BEGIN/COMMIT).
-- ==============================================================================

BEGIN;

-- 1. Add nullable column (instant metadata change)
ALTER TABLE public.rymon_accounts
    ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ DEFAULT NULL;

-- 2. Backfill existing accounts from latest session or LOGIN activity log
WITH session_latest AS (
    SELECT account_id, MAX(created_at) AS ts
    FROM public.rymon_sessions
    GROUP BY account_id
),
activity_latest AS (
    SELECT LOWER(TRIM(actor_username)) AS uname, MAX(created_at) AS ts
    FROM public.rymon_activities
    WHERE event_type = 'LOGIN' AND actor_username IS NOT NULL AND TRIM(actor_username) <> ''
    GROUP BY LOWER(TRIM(actor_username))
),
combined AS (
    SELECT
        acc.id AS account_id,
        GREATEST(s.ts, act.ts) AS last_ts
    FROM public.rymon_accounts acc
    LEFT JOIN session_latest s ON s.account_id = acc.id
    LEFT JOIN activity_latest act ON act.uname = LOWER(acc.username)
)
UPDATE public.rymon_accounts a
SET last_login_at = c.last_ts
FROM combined c
WHERE a.id = c.account_id
  AND a.last_login_at IS NULL
  AND c.last_ts IS NOT NULL;

-- 3. Stamp last_login_at inside existing rpc_rymon_login UPDATE (0 extra queries)
CREATE OR REPLACE FUNCTION public.rpc_rymon_login(p_username TEXT, p_password TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_acc public.rymon_accounts%ROWTYPE;
    v_input_hash TEXT;
    v_input_hash_raw TEXT;
    v_is_valid BOOLEAN := false;
    v_new_attempts INT;
    v_session_token TEXT;
    v_rem_secs INT;
    v_cron_active BOOLEAN := false;
    v_login_at TIMESTAMPTZ := now();
BEGIN
    IF p_password IS NULL OR TRIM(p_password) = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Password is required.'
        );
    END IF;

    SELECT * INTO v_acc
    FROM public.rymon_accounts
    WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_username, '')))
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account not found. Check username or register with an administrator.'
        );
    END IF;

    IF v_acc.status = 'BANNED' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account suspended / banned by Administrator.'
        );
    END IF;

    IF v_acc.role != 'owner' AND v_acc.expires_at IS NOT NULL AND v_acc.expires_at < now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account expired on ' || to_char(v_acc.expires_at, 'DD/MM/YYYY')
        );
    END IF;

    IF v_acc.locked_until IS NOT NULL AND v_acc.locked_until > now() THEN
        v_rem_secs := CEIL(EXTRACT(EPOCH FROM (v_acc.locked_until - now())));
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account temporarily locked due to consecutive failed attempts. Please try again in ' || CEIL(v_rem_secs / 60.0) || ' minute(s).'
        );
    END IF;

    IF v_acc.password_hash LIKE '$2%' THEN
        v_is_valid := (
            extensions.crypt(p_password, v_acc.password_hash) = v_acc.password_hash OR
            extensions.crypt(TRIM(p_password), v_acc.password_hash) = v_acc.password_hash
        );
    ELSIF v_acc.password_hash ~ '^[0-9a-fA-F]{64}$' THEN
        v_input_hash := encode(extensions.digest(TRIM(p_password), 'sha256'), 'hex');
        v_input_hash_raw := encode(extensions.digest(p_password, 'sha256'), 'hex');
        v_is_valid := (
            LOWER(v_acc.password_hash) = LOWER(v_input_hash) OR
            LOWER(v_acc.password_hash) = LOWER(v_input_hash_raw)
        );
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
                'error', 'Invalid password. Account locked for 5 minutes due to 5 consecutive failed attempts.'
            );
        ELSE
            UPDATE public.rymon_accounts
            SET failed_attempts = v_new_attempts,
                updated_at = now()
            WHERE id = v_acc.id;
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Invalid password. Please try again. (' || (5 - v_new_attempts) || ' attempts remaining before 5-minute security lockout).'
            );
        END IF;
    END IF;

    IF v_acc.password_hash NOT LIKE '$2%' THEN
        UPDATE public.rymon_accounts
        SET password_hash = extensions.crypt(TRIM(p_password), extensions.gen_salt('bf', 8)),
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
    DELETE FROM public.rymon_sessions WHERE account_id = v_acc.id AND expires_at <= now();
    INSERT INTO public.rymon_sessions (account_id, session_token, expires_at)
    VALUES (v_acc.id, v_session_token, now() + INTERVAL '7 days');

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES (
        'User Sign In',
        'LOGIN',
        'Signed in as ' || v_acc.role || ' (' || v_acc.username || ')',
        v_acc.username,
        'SUCCESS'
    );

    RETURN jsonb_build_object(
        'success', true,
        'user', jsonb_build_object(
            'id', v_acc.id,
            'username', v_acc.username,
            'role', v_acc.role,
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

-- 4. Return last_login_at from rpc_rymon_get_account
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
        'last_login_at', v_acc.last_login_at,
        'permissions', v_acc.permissions
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_rymon_get_account(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_get_account(TEXT, TEXT) TO anon, authenticated, service_role;

-- 5. Recreate rpc_rymon_get_accounts with last_login_at column (preserves root & downline isolation)
DROP FUNCTION IF EXISTS public.rpc_rymon_get_accounts(TEXT);

CREATE FUNCTION public.rpc_rymon_get_accounts(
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
    last_login_at TIMESTAMPTZ,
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
        SELECT a.id, a.username, a.email, a.role, a.balance, a.uplink, a.referral_code, a.status, a.expires_at, a.last_login_at, a.permissions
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
        SELECT a.id, a.username, a.email, a.role, a.balance, a.uplink, a.referral_code, a.status, a.expires_at, a.last_login_at, a.permissions
        FROM public.rymon_accounts a
        WHERE LOWER(a.username) IN (SELECT uname FROM dl)
          AND LOWER(a.username) != 'debajoyti'
        ORDER BY a.balance DESC;
    END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.rpc_rymon_get_accounts(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_get_accounts(TEXT) TO anon, authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
