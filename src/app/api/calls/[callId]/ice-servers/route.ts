import { assertSameOrigin, enforceRateLimit, getSessionUser } from "@/lib/auth";
import { jsonError, rateLimitResponse } from "@/lib/api";
import { cloudflareTurnConfigured, createCloudflareIceServers } from "@/lib/cloudflare-turn";
import { findActiveCallForParticipant } from "@/lib/call-access";
import { productionMarketplaceEnabled } from "@/lib/release-gates";

export const runtime = "nodejs";

// Short-lived; the call page asks again at 75% of this, so a call of any length stays relayed.
const CREDENTIAL_TTL_SECONDS = 2 * 60 * 60;

export async function POST(request: Request, { params }: { params: Promise<{ callId: string }> }) {
  try { assertSameOrigin(request); } catch { return jsonError("Request origin could not be verified.", 403); }
  const user = await getSessionUser();
  if (!user) return jsonError("Sign in to join a video call.", 401);
  if ((user.role !== "client" && user.role !== "model") || user.status !== "active" || !user.email_verified_at || !user.age_verified_at) return jsonError("An active, age-verified account is required.", 403);
  if (!productionMarketplaceEnabled()) return jsonError("Video calls are unavailable until marketplace and payment gates are complete.", 503);
  if (!cloudflareTurnConfigured()) return jsonError("Call connectivity is not configured.", 503);
  if (!(await enforceRateLimit(request, `ice-servers:${user.id}`, 20, 900))) return rateLimitResponse();
  const { callId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return jsonError("Video session not found.", 404);
  try {
    const call = await findActiveCallForParticipant(callId, user.id);
    if (!call) return jsonError("This video session is not active or funded.", 404);
    const iceServers = await createCloudflareIceServers(CREDENTIAL_TTL_SECONDS);
    return Response.json({ iceServers, expiresInSeconds: CREDENTIAL_TTL_SECONDS }, { headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
  } catch {
    return jsonError("Call connectivity could not be prepared.", 503);
  }
}
