import "server-only";

/** Platform commission on call minutes, as a whole percent. Returns undefined unless set to 0–100. */
export function platformCommissionPercent(): number | undefined {
  const raw = process.env.PLATFORM_COMMISSION_PERCENT?.trim();
  if (!raw || !/^\d{1,3}$/.test(raw)) return undefined;
  const value = Number(raw);
  return value >= 0 && value <= 100 ? value : undefined;
}
