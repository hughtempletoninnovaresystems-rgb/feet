import { assertSameOrigin, enforceRateLimit, getSessionUser } from "@/lib/auth";
import { jsonError, rateLimitResponse } from "@/lib/api";
import { getDb, queryRows } from "@/lib/db";
import { platformCommissionPercent } from "@/lib/call-billing";
import { productionMarketplaceEnabled } from "@/lib/release-gates";

export const runtime = "nodejs";

type Beat = { out_status: string; out_billed_seconds: number; out_charged_tokens: string | number; out_ended_reason: string | null; out_paid_until: string | null };

// Called every ~15 seconds by each person on a call. Bills each minute once both people are present.
export async function POST(request: Request, { params }: { params: Promise<{ callId: string }> }) {
  try { assertSameOrigin(request); } catch { return jsonError("Request origin could not be verified.", 403); }
  const user = await getSessionUser();
  if (!user) return jsonError("Sign in to join a video call.", 401);
  if ((user.role !== "client" && user.role !== "model") || user.status !== "active" || !user.email_verified_at || !user.age_verified_at) return jsonError("An active, age-verified account is required.", 403);
  if (!productionMarketplaceEnabled()) return jsonError("Video calls are unavailable until marketplace and payment gates are complete.", 503);
  const commission = platformCommissionPercent();
  if (commission === undefined) return jsonError("Call billing is not configured.", 503);
  if (!(await enforceRateLimit(request, `call-heartbeat:${user.id}`, 20, 60))) return rateLimitResponse();
  const { callId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return jsonError("Video session not found.", 404);
  try {
    const sql = getDb();
    const row = queryRows<Beat>(await sql`SELECT * FROM call_heartbeat(${callId}::uuid, ${user.id}::uuid, ${commission})`)[0];
    if (!row) return jsonError("Video session not found.", 404);
    return Response.json({
      status: row.out_status, billedSeconds: Number(row.out_billed_seconds), chargedTokens: Number(row.out_charged_tokens),
      endedReason: row.out_ended_reason, paidUntil: row.out_paid_until,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/Call not found|Not a participant/i.test(message)) return jsonError("Video session not found.", 404);
    return jsonError("The call could not be updated.", 503);
  }
}
