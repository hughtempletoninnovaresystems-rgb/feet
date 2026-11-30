import "server-only";

import { z } from "zod";

// Cloudflare Realtime TURN: https://developers.cloudflare.com/realtime/turn/
// The TURN key and API token stay on the server. Browsers only ever receive short-lived
// username/credential pairs, which expire on their own and cannot be reused for long.
const API_ORIGIN = "https://rtc.live.cloudflare.com";
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 48 * 60 * 60; // Cloudflare allows credentials to live up to 48 hours.

const iceServerSchema = z.object({
  urls: z.union([z.string(), z.array(z.string())]),
  username: z.string().optional(),
  credential: z.string().optional(),
});
const responseSchema = z.object({ iceServers: z.array(iceServerSchema).min(1) });

export type IceServer = z.infer<typeof iceServerSchema>;

export function cloudflareTurnConfigured() {
  return Boolean(process.env.CLOUDFLARE_TURN_KEY_ID?.trim() && process.env.CLOUDFLARE_TURN_API_TOKEN?.trim());
}

/**
 * Mints a fresh set of ICE servers (Cloudflare STUN + TURN) that expire after `ttlSeconds`.
 * Throws if Cloudflare TURN is not configured or the request fails; callers should return a
 * generic error to the browser and never echo the upstream response.
 */
export async function createCloudflareIceServers(ttlSeconds: number): Promise<IceServer[]> {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const token = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (!keyId || !token) throw new Error("Cloudflare TURN is not configured.");
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(keyId)) throw new Error("Cloudflare TURN key ID is malformed.");
  const ttl = Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(ttlSeconds)));
  const response = await fetch(`${API_ORIGIN}/v1/turn/keys/${keyId}/credentials/generate-ice-servers`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ttl }),
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Cloudflare TURN credential request failed with status ${response.status}.`);
  return responseSchema.parse(await response.json()).iceServers;
}
