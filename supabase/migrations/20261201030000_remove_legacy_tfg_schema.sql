-- ==============================================================================
-- REMOVE LEGACY TFG (THE FOOD GARDEN) OBJECTS FROM RYMON SUPABASE (zvjqpigduyvczidzafus)
-- Purpose:
--   Now that TFG operates exclusively on its dedicated Supabase project, remove the
--   12 obsolete store/TFG tables, 86 TFG/debug functions, and 6 legacy
--   product-images storage policies from zvjqpigduyvczidzafus.
-- Preserved intact:
--   - All rymon_* tables, cron jobs, Realtime publication (rymon_streamer_controls),
--     and Rymon RPCs
--   - apk-releases storage bucket & policy
--   - public.rls_auto_enable() (used by Supabase ensure_rls event trigger)
--   - public.keepalive_ping() (converted to SECURITY INVOKER, zero advisor warning)
-- ==============================================================================

BEGIN;

-- 1. Drop legacy 'product-images' storage policies (keep 'Public Access for APK Releases' intact)
DROP POLICY IF EXISTS "Public Access" ON storage.objects;
DROP POLICY IF EXISTS "Public Upload" ON storage.objects;
DROP POLICY IF EXISTS "product_images_public_read" ON storage.objects;
DROP POLICY IF EXISTS "product_images_staff_delete" ON storage.objects;
DROP POLICY IF EXISTS "product_images_staff_insert" ON storage.objects;
DROP POLICY IF EXISTS "product_images_staff_update" ON storage.objects;

