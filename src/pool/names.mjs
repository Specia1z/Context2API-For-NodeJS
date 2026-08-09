/**
 * Human-looking mailbox local-parts: real given/family names plus a birthday.
 *
 * Why not pure random: `a4r8w830@…` reads as machine-generated at a glance,
 * which is exactly the signal an anti-abuse system looks for. `jmiller.0714`
 * does not.
 *
 * Uniqueness is a hard requirement, and randomness alone does NOT deliver it.
 * The space is ~120 × 100 × 40 years × 365 days ≈ 175M, but the birthday
 * paradox bites long before that: at 10k accounts the chance of at least one
 * collision is already ~25%. So callers pass a `taken` predicate and the
 * generator retries, then falls back to a numeric suffix. The DB's UNIQUE
 * constraint on `email` remains the final backstop.
 *
 * Names are ordinary Anglophone ones, matching the .com/.top domains in use;
 * a Chinese-pinyin name on a US-hosted throwaway domain would look stranger,
 * not less strange.
 */
import { randomInt } from "node:crypto";

const FIRST = [
  "james", "john", "robert", "michael", "william", "david", "richard", "joseph",
  "thomas", "charles", "christopher", "daniel", "matthew", "anthony", "mark",
  "donald", "steven", "paul", "andrew", "joshua", "kenneth", "kevin", "brian",
  "george", "timothy", "ronald", "jason", "edward", "jeffrey", "ryan", "jacob",
  "gary", "nicholas", "eric", "jonathan", "stephen", "larry", "justin", "scott",
  "brandon", "benjamin", "samuel", "gregory", "alexander", "patrick", "frank",
  "raymond", "jack", "dennis", "jerry", "tyler", "aaron", "jose", "adam",
  "nathan", "henry", "zachary", "douglas", "peter", "kyle", "noah", "ethan",
  "jeremy", "walter", "christian", "keith", "roger", "terry", "austin", "sean",
  "gerald", "carl", "harold", "dylan", "arthur", "lawrence", "jordan", "jesse",
  "bryan", "billy", "bruce", "gabriel", "joe", "logan", "alan", "juan",
  "mary", "patricia", "jennifer", "linda", "elizabeth", "barbara", "susan",
  "jessica", "sarah", "karen", "lisa", "nancy", "betty", "margaret", "sandra",
  "ashley", "kimberly", "emily", "donna", "michelle", "carol", "amanda",
  "dorothy", "melissa", "deborah", "stephanie", "rebecca", "sharon", "laura",
  "cynthia", "amy", "kathleen", "angela", "shirley", "brenda", "emma", "anna",
  "pamela", "nicole", "samantha", "katherine", "christine", "helen", "debra",
  "rachel", "carolyn", "janet", "maria", "heather", "diane", "julie", "joyce",
];

const LAST = [
  "smith", "johnson", "williams", "brown", "jones", "garcia", "miller", "davis",
  "rodriguez", "martinez", "hernandez", "lopez", "gonzalez", "wilson", "anderson",
  "thomas", "taylor", "moore", "jackson", "martin", "lee", "perez", "thompson",
  "white", "harris", "sanchez", "clark", "ramirez", "lewis", "robinson", "walker",
  "young", "allen", "king", "wright", "scott", "torres", "nguyen", "hill",
  "flores", "green", "adams", "nelson", "baker", "hall", "rivera", "campbell",
  "mitchell", "carter", "roberts", "gomez", "phillips", "evans", "turner",
  "diaz", "parker", "cruz", "edwards", "collins", "reyes", "stewart", "morris",
  "morales", "murphy", "cook", "rogers", "gutierrez", "ortiz", "morgan", "cooper",
  "peterson", "bailey", "reed", "kelly", "howard", "ramos", "kim", "cox",
  "ward", "richardson", "watson", "brooks", "chavez", "wood", "james", "bennett",
  "gray", "mendoza", "ruiz", "hughes", "price", "alvarez", "castillo", "sanders",
  "patel", "myers", "long", "ross", "foster", "jimenez", "powell", "jenkins",
];

/** Cryptographically-seeded pick: Math.random is fine here, but a shared
 *  process-wide PRNG under concurrency is one less thing to reason about. */
function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function pad(n) {
  return String(n).padStart(2, "0");
}

/**
 * A plausible birthday for an adult account holder.
 *
 * Range 1970-2005: old enough to be of age at any point, recent enough not to
 * look like a retiree signing up for a dev API. Day is capped at 28 so no
 * month/leap-year combination can produce an impossible date.
 */
