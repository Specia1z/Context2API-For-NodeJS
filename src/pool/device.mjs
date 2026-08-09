/**
 * Device fingerprint for the upstream's "sentinel" system.
 *
 * The site ships a self-built fingerprinter (no third-party SDK) whose
 * fetch plugin stamps EVERY request:
 *
 *   {id:"sentinel-fingerprint", hooks:{ async onRequest(r){ … PO(i,s) … }}}
 *   function PO(e,t){ e.set("X-Visitor-Id", t.visitorId) }
 *
 * Real browsers therefore carry X-Visitor-Id on every call; we carried none at
 * all. That absence is a stronger tell than any header mismatch — and every
 * account we registered shared it, which makes a batch trivially clusterable.
 *
 * The id is reproduced exactly as the site computes it, from the site's own
 * bundle:
 *
 *   ipe(): sha256(JSON.stringify({screenResolution, colorDepth, pixelRatio,
 *          platform, hardwareConcurrency, deviceMemory, timezone, canvas,
 *          webgl, fonts, maxTouchPoints})).slice(0, 20)
 *   k2():  SHA-256 → I2(): lowercase hex
 *   A2():  requestId, a random UUID
 *
 * Key ordering matters: JSON.stringify preserves insertion order, so the field
 * order below must match the site's `ipe()` or the digest differs from what a
 * real browser would produce for the same device.
 *
 * Each account gets its OWN device, drawn from realistic, mutually consistent
 * hardware profiles. Consistency is the point: a GPU string that says Apple
 * while the platform says Win32 is more suspicious than a plain missing
 * header. Values come from combinations that actually ship.
 */
import { createHash, randomUUID, randomInt } from "node:crypto";

/**
 * Coherent device profiles. Each bundles the traits that co-vary on real
 * hardware — a machine with an Apple GPU also reports MacIntel and Apple
 * fonts. Mixing across profiles is what produces impossible devices.
 */
const PROFILES = [
  {
    platform: "Win32",
    ua: "Windows NT 10.0; Win64; x64",
    uaPlatform: '"Windows"',
    gpus: [
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    ],
    vendors: ["Google Inc. (NVIDIA)", "Google Inc. (Intel)", "Google Inc. (AMD)"],
    screens: [[1920, 1080], [2560, 1440], [1536, 864], [1366, 768], [3840, 2160]],
    ratios: [1, 1.25, 1.5],
    fonts: ["Arial", "Calibri", "Cambria", "Consolas", "Georgia", "Segoe UI", "Tahoma", "Verdana"],
    touch: 0,
  },
  {
    platform: "MacIntel",
    ua: "Macintosh; Intel Mac OS X 10_15_7",
    uaPlatform: '"macOS"',
    gpus: ["Apple M1", "Apple M2", "Apple M3", "Apple M1 Pro"],
    vendors: ["Apple Inc.", "Google Inc. (Apple)"],
    screens: [[1440, 900], [1512, 982], [1728, 1117], [2560, 1440]],
    ratios: [2],
    fonts: ["Helvetica Neue", "Menlo", "Monaco", "Geneva", "Optima", "Palatino", "SF Pro"],
    touch: 0,
  },
];

const pick = (a) => a[randomInt(a.length)];

/** Timezones consistent with an English-locale user. */
const TIMEZONES = [
  "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
  "America/Phoenix", "Europe/London", "Europe/Dublin", "Australia/Sydney",
];

/**
 * Canvas / WebGL / audio digests.
 *
 * Real ones are hashes of rendered output. We cannot render without a browser,
 * and the site only ever hashes these strings into the visitor id — it never
 * validates their internal structure — so a random hex digest of the right
 * shape is indistinguishable inside the final digest.
 */
const digest = (n) => createHash("sha256").update(randomUUID()).digest("hex").slice(0, n);

/**
 * Build one device. Returns everything a caller needs to stay self-consistent:
 * the id itself plus the UA/platform headers that must agree with it.
 */
export function makeDevice() {
  const p = pick(PROFILES);
  const [w, h] = pick(p.screens);
  const chromeMajor = 149 + randomInt(4); // 149-152, roughly current

  // Field order mirrors the site's ipe(); JSON.stringify is order-sensitive.
  const stable = {
    screenResolution: [w, h],
    colorDepth: 24,
    pixelRatio: pick(p.ratios),
    platform: p.platform,
    hardwareConcurrency: pick([4, 8, 12, 16]),
    deviceMemory: pick([4, 8, 16]),
    timezone: pick(TIMEZONES),
    canvas: digest(32),
    webgl: `${pick(p.vendors)}~${pick(p.gpus)}`,
    fonts: p.fonts.slice(0, 4 + randomInt(4)).join(","),
    maxTouchPoints: p.touch,
  };

  const visitorId = createHash("sha256")
    .update(JSON.stringify(stable))
    .digest("hex")
    .slice(0, 20);

  return {
    visitorId,
    requestId: randomUUID(),
    userAgent:
      `Mozilla/5.0 (${p.ua}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      `Chrome/${chromeMajor}.0.0.0 Safari/537.36`,
    secChUa:
      `"Not=A?Brand";v="99", "Google Chrome";v="${chromeMajor}", ` +
      `"Chromium";v="${chromeMajor}"`,
    secChUaPlatform: p.uaPlatform,
    // Exposed for tests and debugging; not sent anywhere.
    components: stable,
  };
}

/**
 * Restore a device from its stored JSON, or mint a fresh one.
 *
 * Accounts created before devices were persisted have nothing stored, so they
 * get a new one. That shifts their fingerprint once — unavoidable in
 * retrospect — but it is stable from then on.
 */
export function restoreDevice(json) {
  if (!json) return makeDevice();
  try {
    const d = JSON.parse(json);
    // Guard a truncated or hand-edited row: a device missing its id or UA
    // would send empty headers, which is worse than issuing a new device.
    if (d?.visitorId && d?.userAgent && d?.secChUa && d?.secChUaPlatform) return d;
  } catch { /* fall through to a fresh device */ }
  return makeDevice();
}

/** Serialize for the `accounts.device` column. */
export function serializeDevice(device) {
  return JSON.stringify(device);
}