-- 2. Drop non-trigger legacy TFG & debug functions (some return SETOF table rowtypes)
DROP FUNCTION IF EXISTS public.profile_pin_matches(v_profile public.profiles, p_pin text);
DROP FUNCTION IF EXISTS public.add_tfg_promo_coupons();
DROP FUNCTION IF EXISTS public.admin_block_user_secure(p_admin_id text, p_target_id text, p_blocked boolean);
DROP FUNCTION IF EXISTS public.admin_cleanup_non_owner_profiles();
DROP FUNCTION IF EXISTS public.admin_create_coupon_secure(p_admin_id text, p_code text, p_discount_type text, p_discount_value numeric, p_min_order numeric, p_valid boolean);
DROP FUNCTION IF EXISTS public.admin_create_coupon_secure(p_admin_id text, p_code text, p_discount_type text, p_discount_value numeric, p_min_order numeric, p_valid boolean, p_target_phone text, p_expires_at timestamp with time zone, p_show_popup boolean, p_popup_title text);
DROP FUNCTION IF EXISTS public.admin_create_staff_secure(p_admin_id text, p_name text, p_phone text, p_pin text, p_role text);
DROP FUNCTION IF EXISTS public.admin_delete_coupon_secure(p_admin_id text, p_code text);
DROP FUNCTION IF EXISTS public.admin_delete_user_secure(p_admin_id text, p_target_id text);
DROP FUNCTION IF EXISTS public.admin_reset_user_pin_secure(p_admin_id text, p_target_id text, p_new_pin text);
DROP FUNCTION IF EXISTS public.admin_set_user_role_secure(p_admin_id text, p_target_id text, p_new_role text);
DROP FUNCTION IF EXISTS public.admin_toggle_coupon_secure(p_admin_id text, p_code text, p_valid boolean);
DROP FUNCTION IF EXISTS public.auth_is_locked(p_identifier text);
DROP FUNCTION IF EXISTS public.cancel_own_order(p_caller_id text, p_caller_pin text, p_order_id text);
DROP FUNCTION IF EXISTS public.check_account_exists(p_identifier text);
DROP FUNCTION IF EXISTS public.create_order_atomic(p_id text, p_user_id text, p_user_name text, p_user_email text, p_address text, p_phone text, p_pin text, p_delivery_slot text, p_utr text, p_delivery_fee numeric, p_discount numeric, p_payment_type text, p_items jsonb, p_delivery_date text, p_geo_lat double precision, p_geo_lng double precision, p_payer_upi_name text, p_delivery_notes text);
DROP FUNCTION IF EXISTS public."current_role"();
DROP FUNCTION IF EXISTS public.customer_reset_pin_secure(p_phone text, p_new_pin text);
DROP FUNCTION IF EXISTS public.delete_customer_address(p_user_id text, p_address_id bigint);
DROP FUNCTION IF EXISTS public.delete_order_admin(p_caller_id text, p_caller_pin text, p_order_id text);
DROP FUNCTION IF EXISTS public.delete_orders_secure(p_order_ids text[]);
DROP FUNCTION IF EXISTS public.delete_product_admin(p_caller_id text, p_caller_pin text, p_product_id text);
DROP FUNCTION IF EXISTS public.delete_user_admin(p_caller_id text, p_caller_pin text, p_user_id text);
DROP FUNCTION IF EXISTS public.get_active_coupons_for_user(p_phone text);
DROP FUNCTION IF EXISTS public.get_all_orders_staff(p_limit integer);
DROP FUNCTION IF EXISTS public.get_all_users_staff();
DROP FUNCTION IF EXISTS public.get_customer_addresses(p_user_id text);
DROP FUNCTION IF EXISTS public.get_customer_orders(p_caller_id text, p_caller_pin text, p_limit integer);
DROP FUNCTION IF EXISTS public.get_orders_by_phone_or_user(p_phone text, p_user_id text, p_limit integer);
DROP FUNCTION IF EXISTS public.get_staff_customers(p_caller_id text, p_caller_pin text);
DROP FUNCTION IF EXISTS public.get_staff_orders(p_caller_id text, p_caller_pin text);
DROP FUNCTION IF EXISTS public.login_with_pin(p_identifier text, p_pin text);
DROP FUNCTION IF EXISTS public.purge_stale_ephemeral_data(p_days_retention integer);
DROP FUNCTION IF EXISTS public.rate_order_secure(p_order_id text, p_rating integer, p_review text, p_tags text[]);
DROP FUNCTION IF EXISTS public.record_auth_attempt(p_identifier text, p_success boolean);
DROP FUNCTION IF EXISTS public.refresh_active_coupons();
DROP FUNCTION IF EXISTS public.register_customer_atomic(p_name text, p_email text, p_phone text, p_pin text);
DROP FUNCTION IF EXISTS public.register_or_upgrade_customer_secure(p_name text, p_phone text, p_pin text);
DROP FUNCTION IF EXISTS public.reset_all_products_stock_secure(p_staff_id text);
DROP FUNCTION IF EXISTS public.reset_pin_with_verification(p_identifier text, p_name text, p_new_pin text);
DROP FUNCTION IF EXISTS public.save_coupon_admin(p_caller_id text, p_caller_pin text, p_code text, p_discount_type text, p_discount_value numeric, p_min_order numeric, p_valid boolean, p_expires_at timestamp with time zone);
DROP FUNCTION IF EXISTS public.save_customer_address(p_user_id text, p_address text, p_phone text, p_label text, p_pin text, p_is_default boolean, p_geo_lat double precision, p_geo_lng double precision, p_landmark text, p_id bigint);
DROP FUNCTION IF EXISTS public.save_product_admin(p_caller_id text, p_caller_pin text, p_id text, p_name text, p_bn_name text, p_p_a numeric, p_p_b numeric, p_p_c numeric, p_in_stock boolean, p_category text, p_unit text, p_image_url text, p_emoji text, p_archived boolean, p_mrp numeric, p_available_grades text[], p_sold_as text, p_gram_options integer[], p_stock_qty numeric);
DROP FUNCTION IF EXISTS public.set_all_products_in_stock_admin(p_caller_id text, p_caller_pin text);
DROP FUNCTION IF EXISTS public.set_profile_pin_hash(p_profile_id text, p_pin text);
DROP FUNCTION IF EXISTS public.submit_order_secure(p_order jsonb, p_items jsonb);
DROP FUNCTION IF EXISTS public.submit_order_secure(p_payload jsonb);
DROP FUNCTION IF EXISTS public.test_rpc_json(p_val jsonb);
DROP FUNCTION IF EXISTS public.test_rpc_text(p_val text);
DROP FUNCTION IF EXISTS public.track_order_public(p_order_id text, p_phone text);
DROP FUNCTION IF EXISTS public.track_order_public(p_query text);
DROP FUNCTION IF EXISTS public.update_order_delivery_admin(p_caller_id text, p_caller_pin text, p_order_id text, p_delivery_date text);
DROP FUNCTION IF EXISTS public.update_order_status_admin(p_caller_id text, p_caller_pin text, p_order_id text, p_status text, p_reason text);
DROP FUNCTION IF EXISTS public.update_order_status_secure(p_order_id text, p_status text);
DROP FUNCTION IF EXISTS public.update_own_pin(p_caller_id text, p_old_pin text, p_new_pin text);
DROP FUNCTION IF EXISTS public.update_own_pin_secure(p_profile_id text, p_new_pin text);
DROP FUNCTION IF EXISTS public.update_own_profile(p_caller_id text, p_caller_pin text, p_name text, p_phone text);
DROP FUNCTION IF EXISTS public.update_own_profile_secure(p_profile_id text, p_name text, p_last_active timestamp with time zone);
DROP FUNCTION IF EXISTS public.update_product_price_and_stock(p_product_id text, p_p_a numeric, p_p_b numeric, p_p_c numeric, p_in_stock boolean, p_archived boolean);
DROP FUNCTION IF EXISTS public.update_user_block_admin(p_caller_id text, p_caller_pin text, p_user_id text, p_is_blocked boolean);
DROP FUNCTION IF EXISTS public.update_user_pin_admin(p_caller_id text, p_caller_pin text, p_user_id text, p_new_pin text);
DROP FUNCTION IF EXISTS public.update_user_role_admin(p_caller_id text, p_caller_pin text, p_user_id text, p_role text);
DROP FUNCTION IF EXISTS public.update_user_tier_admin(p_caller_id text, p_caller_pin text, p_user_id text, p_tier text);
DROP FUNCTION IF EXISTS public.upgrade_staff_password(p_caller_id text, p_old_secret text, p_new_password text);
DROP FUNCTION IF EXISTS public.upsert_daily_report_secure(p_staff_id text, p_report_date text, p_revenue numeric, p_total_revenue numeric, p_mandi_cost numeric, p_profit numeric, p_total_orders integer, p_delivered_orders integer);
DROP FUNCTION IF EXISTS public.validate_coupon(p_code text, p_order_total numeric);
DROP FUNCTION IF EXISTS public.verify_customer_caller(p_caller_id text, p_caller_pin text);
DROP FUNCTION IF EXISTS public.verify_delivery_handover(p_order_id text, p_otp text);
DROP FUNCTION IF EXISTS public.verify_login(p_phone text, p_pin text);
DROP FUNCTION IF EXISTS public.verify_session_profile(p_id text, p_phone text);
DROP FUNCTION IF EXISTS public.verify_staff_caller(p_caller_id text, p_caller_pin text, p_allowed_roles text[]);
DROP FUNCTION IF EXISTS public.verify_utr_secure(p_order_id text, p_verified boolean);
DROP FUNCTION IF EXISTS public.who_am_i();

