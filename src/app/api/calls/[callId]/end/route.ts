import { assertSameOrigin, enforceRateLimit, getSessionUser } from "@/lib/auth";
import { jsonError, rateLimitResponse } from "@/lib/api";
import { getDb, queryRows } from "@/lib/db";

export const runtime = "nodejs";

// Either person can end the call. Minutes are charged up front, so ending never refunds or charges.
export async function POST(request: Request, { params }: { params: Promise<{ callId: string }> }) {
  try { assertSameOrigin(request); } catch { return jsonError("Request origin could not be verified.", 403); }
  const user = await getSessionUser();
  if (!user) return jsonError("Sign in first.", 401);
  if (!(await enforceRateLimit(request, `call-end:${user.id}`, 20, 60))) return rateLimitResponse();
  const { callId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return jsonError("Video session not found.", 404);
  try {
    const sql = getDb();
    const ended = queryRows<{ id: string }>(await sql`
      UPDATE live_calls SET status = 'ended', ended_at = now()
      WHERE id = ${callId} AND status = 'active' AND (client_user_id = ${user.id} OR model_user_id = ${user.id})
      RETURNING id`);
    return Response.json({ ended: ended.length > 0 }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return jsonError("The call could not be ended.", 503);
  }
}
