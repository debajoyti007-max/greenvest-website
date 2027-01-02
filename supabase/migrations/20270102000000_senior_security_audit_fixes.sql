-- ==============================================================================
-- SENIOR SECURITY AUDIT FIXES (2027-01-02)
-- Idempotent migration (safe to re-run, wrapped in BEGIN/COMMIT).
--
-- Fixes applied:
--   1. [CRITICAL] rpc_rymon_set_system_config: lock ALL system config keys
--      strictly to Root Owner (@debajoyti) or service_role + 256 KiB payload cap.
--      Blocks free-key price tampering & global hwid_reset_daily_log wiping.
--   2. [HIGH] HWID validation: reject '|', ASCII control chars, >128 chars, and
--      empty/short normalized HWIDs in rpc_rymon_verify_license &
--      rpc_rymon_check_status; add SET search_path to helper functions.
--   3. [HIGH] Session token hashing: store SHA-256(session_token) in
--      public.rymon_sessions with idempotent token_is_hashed backfill so live
--      browser sessions stay valid without storing plaintext tokens.
--   4. [HIGH] Password hardening: remove unsalted SHA-256 login acceptance,
--      raise minimum password length to 8 chars, and upgrade bcrypt cost to 10.
--   5. [MEDIUM] User enumeration & timing oracle: uniform login error + dummy
--      crypt() verification on missing usernames; add is_root_owner flag.
--   6. [MEDIUM] Self-service HWID reset: move daily reset tracking out of the
--      single-row JSONB lock into indexed public.rymon_hwid_reset_logs; remove
--      unconditional service_role override; reduce key enumeration; cap length.
--   7. [MEDIUM] Remove hardcoded 'ryzen' owner bypass & add deterministic
--      FOR UPDATE row locking + numeric caps in rpc_rymon_transfer_balance and
--      rpc_rymon_create_referral; inherit admin's generate_key permission.
--   8. [MEDIUM/LOW] Add CSPRNG fn_rymon_generate_app_secret(); revoke anon on
--      rpc_rymon_check_status & rpc_rymon_increment_apk_downloads; bound string
--      inputs in register/broadcast RPCs; add FOR UPDATE in reset_password &
--      delete_referral.
--
-- Operational notes (zero silent breakage for live clients):
--   - rpc_rymon_verify_license stays granted to anon until Streamer web login
--     is migrated behind the Cloudflare Edge Gateway.
--   - Existing apps keep working with their stored secrets; to rotate any
--     legacy deterministic secret from Supabase SQL Editor (service_role):
--       UPDATE public.rymon_system_config
--       SET value = (
--         SELECT jsonb_agg(
--           jsonb_set(elem, '{secret}', to_jsonb(public.fn_rymon_generate_app_secret()))
--         ) FROM jsonb_array_elements(value) AS elem
--       ), updated_at = now()
--       WHERE key = 'registered_apps';
--     (Then update connected clients with the new secrets from the Apps panel.)
--   - Any account still using a non-bcrypt password hash must be reset by the
--     Owner after applying this migration.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Session Token Hashing (Zero-Downtime Backfill)
-- ------------------------------------------------------------------------------
ALTER TABLE public.rymon_sessions
    ADD COLUMN IF NOT EXISTS token_is_hashed BOOLEAN NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.fn_rymon_hash_session_token(p_token TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public, extensions
AS $function$
    SELECT encode(extensions.digest(TRIM(COALESCE(p_token, '')), 'sha256'), 'hex');
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_hash_session_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rymon_hash_session_token(TEXT) TO service_role;

UPDATE public.rymon_sessions
SET session_token = public.fn_rymon_hash_session_token(session_token),
    token_is_hashed = true
WHERE token_is_hashed = false
  AND TRIM(COALESCE(session_token, '')) != '';

CREATE OR REPLACE FUNCTION public.fn_rymon_resolve_session(
    p_session_token TEXT DEFAULT '',
    p_claimed_actor TEXT DEFAULT ''
)
RETURNS public.rymon_accounts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_acc        public.rymon_accounts%ROWTYPE;
    v_clean_tok  TEXT := TRIM(COALESCE(p_session_token, ''));
    v_token_hash TEXT;
    v_claimed    TEXT := LOWER(TRIM(COALESCE(p_claimed_actor, '')));
BEGIN
    IF auth.role() = 'service_role' THEN
        IF v_claimed = '' THEN
            v_claimed := 'debajoyti';
        END IF;
        SELECT * INTO v_acc
        FROM public.rymon_accounts
        WHERE LOWER(username) = v_claimed
          AND status = 'ACTIVE'
          AND (role = 'owner' OR expires_at IS NULL OR expires_at > now())
        LIMIT 1;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
        RETURN v_acc;
    END IF;

    IF v_clean_tok = '' THEN
        RETURN NULL;
    END IF;

    v_token_hash := public.fn_rymon_hash_session_token(v_clean_tok);

    SELECT a.* INTO v_acc
    FROM public.rymon_sessions s
    JOIN public.rymon_accounts a ON a.id = s.account_id
    WHERE s.token_is_hashed = true
      AND s.session_token = v_token_hash
      AND s.expires_at > now()
      AND a.status = 'ACTIVE'
      AND (a.role = 'owner' OR a.expires_at IS NULL OR a.expires_at > now())
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    RETURN v_acc;
END;
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_resolve_session(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rymon_resolve_session(TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. HWID Normalization Helper & CSPRNG App Secret Generator
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_rymon_normalize_hwid(p_hwid TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $function$
    SELECT REGEXP_REPLACE(
        LOWER(TRIM(COALESCE(p_hwid, ''))),
        '^(android_id:|install_id:|boot_fallback:|hwid:|device:)',
        ''
    );
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_normalize_hwid(TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_rymon_generate_app_secret()
RETURNS TEXT
LANGUAGE sql
VOLATILE
SET search_path = public, extensions
AS $function$
    SELECT encode(extensions.gen_random_bytes(24), 'hex');
$function$;
REVOKE ALL ON FUNCTION public.fn_rymon_generate_app_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rymon_generate_app_secret() TO service_role;

DO $$
BEGIN
    IF to_regprocedure('public.fn_rymon_compute_app_secret(text)') IS NOT NULL THEN
        EXECUTE 'ALTER FUNCTION public.fn_rymon_compute_app_secret(TEXT) SET search_path = public';
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 3. Auth RPCs: rpc_rymon_login, rpc_rymon_logout, rpc_rymon_get_account
-- ------------------------------------------------------------------------------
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
        -- Legacy unsalted SHA-256 hashes are rejected; owner must reset password.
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

    IF v_acc.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Account suspended / banned by Administrator.');
    END IF;

    IF v_acc.role != 'owner' AND v_acc.expires_at IS NOT NULL AND v_acc.expires_at < now() THEN
        RETURN jsonb_build_object('success', false, 'error', 'Account expired on ' || to_char(v_acc.expires_at, 'DD/MM/YYYY'));
    END IF;

    -- Upgrade bcrypt cost factor transparently if below 10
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

CREATE OR REPLACE FUNCTION public.rpc_rymon_logout(p_session_token TEXT DEFAULT '')
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_clean_tok  TEXT := TRIM(COALESCE(p_session_token, ''));
    v_token_hash TEXT;
BEGIN
    IF v_clean_tok != '' THEN
        v_token_hash := public.fn_rymon_hash_session_token(v_clean_tok);
        DELETE FROM public.rymon_sessions
        WHERE session_token = v_token_hash
           OR (token_is_hashed = false AND session_token = v_clean_tok);
    END IF;
    RETURN jsonb_build_object('success', true);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_logout(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_logout(TEXT) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rpc_rymon_get_account(
    p_username      TEXT,
    p_session_token TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor        public.rymon_accounts%ROWTYPE;
    v_acc          public.rymon_accounts%ROWTYPE;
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
        'is_root_owner', (LOWER(v_acc.username) = 'debajoyti'),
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

-- ------------------------------------------------------------------------------
-- 4. [CRITICAL] Lock down rpc_rymon_set_system_config strictly to Root Owner
-- ------------------------------------------------------------------------------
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

    IF v_clean_key NOT IN (
        'global_key_prices',
        'app_key_prices',
        'sovereign_security_policy',
        'registered_apps',
        'site_branding',
        'user_custom_prices',
        'paused_key_timestamps',
        'referral_subscription_days',
        'hwid_reset_daily_log'
    ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden configuration key: ' || v_clean_key);
    END IF;

    IF auth.role() IS DISTINCT FROM 'service_role' AND LOWER(v_actor.username) != 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Root Owner access required for ' || v_clean_key);
    END IF;

    IF p_value IS NULL OR pg_column_size(p_value) > 262144 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid or oversized configuration payload.');
    END IF;

    INSERT INTO public.rymon_system_config (key, value, updated_at)
    VALUES (v_clean_key, p_value, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

    RETURN jsonb_build_object('success', true);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_set_system_config(TEXT, JSONB, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_set_system_config(TEXT, JSONB, TEXT) TO anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 5. Dedicated Indexed HWID Reset Log Table + Hardened rpc_rymon_self_reset_hwid
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rymon_hwid_reset_logs (
    id          BIGSERIAL PRIMARY KEY,
    license_key TEXT NOT NULL,
    reset_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rymon_hwid_reset_logs_key_time
    ON public.rymon_hwid_reset_logs (license_key, reset_at DESC);

ALTER TABLE public.rymon_hwid_reset_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rymon_hwid_reset_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.rymon_hwid_reset_logs TO service_role;

-- Replace 2-arg signature safely with optional 3rd parameter p_admin_override
DROP FUNCTION IF EXISTS public.rpc_rymon_self_reset_hwid(TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.rpc_rymon_self_reset_hwid(
    p_license_key    TEXT,
    p_session_token  TEXT    DEFAULT '',
    p_admin_override BOOLEAN DEFAULT false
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
    v_allow_client BOOLEAN := true;
    v_daily_limit  INT := 1;
    v_now          TIMESTAMPTZ;
    v_used_before  INT := 0;
    v_used         INT := 0;
    v_remaining    INT := 0;
    v_next_status  TEXT;
    v_block_reason TEXT := NULL;
BEGIN
    IF v_clean_key = '' OR LENGTH(v_clean_key) > 128 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Please enter a valid license key.');
    END IF;

    SELECT value INTO v_policy FROM public.rymon_system_config WHERE key = 'sovereign_security_policy';
    v_policy := COALESCE(v_policy, '{}'::jsonb);
    v_allow_client := COALESCE((v_policy->>'allow_client_self_reset')::BOOLEAN, true);
    v_daily_limit := GREATEST(1, COALESCE((v_policy->>'client_hwid_limit_per_day')::INT, 1));

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE UPPER(license_key) = v_clean_key FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', 'Unable to reset this license key. Please verify the key or contact your seller.');
    END IF;

    -- Explicit override only (never implicit merely because auth.role() = 'service_role')
    IF auth.role() = 'service_role' AND COALESCE(p_admin_override, false) THEN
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

    IF v_lic.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', 'Unable to reset this license key. Please contact your seller.');
    END IF;

    IF NOT v_is_override THEN
        v_block_reason := public.fn_rymon_creator_block_reason(v_lic.creator_username, v_policy);
        IF v_block_reason IS NOT NULL THEN
            RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', 'Unable to reset this license key. Please contact your seller.');
        END IF;
    END IF;

    IF public.fn_rymon_is_expired(v_lic.status, v_lic.is_paused, v_lic.paused_at, v_lic.expires_at, v_now) THEN
        RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', 0, 'dailyLimit', v_daily_limit, 'message', 'Unable to reset this license key. Please contact your seller.');
    END IF;

    -- Per-key log pruning & counting (no global single-row FOR UPDATE contention)
    DELETE FROM public.rymon_hwid_reset_logs
    WHERE license_key = v_lic.license_key
      AND reset_at < v_now - INTERVAL '24 hours';

    IF NOT v_is_override THEN
        SELECT COUNT(*)::INT INTO v_used_before
        FROM public.rymon_hwid_reset_logs
        WHERE license_key = v_lic.license_key
          AND reset_at >= v_now - INTERVAL '24 hours';

        IF v_used_before >= v_daily_limit THEN
            RETURN jsonb_build_object('success', false, 'remainingResets', 0, 'usedToday', v_daily_limit, 'dailyLimit', v_daily_limit, 'message', 'Daily limit reached (' || v_daily_limit || '/' || v_daily_limit || ' resets used today for ' || v_lic.license_key || ').');
        END IF;

        INSERT INTO public.rymon_hwid_reset_logs (license_key, reset_at)
        VALUES (v_lic.license_key, v_now);

        v_used := v_used_before + 1;
        v_remaining := GREATEST(0, v_daily_limit - v_used);
    ELSE
        DELETE FROM public.rymon_hwid_reset_logs WHERE license_key = v_lic.license_key;
        v_used := 0;
        v_remaining := v_daily_limit;
    END IF;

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
REVOKE ALL ON FUNCTION public.rpc_rymon_self_reset_hwid(TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_self_reset_hwid(TEXT, TEXT, BOOLEAN) TO anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 6. Hardened rpc_rymon_verify_license & rpc_rymon_check_status
--    (Blocks '|', control chars, >128-char & empty-normalized HWID collisions)
-- ------------------------------------------------------------------------------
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

    IF v_clean_key = '' OR LENGTH(v_clean_key) > 128 THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key.');
    END IF;

    IF v_clean_key = 'RYMON-MASTER-KEY' OR v_clean_key LIKE '%MASTER%' OR v_clean_key LIKE '%OWNER%' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key. Master key bypass has been permanently revoked.');
    END IF;

    IF v_clean_hwid = ''
       OR LENGTH(v_clean_hwid) > 128
       OR v_clean_hwid LIKE '%|%'
       OR v_clean_hwid ~ '[\x00-\x1F\x7F]'
       OR LENGTH(v_norm_hwid) < 3 THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Valid device HWID is required for license verification.');
    END IF;

    IF v_req_game LIKE '%|%' OR v_req_game ~ '[\x00-\x1F\x7F]' OR LENGTH(v_req_game) > 80 THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
    END IF;

    IF NOT v_edge_secret_ok THEN
        IF v_req_game = '' OR v_clean_secret = '' THEN
            RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
        END IF;
        v_expected_secret := public.fn_rymon_expected_app_secret(v_req_game);
        IF COALESCE(v_expected_secret, '') = '' OR v_clean_secret IS DISTINCT FROM v_expected_secret THEN
            RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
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
            RETURN jsonb_build_object('valid', false, 'error', 'Application registry unavailable. Contact administrator.');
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
                        'error', COALESCE(NULLIF(v_app_elem->>'name', ''), v_effective_app) || ' is currently under maintenance. Please try again later.'
                    );
                END IF;
                EXIT;
            END IF;
        END LOOP;

        IF NOT v_app_found THEN
            RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
        END IF;

        v_ver_policy := public.fn_rymon_resolve_app_version_policy(v_effective_app, v_apps, v_policy);
        IF COALESCE((v_ver_policy->>'force_update')::BOOLEAN, false) THEN
            v_enforced_ver := COALESCE(v_ver_policy->>'enforced_version', '');
            v_cur_ver := COALESCE(v_ver_policy->>'current_version', '1.0.0');
            IF NOT public.fn_rymon_is_comparable_semver(v_enforced_ver) THEN
                RETURN jsonb_build_object('valid', false, 'error', 'Version enforcement configuration is invalid. Contact administrator.');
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
        RETURN jsonb_build_object('valid', false, 'is_paused', true, 'error', v_block_reason);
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
                IF public.fn_rymon_normalize_hwid(v_part) = v_norm_hwid AND v_norm_hwid != '' THEN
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
    IF v_clean_key = '' OR LENGTH(v_clean_key) > 128 THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key.');
    END IF;

    IF v_clean_key = 'RYMON-MASTER-KEY' OR v_clean_key LIKE '%MASTER%' OR v_clean_key LIKE '%OWNER%' THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid license key. Master key bypass has been permanently revoked.');
    END IF;

    IF v_clean_hwid = ''
       OR LENGTH(v_clean_hwid) > 128
       OR v_clean_hwid LIKE '%|%'
       OR v_clean_hwid ~ '[\x00-\x1F\x7F]'
       OR LENGTH(v_norm_hwid) < 3 THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Valid device HWID is required.');
    END IF;

    IF v_req_game LIKE '%|%' OR v_req_game ~ '[\x00-\x1F\x7F]' OR LENGTH(v_req_game) > 80 THEN
        RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
    END IF;

    IF NOT v_edge_secret_ok THEN
        IF v_req_game = '' OR v_clean_secret = '' THEN
            RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
        END IF;
        v_expected_secret := public.fn_rymon_expected_app_secret(v_req_game);
        IF COALESCE(v_expected_secret, '') = '' OR v_clean_secret IS DISTINCT FROM v_expected_secret THEN
            RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
        END IF;
    END IF;

    SELECT * INTO v_lic FROM public.rymon_licenses WHERE license_key = v_clean_key LIMIT 1;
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
            RETURN jsonb_build_object('valid', false, 'error', 'Application registry unavailable. Contact administrator.');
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
                        'error', COALESCE(NULLIF(v_app_elem->>'name', ''), v_effective_app) || ' is currently under maintenance. Please try again later.'
                    );
                END IF;
                EXIT;
            END IF;
        END LOOP;

        IF NOT v_app_found THEN
            RETURN jsonb_build_object('valid', false, 'error', 'Invalid application credentials.');
        END IF;

        v_ver_policy := public.fn_rymon_resolve_app_version_policy(v_effective_app, v_apps, v_policy);
        IF COALESCE((v_ver_policy->>'force_update')::BOOLEAN, false) THEN
            v_enforced_ver := COALESCE(v_ver_policy->>'enforced_version', '');
            v_cur_ver := COALESCE(v_ver_policy->>'current_version', '1.0.0');
            IF NOT public.fn_rymon_is_comparable_semver(v_enforced_ver) THEN
                RETURN jsonb_build_object('valid', false, 'error', 'Version enforcement configuration is invalid. Contact administrator.');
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
        RETURN jsonb_build_object('valid', false, 'is_paused', true, 'error', v_block_reason);
    END IF;

    IF COALESCE(v_lic.is_paused, false) OR v_lic.status = 'PAUSED' THEN
        RETURN jsonb_build_object('valid', false, 'is_paused', true, 'error', 'License key is paused by administrator.');
    END IF;

    IF v_req_game != ''
       AND UPPER(v_lic_game) NOT IN ('UNIVERSAL', 'ALL', 'ANY', 'GLOBAL')
       AND LOWER(v_lic_game) != LOWER(v_req_game) THEN
        RETURN jsonb_build_object('valid', false, 'error', 'App Mismatch! This key is only valid for "' || v_lic_game || '", not "' || v_req_game || '".');
    END IF;

    IF v_lic.status = 'EXPIRED' THEN
        RETURN jsonb_build_object('valid', false, 'is_expired', true, 'error', 'License key expired on ' || COALESCE(to_char(v_lic.expires_at, 'DD/MM/YYYY HH24:MI'), 'N/A'));
    END IF;

    IF v_lic.status = 'WAITING' OR v_lic.expires_at IS NULL THEN
        RETURN jsonb_build_object('valid', false, 'status', 'WAITING', 'is_waiting', true, 'error', 'License key has not been activated yet.');
    END IF;

    IF v_lic.expires_at <= v_now THEN
        RETURN jsonb_build_object('valid', false, 'is_expired', true, 'error', 'License key expired on ' || to_char(v_lic.expires_at, 'DD/MM/YYYY HH24:MI'));
    END IF;

    IF COALESCE(v_lic.device_hwid, '') != '' THEN
        v_hwid_parts := ARRAY(
            SELECT TRIM(x) FROM UNNEST(STRING_TO_ARRAY(v_lic.device_hwid, '|')) AS x
            WHERE TRIM(x) != ''
        );
        FOREACH v_part IN ARRAY v_hwid_parts LOOP
            IF public.fn_rymon_normalize_hwid(v_part) = v_norm_hwid AND v_norm_hwid != '' THEN
                v_hwid_matched := true;
                EXIT;
            END IF;
        END LOOP;

        IF NOT v_hwid_matched THEN
            RETURN jsonb_build_object('valid', false, 'error', 'HWID mismatch! Key is locked to another device.');
        END IF;
    ELSE
        RETURN jsonb_build_object('valid', false, 'error', 'License key is not bound to this device yet.');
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
REVOKE ALL ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_check_status(TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 7. Balance Transfer, Referral Creation, Password Reset & Delete Locking
--    (Removes hardcoded 'ryzen' bypass, adds FOR UPDATE & numeric/string caps)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_rymon_transfer_balance(
    p_sender_username TEXT,
    p_target_username TEXT,
    p_amount          NUMERIC,
    p_mode            TEXT DEFAULT 'add',
    p_session_token   TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_sender             public.rymon_accounts%ROWTYPE;
    v_target             public.rymon_accounts%ROWTYPE;
    v_target_id          UUID;
    v_amount             NUMERIC := COALESCE(p_amount, 0);
    v_is_root            BOOLEAN := FALSE;
    v_is_owner           BOOLEAN := FALSE;
    v_new_sender_balance NUMERIC;
    v_new_target_balance NUMERIC;
    v_first_id           UUID;
    v_second_id          UUID;
BEGIN
    v_sender := public.fn_rymon_resolve_session(p_session_token, p_sender_username);
    IF v_sender.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Valid session required.');
    END IF;
    IF v_sender.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Only Owner or Admin can transfer or credit funds.');
    END IF;
    IF v_amount > 10000000 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Transfer amount exceeds safety limit.');
    END IF;

    SELECT id INTO v_target_id
    FROM public.rymon_accounts
    WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_target_username, '')))
    LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Target account not found.');
    END IF;

    -- Lock both rows in deterministic UUID order to prevent deadlocks & races
    v_first_id := LEAST(v_sender.id, v_target_id);
    v_second_id := GREATEST(v_sender.id, v_target_id);
    PERFORM 1 FROM public.rymon_accounts WHERE id = v_first_id FOR UPDATE;
    IF v_second_id != v_first_id THEN
        PERFORM 1 FROM public.rymon_accounts WHERE id = v_second_id FOR UPDATE;
    END IF;

    SELECT * INTO v_sender FROM public.rymon_accounts WHERE id = v_sender.id;
    SELECT * INTO v_target FROM public.rymon_accounts WHERE id = v_target_id;
    IF v_sender.status = 'BANNED' THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'error', 'Unauthorized: Account suspended.');
    END IF;

    v_is_root := (LOWER(v_sender.username) = 'debajoyti');
    v_is_owner := (v_sender.role = 'owner' OR v_is_root);

    IF LOWER(v_target.username) = 'debajoyti' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Root Owner balance cannot be altered.');
    END IF;

    IF NOT v_is_root AND NOT public.fn_rymon_is_in_downline(v_sender.username, v_target.username, false) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Power restriction: @' || v_target.username || ' is outside your downline.');
    END IF;

    IF v_is_owner AND LOWER(COALESCE(p_mode, 'add')) = 'set' THEN
        IF NOT v_is_root AND LOWER(v_target.role) = 'owner' THEN
            RETURN jsonb_build_object('success', false, 'error', 'Permission Denied.');
        END IF;
        IF v_amount < 0 THEN
            RETURN jsonb_build_object('success', false, 'error', 'Target balance cannot be negative.');
        END IF;
        UPDATE public.rymon_accounts
        SET balance = v_amount, updated_at = now()
        WHERE id = v_target.id
        RETURNING balance INTO v_new_target_balance;

        INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
        VALUES ('Owner Balance Adjustment', 'BALANCE_CREDIT', '@' || v_sender.username || ' set exact balance for @' || v_target.username || ' to ₹' || v_new_target_balance, v_sender.username, 'SUCCESS');

        RETURN jsonb_build_object('success', true, 'sender_balance', v_sender.balance, 'target_balance', v_new_target_balance, 'amount', v_amount, 'mode', 'set');
    END IF;

    IF v_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Transfer amount must be greater than 0.');
    END IF;

    IF NOT v_is_owner THEN
        UPDATE public.rymon_accounts
        SET balance = balance - v_amount, updated_at = now()
        WHERE id = v_sender.id AND balance >= v_amount
        RETURNING balance INTO v_new_sender_balance;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('success', false, 'error', 'Insufficient wallet balance! You have ₹' || v_sender.balance || ' but tried to send ₹' || v_amount);
        END IF;
        v_sender.balance := v_new_sender_balance;
    END IF;

    UPDATE public.rymon_accounts
    SET balance = balance + v_amount, updated_at = now()
    WHERE id = v_target.id
    RETURNING balance INTO v_new_target_balance;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Balance Transfer', 'BALANCE_CREDIT', '@' || v_sender.username || ' credited ₹' || v_amount || ' to @' || v_target.username || ' (New Target Bal: ₹' || v_new_target_balance || ')', v_sender.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'sender_balance', v_sender.balance, 'target_balance', v_new_target_balance, 'amount', v_amount, 'mode', 'add');
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_transfer_balance(TEXT, TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_transfer_balance(TEXT, TEXT, NUMERIC, TEXT, TEXT) TO anon, authenticated, service_role;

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
    v_init_bal       NUMERIC := GREATEST(0, LEAST(1000000, COALESCE(p_initial_balance, 0)));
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
    IF v_clean_code = '' OR LENGTH(v_clean_code) > 64 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Referral code must be 1–64 characters.');
    END IF;
    IF v_clean_role NOT IN ('admin', 'reseller') THEN
        v_clean_role := 'reseller';
    END IF;

    v_is_root := (LOWER(v_actor.username) = 'debajoyti');
    v_is_owner := (v_actor.role = 'owner' OR v_is_root);
    IF NOT v_is_owner AND v_clean_role = 'admin' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Only Owners can create Admin invite codes');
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
        v_actor_can_gen := COALESCE((v_actor.permissions->>'generate_key')::BOOLEAN, true);
        v_eff_perms := jsonb_build_object(
            'dashboard', true,
            'generate_key', v_actor_can_gen,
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
    v_actor        public.rymon_accounts%ROWTYPE;
    v_target       public.rymon_accounts%ROWTYPE;
    v_clean_pass   TEXT := COALESCE(p_new_password, '');
    v_current_hash TEXT;
    v_hash         TEXT;
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_actor_username);
    IF v_actor.id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'auth_error', true, 'message', 'Unauthorized: Valid session required.');
    END IF;

    IF LENGTH(TRIM(v_clean_pass)) < 8 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Password must be at least 8 characters long.');
    END IF;

    SELECT * INTO v_target
    FROM public.rymon_accounts
    WHERE LOWER(username) = LOWER(TRIM(COALESCE(p_target_username, '')))
    FOR UPDATE;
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

    v_hash := extensions.crypt(v_clean_pass, extensions.gen_salt('bf', 10));
    UPDATE public.rymon_accounts
    SET password_hash = v_hash,
        failed_attempts = 0,
        locked_until = NULL,
        updated_at = now()
    WHERE id = v_target.id;

    v_current_hash := public.fn_rymon_hash_session_token(p_session_token);
    DELETE FROM public.rymon_sessions
    WHERE account_id = v_target.id
      AND (token_is_hashed = false OR session_token != v_current_hash);

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('User Password Reset', 'PASSWORD_RESET', 'Password reset for @' || v_target.username || ' by @' || v_actor.username, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'message', 'Password updated.');
END;
$function$;

DROP FUNCTION IF EXISTS public.rpc_rymon_delete_referral(UUID, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.rpc_rymon_delete_referral(
    p_id             BIGINT DEFAULT NULL,
    p_code           TEXT   DEFAULT NULL,
    p_actor_username TEXT   DEFAULT 'debajoyti',
    p_session_token  TEXT   DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor public.rymon_accounts%ROWTYPE;
    v_ref   public.rymon_referrals%ROWTYPE;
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
    LIMIT 1
    FOR UPDATE;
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
REVOKE ALL ON FUNCTION public.rpc_rymon_delete_referral(BIGINT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_delete_referral(BIGINT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 8. Registration Validation, Broadcast Caps & Download Counter Lockdown
-- ------------------------------------------------------------------------------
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
    v_token_hash    TEXT;
    v_user_obj      JSONB;
    v_perms         JSONB;
BEGIN
    IF v_clean_user !~ '^[a-z0-9_.-]{3,32}$' THEN
        RETURN jsonb_build_object('success', false, 'message', 'Username must be 3–32 characters (letters, numbers, _, ., -).');
    END IF;
    IF p_password IS NULL OR LENGTH(TRIM(p_password)) < 8 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Password must be at least 8 characters.');
    END IF;
    IF LENGTH(TRIM(COALESCE(p_email, ''))) > 120 THEN
        RETURN jsonb_build_object('success', false, 'message', 'Email address is too long.');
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

    v_clean_email := COALESCE(NULLIF(TRIM(COALESCE(p_email, '')), ''), v_clean_user || '@greenvest.shop');
    v_exp := now() + (COALESCE(v_ref.subscription_days, 30) || ' days')::INTERVAL;
    v_perms := COALESCE(
        CASE WHEN jsonb_typeof(v_ref.default_permissions) = 'object' THEN v_ref.default_permissions - 'allow_web_remote' ELSE NULL END,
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
        v_new_id, v_clean_user, extensions.crypt(p_password, extensions.gen_salt('bf', 10)),
        v_clean_email, v_ref.target_role, v_ref.initial_balance, v_ref.created_by, v_clean_code, 'ACTIVE', v_exp, v_perms
    );

    v_session_token := encode(extensions.gen_random_bytes(32), 'hex');
    v_token_hash := public.fn_rymon_hash_session_token(v_session_token);
    INSERT INTO public.rymon_sessions (account_id, session_token, token_is_hashed, expires_at)
    VALUES (v_new_id, v_token_hash, true, now() + INTERVAL '7 days');

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('New ' || UPPER(v_ref.target_role) || ' Registered', 'REFERRAL_REGISTER', '@' || v_clean_user || ' joined via ' || v_clean_code || ' (Uplink: @' || v_ref.created_by || ')', v_clean_user, 'SUCCESS');

    SELECT jsonb_build_object(
        'id', id, 'username', username, 'email', email, 'role', role,
        'is_root_owner', false,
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
REVOKE ALL ON FUNCTION public.rpc_rymon_register_with_referral(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_register_with_referral(TEXT, TEXT, TEXT, TEXT) TO anon, authenticated, service_role;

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
    v_clean_pass  TEXT := COALESCE(p_password, '');
    v_clean_role  TEXT := CASE WHEN LOWER(TRIM(COALESCE(p_role, 'reseller'))) = 'admin' THEN 'admin' ELSE 'reseller' END;
    v_clean_email TEXT;
    v_sub_days    INT := CASE WHEN p_subscription_days = 60 THEN 60 ELSE 30 END;
    v_init_bal    NUMERIC := GREATEST(0, LEAST(1000000, COALESCE(p_initial_balance, 0)));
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
    IF v_clean_user !~ '^[a-z0-9_.-]{3,32}$' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Username must be 3–32 characters (letters, numbers, _, ., -).');
    END IF;
    IF LENGTH(TRIM(v_clean_pass)) < 8 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Password must be at least 8 characters.');
    END IF;
    IF LENGTH(TRIM(COALESCE(p_email, ''))) > 120 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Email address is too long.');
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
        v_new_id, v_clean_user, extensions.crypt(v_clean_pass, extensions.gen_salt('bf', 10)),
        v_clean_email, v_clean_role, v_init_bal, v_uplink, COALESCE(p_referral_code, ''), 'ACTIVE', v_exp, v_perms
    );

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Reseller Provisioned', 'MODERATION', 'Provisioned @' || v_clean_user || ' (' || UPPER(v_clean_role) || ', ' || v_sub_days || 'D)', v_uplink, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'id', v_new_id, 'username', v_clean_user, 'expires_at', v_exp);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_register_account(TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_register_account(TEXT, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, INT) TO service_role;

CREATE OR REPLACE FUNCTION public.rpc_rymon_send_broadcast(
    p_sender        TEXT,
    p_recipient     TEXT,
    p_title         TEXT,
    p_message       TEXT,
    p_type          TEXT    DEFAULT 'INFO',
    p_is_pinned     BOOLEAN DEFAULT false,
    p_session_token TEXT    DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
    v_actor     public.rymon_accounts%ROWTYPE;
    v_new_id    BIGINT;
    v_title     TEXT := TRIM(COALESCE(p_title, ''));
    v_message   TEXT := TRIM(COALESCE(p_message, ''));
    v_recipient TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_recipient, '')), ''), 'ALL');
BEGIN
    v_actor := public.fn_rymon_resolve_session(p_session_token, p_sender);
    IF v_actor.id IS NULL OR v_actor.role NOT IN ('owner', 'admin') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Unauthorized');
    END IF;
    IF v_title = '' OR LENGTH(v_title) > 160 OR v_message = '' OR LENGTH(v_message) > 2000 OR LENGTH(v_recipient) > 64 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Broadcast title, message, or recipient length out of bounds.');
    END IF;

    INSERT INTO public.rymon_notifications (sender, recipient, title, message, type, is_pinned, created_at)
    VALUES (v_actor.username, v_recipient, v_title, v_message, COALESCE(NULLIF(TRIM(p_type), ''), 'INFO'), COALESCE(p_is_pinned, false), now())
    RETURNING id INTO v_new_id;

    INSERT INTO public.rymon_activities (title, event_type, details, actor_username, status)
    VALUES ('Broadcast Message Sent: ' || v_title, 'COMMUNICATION_BROADCAST', 'Target: ' || v_recipient, v_actor.username, 'SUCCESS');

    RETURN jsonb_build_object('success', true, 'notification_id', v_new_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.rpc_rymon_send_broadcast(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_rymon_send_broadcast(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT) TO anon, authenticated, service_role;

DO $$
BEGIN
    IF to_regprocedure('public.rpc_rymon_increment_apk_downloads(text)') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.rpc_rymon_increment_apk_downloads(TEXT) FROM PUBLIC, anon, authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.rpc_rymon_increment_apk_downloads(TEXT) TO service_role';
    END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