-- 3. Drop the 12 legacy TFG/store tables cleanly (automatically drops attached triggers)
DROP TABLE IF EXISTS public.order_messages;
DROP TABLE IF EXISTS public.order_items;
DROP TABLE IF EXISTS public.product_reviews;
DROP TABLE IF EXISTS public.orders;
DROP TABLE IF EXISTS public.products;
DROP TABLE IF EXISTS public.coupons;
DROP TABLE IF EXISTS public.notifications;
DROP TABLE IF EXISTS public.daily_reports;
DROP TABLE IF EXISTS public.addresses;
DROP TABLE IF EXISTS public.support_tickets;
DROP TABLE IF EXISTS public.auth_attempts;
DROP TABLE IF EXISTS public.profiles;

-- 4. Drop orphaned legacy trigger functions now that tables are removed
DROP FUNCTION IF EXISTS public.check_order_rate_limit();
DROP FUNCTION IF EXISTS public.enforce_order_security();
DROP FUNCTION IF EXISTS public.enforce_profile_security();
DROP FUNCTION IF EXISTS public.handle_new_user();
DROP FUNCTION IF EXISTS public.prevent_profile_escalation();
DROP FUNCTION IF EXISTS public.prevent_profile_insert_escalation();
DROP FUNCTION IF EXISTS public.protect_master_owner();
DROP FUNCTION IF EXISTS public.protect_order_status();
DROP FUNCTION IF EXISTS public.protect_profile_role();
DROP FUNCTION IF EXISTS public.protect_super_admin_col();
DROP FUNCTION IF EXISTS public.trg_auto_hash_pin();
DROP FUNCTION IF EXISTS public.trg_prevent_role_escalation();
DROP FUNCTION IF EXISTS public.trg_prevent_super_admin_delete();

-- 5. Keep harmless ping helper as SECURITY INVOKER (avoids 0028/0029 lint)
CREATE OR REPLACE FUNCTION public.keepalive_ping()
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT true;
$$;

COMMIT;
