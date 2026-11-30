import "server-only";

import { getDb, queryRows } from "@/lib/db";

export type CallParticipant = { id: string; client_user_id: string; model_user_id: string };

/**
 * Returns the call only if it is active and funded (already charged, or the client can pay for a minute), both members are still active, verified and
 * unblocked, and `userId` is one of the two people on it. Used by the peer-to-peer call routes.
 */
export async function findActiveCallForParticipant(callId: string, userId: string): Promise<CallParticipant | undefined> {
  const sql = getDb();
  return queryRows<CallParticipant>(await sql`
    SELECT id, client_user_id, model_user_id FROM live_calls
    WHERE id = ${callId} AND status = 'active'
      AND (client_user_id = ${userId} OR model_user_id = ${userId})
      AND (charged_tokens > 0 OR EXISTS (SELECT 1 FROM wallets w WHERE w.owner_user_id = client_user_id AND w.account_kind = 'user' AND w.balance_tokens >= call_rate_tokens_per_minute))
      AND EXISTS (SELECT 1 FROM users client WHERE client.id = client_user_id AND client.status = 'active' AND client.age_verified_at IS NOT NULL AND client.email_verified_at IS NOT NULL)
      AND EXISTS (SELECT 1 FROM users model WHERE model.id = model_user_id AND model.status = 'active' AND model.age_verified_at IS NOT NULL AND model.email_verified_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE
        (b.blocker_user_id = client_user_id AND b.blocked_user_id = model_user_id)
        OR (b.blocker_user_id = model_user_id AND b.blocked_user_id = client_user_id))
    LIMIT 1`)[0];
}