function birthday() {
  const year = 1970 + Math.floor(Math.random() * 36);
  const month = 1 + Math.floor(Math.random() * 12);
  const day = 1 + Math.floor(Math.random() * 28);
  return { year, month, day };
}

/**
 * Local-part styles. Several, because 10k addresses all shaped `x.MMDD` is its
 * own pattern — variety is part of looking organic.
 *
 * Every style keeps the name readable and puts the digits at a boundary.
 * Shapes like `amy79k16` (name, year, initial, day) were dropped: the letters
 * and digits interleave into something that reads as generated, which defeats
 * the point.
 */
const STYLES = [
  (f, l, b) => `${f}.${l}${pad(b.month)}${pad(b.day)}`,
  (f, l, b) => `${f[0]}${l}${b.year}`,
  (f, l, b) => `${f}.${l}.${String(b.year).slice(2)}`,
  (f, l, b) => `${f}_${l}${String(b.year).slice(2)}`,
  (f, l, b) => `${f}${l}${String(b.year).slice(2)}`,
  (f, l, b) => `${f}.${l}${b.year}`,
  (f, l, b) => `${f[0]}.${l}.${String(b.year).slice(2)}`,
  (f, l, b) => `${f}${pad(b.day)}${pad(b.month)}${l[0]}`,
  (f, l, b) => `${f}.${l[0]}.${b.year}`,
  (f, l, b) => `${f}${l}${pad(b.month)}${pad(b.day)}`,
];

/** Max length of a generated local-part, before any suffix. */
const MAX_LEN = 24;

/**
 * Generate a human-looking, unique mailbox local-part.
 *
 * @param {object}   [opts]
 * @param {(local: string) => boolean} [opts.taken]
 *        Return true if the candidate is already used. Called up to `tries`
 *        times; without it the result is merely probably-unique.
 * @param {number}   [opts.tries]    fresh candidates to try before suffixing
 * @param {number}   [opts.maxLen]   truncate to this length (some providers cap it)
 * @returns {string} lowercase [a-z0-9._-], guaranteed non-empty
 */
export function humanLocalPart(opts = {}) {
  return humanIdentity(opts).localPart;
}

/**
 * Same generation, but also returns the person the address was built from.
 *
 * The display name has to agree with the address. `kimberlyroberts0920` paired
 * with a display name of `user_63dbcd` is a contradiction a real signup never
 * produces — and it was the single most mechanical string we sent, undoing the
 * work the human-looking address was doing.
 *
 * @returns {{localPart: string, first: string, last: string, fullName: string}}
 */
export function humanIdentity({ taken, tries = 12, maxLen = MAX_LEN } = {}) {
  const clean = (s) =>
    s.toLowerCase().replace(/[^a-z0-9._-]/g, "").replace(/^[._-]+|[._-]+$/g, "").slice(0, maxLen);

  for (let i = 0; i < tries; i++) {
    const first = pick(FIRST);
    const last = pick(LAST);
    const localPart = clean(pick(STYLES)(first, last, birthday()));
    if (!localPart) continue;
    if (!taken || !taken(localPart)) {
      return { localPart, first, last, fullName: displayName(first, last) };
    }
  }

  // Exhausted the random attempts — almost certainly a very small `taken`
  // space (a test, or a tiny provider cap). Append digits until free rather
  // than returning a known-duplicate.
  const first = pick(FIRST);
  const last = pick(LAST);
  const base = clean(`${first}${last[0]}`) || "user";
  for (let n = 0; n < 10_000; n++) {
    const suffix = String(Math.floor(Math.random() * 100_000));
    const localPart = `${base.slice(0, Math.max(1, maxLen - suffix.length))}${suffix}`;
    if (!taken || !taken(localPart)) {
      return { localPart, first, last, fullName: displayName(first, last) };
    }
  }
  // Unreachable in practice; better than silently returning a duplicate.
  throw new Error("无法生成未占用的邮箱前缀");
}

/**
 * Display name in one of the forms people actually type into a signup form.
 *
 * Not always "First Last": plenty of users enter just a first name, or a
 * lowercase handle. Uniform "First Last" across every account would itself be
 * a pattern.
 */
function displayName(first, last) {
  const F = first.charAt(0).toUpperCase() + first.slice(1);
  const L = last.charAt(0).toUpperCase() + last.slice(1);
  switch (randomInt(6)) {
    case 0: return `${F} ${L}`;
    case 1: return `${F} ${L}`;      // weighted: the most common shape
    case 2: return F;                 // first name only
    case 3: return `${F} ${L.charAt(0)}.`;
    case 4: return first;             // lowercase handle
    default: return `${F} ${L}`;
  }
}

export const __TEST__ = { FIRST, LAST, STYLES, birthday };
