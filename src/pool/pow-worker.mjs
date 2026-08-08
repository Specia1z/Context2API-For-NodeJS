/**
 * PoW solver worker — runs off the main thread (see pow.mjs for why).
 *
 * Brute-forces a counter such that SHA-256("<nonce>:<counter>") has at least
 * `difficulty` leading ZERO BITS (not nibbles, not bytes).
 */
import { parentPort } from "node:worker_threads";
import { createHash } from "node:crypto";

/**
 * Check the leading-zero-bit prefix of a digest.
 *
 * Compares whole bytes first, then masks the remainder — avoids the hex-string
 * conversion the naive version does on every single attempt.
 */
function hasLeadingZeroBits(digest, bits) {
  const fullBytes = bits >> 3;
  for (let i = 0; i < fullBytes; i++) {
    if (digest[i] !== 0) return false;
  }
  const rem = bits & 7;
  if (rem === 0) return true;
  // Top `rem` bits of the next byte must be zero.
  return (digest[fullBytes] >> (8 - rem)) === 0;
}

parentPort.on("message", ({ nonce, difficulty, maxAttempts }) => {
  try {
    const prefix = nonce + ":";
    for (let counter = 0; counter < maxAttempts; counter++) {
      const digest = createHash("sha256").update(prefix + counter).digest();
      if (hasLeadingZeroBits(digest, difficulty)) {
        parentPort.postMessage({ ok: true, counter });
        return;
      }
    }
    parentPort.postMessage({
      ok: false,
      error: `PoW 超出尝试上限: difficulty=${difficulty}, attempts=${maxAttempts}`,
    });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e?.message || String(e) });
  }
});
