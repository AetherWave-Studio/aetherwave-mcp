/**
 * Music and mastering prices the tool text quotes, in ONE place (0.7.2, 2027-01-01; 0.7.3 follows platform #3166: Studio 15 -> 12, Instrumental 10 -> 9).
 *
 * The platform owns these numbers: server/music-lab.ts LINEUP_PRESS (aw-standard = Studio, aw-instrumental), the
 * bridge's OLD_PRESS_CREDITS (server/music-lineup-bridge.ts) and server/mastering-promo.ts masteringCredits(). The
 * tool text is built from this table, and scripts/check-prices.mjs reads the live platform
 * (GET /api/music-engines/models, GET /api/mastering/price) and exits 1 when any figure here differs. It runs inside
 * scripts/audit-tools.mjs, which runs before every release and weekly, so a platform price change cannot leave the
 * tool text quoting the old price in silence.
 */
export const PRICES = {
  /** Treblo card (platform id aw-standard; called "AetherWave Audio Studio" until 0.7.4): one press, one take. */
  studio: 12,
  /** Stable Audio card (aw-instrumental): one press, one take, for an account that confirmed 18+. */
  instrumental: 9,
  /** The earlier engine (V6 and older): one press, two takes, any version. */
  earlier: 20,
  /** One master, for an account not on a plan that includes it, from 2027-01-02T07:00:00Z. */
  mastering: 80,
} as const;

/**
 * Engine names as the Music Studio cards spell them (0.7.4, 2027-01-01; Andrew approved the card names that day, row
 * 650, and platform #3179 made VoxBot use them). AetherWave Audio is the PREMIUM engine only (aw-premium, 40 credits,
 * two songs), and the MCP never reaches it (platform API-key guard #2726, row 383 hold). The 12 and 9 credit engines the
 * MCP runs are NOT "AetherWave Audio Studio / Instrumental": no card has those names. scripts/check-prices.mjs compares
 * these with the live `name` of each card and exits 1 on any difference.
 */
export const ENGINE_NAMES = {
  /** aw-standard: vocal or instrumental, one take. */
  studio: "Treblo",
  /** aw-instrumental: no vocals, one take, 18+ confirmed accounts. */
  instrumental: "Stable Audio",
  /** aw-premium: Music Studio on the site only, not over the MCP. */
  premium: "AetherWave Audio",
} as const;

/** Plans on which mastering is included (platform FREE_MASTERING_PLANS), in display form. */
export const FREE_MASTERING_PLANS = ["Artist", "Producer", "Mogul", "Ultimate"] as const;
