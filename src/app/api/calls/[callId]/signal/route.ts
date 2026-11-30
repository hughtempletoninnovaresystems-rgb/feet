import { z } from "zod";
import { assertSameOrigin, enforceRateLimit, getSessionUser } from "@/lib/auth";
import { jsonError, rateLimitResponse, readJson } from "@/lib/api";
import { findActiveCallForParticipant } from "@/lib/call-access";
import { getDb, queryRows } from "@/lib/db";
import { productionMarketplaceEnabled } from "@/lib/release-gates";

export const runtime = "nodejs";

// Connection setup for a peer-to-peer call. The client joins by posting "ready"; its id becomes the
// session id. The model answers that session with an offer, the client replies with an answer, and
// both sides trade ICE candidates. Messages are only ever readable by the other person on the call.
const bodySchema = z.object({
  kind: z.enum(["ready", "offer", "answer", "candidate", "hangup"]),
  sessionId: z.number().int().positive().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
});

type Signal = { id: string; kind: string; session_id: string | null; payload: Record<string, unknown> };

async function authorise(request: Request, callId: string, scope: string, maxHits: number) {
  try { assertSameOrigin(request); } catch { return { error: jsonError("Request origin could not be verified.", 403) }; }
  const user = await getSessionUser();
  if (!user) return { error: jsonError("Sign in to join a video call.", 401) };
  if ((user.role !== "client" && user.role !== "model") || user.status !== "active" || !user.email_verified_at || !user.age_verified_at) return { error: jsonError("An active, age-verified account is required.", 403) };
  if (!productionMarketplaceEnabled()) return { error: jsonError("Video calls are unavailable until marketplace and payment gates are complete.", 503) };
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return { error: jsonError("Video session not found.", 404) };
  if (!(await enforceRateLimit(request, `${scope}:${user.id}`, maxHits, 60))) return { error: rateLimitResponse() };
  const call = await findActiveCallForParticipant(callId, user.id);
  if (!call) return { error: jsonError("This video session is not active or funded.", 404) };
  return { user, call };
}

export async function POST(request: Request, { params }: { params: Promise<{ callId: string }> }) {
  const { callId } = await params;
  try {
    const auth = await authorise(request, callId, "call-signal-post", 240);
    if ("error" in auth) return auth.error;
    const { user, call } = auth;
    const parsed = bodySchema.safeParse(await readJson(request, 12288));
    if (!parsed.success) return jsonError("The signal was not valid.", 400);
    const { kind, sessionId, payload } = parsed.data;
    const isClient = user.id === call.client_user_id;
    // Fixed roles keep setup simple and rule out two people sending offers at once.
    if ((kind === "ready" || kind === "answer") && !isClient) return jsonError("The signal was not valid.", 400);
    if (kind === "offer" && isClient) return jsonError("The signal was not valid.", 400);
    if (kind !== "ready" && !sessionId) return jsonError("The signal was not valid.", 400);
    if (JSON.stringify(payload).length > 8000) return jsonError("The signal was not valid.", 400);
    const sql = getDb();
    const rows = queryRows<{ id: string }>(await sql`
      INSERT INTO call_signals (call_id, from_user_id, kind, session_id, payload)
      VALUES (${callId}, ${user.id}, ${kind}, ${sessionId ?? null}, ${JSON.stringify(payload)}::jsonb)
      RETURNING id`);
    return Response.json({ id: Number(rows[0].id) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return jsonError("The signal could not be sent.", 503);
  }
}

export async function GET(request: Request, { params }: { params: Promise<{ callId: string }> }) {
  const { callId } = await params;
  try {
    const auth = await authorise(request, callId, "call-signal-get", 300);
    if ("error" in auth) return auth.error;
    const { user } = auth;
    const afterParam = new URL(request.url).searchParams.get("after");
    const after = afterParam === null ? null : Number(afterParam);
    if (after !== null && (!Number.isSafeInteger(after) || after < 0)) return jsonError("The cursor was not valid.", 400);
    const sql = getDb();
    // First fetch (no cursor) also returns what the other person sent in the last 90 seconds, so a
    // person who joins second still sees the other one waiting. Later fetches continue from the cursor.
    const rows = queryRows<Signal>(await sql`
      SELECT id, kind, session_id, payload FROM call_signals
      WHERE call_id = ${callId} AND from_user_id <> ${user.id}
        AND id > ${after ?? 0}
        AND (${after !== null} OR created_at > now() - interval '90 seconds')
      ORDER BY id LIMIT 200`);
    let cursor = after ?? 0;
    if (rows.length) cursor = Number(rows[rows.length - 1].id);
    else if (after === null) cursor = Number(queryRows<{ top: string }>(await sql`SELECT COALESCE(MAX(id), 0) AS top FROM call_signals WHERE call_id = ${callId}`)[0]?.top ?? 0);
    return Response.json({
      cursor,
      messages: rows.map((row) => ({ id: Number(row.id), kind: row.kind, sessionId: row.session_id === null ? null : Number(row.session_id), payload: row.payload })),
    }, { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
  } catch {
    return jsonError("Call signals could not be read.", 503);
  }
}
