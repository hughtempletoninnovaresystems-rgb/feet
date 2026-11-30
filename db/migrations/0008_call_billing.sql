-- Per-minute billing state for peer-to-peer video calls (see call_heartbeat below).
ALTER TABLE live_calls
  ADD COLUMN IF NOT EXISTS client_heartbeat_at timestamptz,
  ADD COLUMN IF NOT EXISTS model_heartbeat_at timestamptz,
  ADD COLUMN IF NOT EXISTS paid_until timestamptz;

-- Per-minute billing for peer-to-peer video calls. Called by the server on every heartbeat from either
-- person on the call. A minute is charged up front, only while both people have sent a heartbeat in the
-- last 45 seconds, and a paid minute is never charged twice. The charge moves tokens from the client to
-- the creator (entry type call_minute) and to the platform wallet (platform_fee) in one transaction.
-- The call ends when the client cannot pay for the next minute or the call reaches four hours.
CREATE OR REPLACE FUNCTION call_heartbeat(
  p_call_id uuid,
  p_user_id uuid,
  p_commission_percent integer
) RETURNS TABLE (out_status text, out_billed_seconds integer, out_charged_tokens bigint, out_ended_reason text, out_paid_until timestamptz)
LANGUAGE plpgsql AS $$
DECLARE
  c live_calls%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_total bigint;
  v_fee bigint;
  v_model bigint;
  v_minute integer;
  v_client_wallet uuid;
  v_model_wallet uuid;
  v_platform_wallet uuid;
BEGIN
  IF p_commission_percent IS NULL OR p_commission_percent < 0 OR p_commission_percent > 100 THEN
    RAISE EXCEPTION 'Invalid commission percentage';
  END IF;
  SELECT * INTO c FROM live_calls WHERE id = p_call_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Call not found'; END IF;
  IF p_user_id NOT IN (c.client_user_id, c.model_user_id) THEN RAISE EXCEPTION 'Not a participant'; END IF;
  IF c.status <> 'active' THEN
    RETURN QUERY SELECT c.status, c.billed_seconds, c.charged_tokens, NULL::text, c.paid_until;
    RETURN;
  END IF;

  IF p_user_id = c.client_user_id THEN
    UPDATE live_calls SET client_heartbeat_at = v_now WHERE id = c.id;
    c.client_heartbeat_at := v_now;
  ELSE
    UPDATE live_calls SET model_heartbeat_at = v_now WHERE id = c.id;
    c.model_heartbeat_at := v_now;
  END IF;

  -- Not billable until both people are connected, and not while one of them has gone quiet.
  IF c.client_heartbeat_at IS NULL OR c.model_heartbeat_at IS NULL
     OR c.client_heartbeat_at < v_now - interval '45 seconds'
     OR c.model_heartbeat_at < v_now - interval '45 seconds'
     OR (c.paid_until IS NOT NULL AND c.paid_until > v_now) THEN
    RETURN QUERY SELECT c.status, c.billed_seconds, c.charged_tokens, NULL::text, c.paid_until;
    RETURN;
  END IF;

  IF c.billed_seconds >= 4 * 3600 THEN
    UPDATE live_calls SET status = 'ended', ended_at = v_now WHERE id = c.id;
    RETURN QUERY SELECT 'ended'::text, c.billed_seconds, c.charged_tokens, 'max_duration'::text, c.paid_until;
    RETURN;
  END IF;

  SELECT id INTO v_client_wallet FROM wallets WHERE owner_user_id = c.client_user_id AND account_kind = 'user';
  SELECT id INTO v_model_wallet FROM wallets WHERE owner_user_id = c.model_user_id AND account_kind = 'user';
  IF v_client_wallet IS NULL OR v_model_wallet IS NULL THEN RAISE EXCEPTION 'Wallet not found'; END IF;

  v_total := c.call_rate_tokens_per_minute;
  v_fee := (v_total * p_commission_percent + 50) / 100;
  v_model := v_total - v_fee;
  v_minute := c.billed_seconds / 60 + 1;
  IF v_fee > 0 THEN
    SELECT id INTO v_platform_wallet FROM wallets WHERE account_kind = 'platform' ORDER BY created_at LIMIT 1;
    IF v_platform_wallet IS NULL THEN RAISE EXCEPTION 'Platform wallet not found'; END IF;
  END IF;

  BEGIN
    IF v_model > 0 THEN
      PERFORM move_tokens(v_client_wallet, v_model_wallet, v_model, 'call_minute',
        'call:' || c.id || ':minute:' || v_minute || ':creator', c.id::text,
        jsonb_build_object('call_id', c.id, 'minute', v_minute));
    END IF;
    IF v_fee > 0 THEN
      PERFORM move_tokens(v_client_wallet, v_platform_wallet, v_fee, 'platform_fee',
        'call:' || c.id || ':minute:' || v_minute || ':fee', c.id::text,
        jsonb_build_object('call_id', c.id, 'minute', v_minute));
    END IF;
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'Insufficient token balance%' THEN
      UPDATE live_calls SET status = 'ended', ended_at = v_now WHERE id = c.id;
      RETURN QUERY SELECT 'ended'::text, c.billed_seconds, c.charged_tokens, 'insufficient_funds'::text, c.paid_until;
      RETURN;
    END IF;
    RAISE;
  END;

  UPDATE live_calls
  SET billed_seconds = billed_seconds + 60,
      charged_tokens = charged_tokens + v_total,
      started_at = COALESCE(started_at, v_now),
      paid_until = v_now + interval '60 seconds'
  WHERE id = c.id
  RETURNING billed_seconds, charged_tokens, paid_until INTO c.billed_seconds, c.charged_tokens, c.paid_until;
  RETURN QUERY SELECT 'active'::text, c.billed_seconds, c.charged_tokens, NULL::text, c.paid_until;
END;
$$;

REVOKE ALL ON FUNCTION public.call_heartbeat(uuid, uuid, integer) FROM PUBLIC;
