import crypto from "node:crypto";

const THIRTY_DAYS_SECONDS = 60 * 60 * 24 * 30;
const INITIALS_ONLY_MARKER = "initials-v1";
export const TEAM_SESSION_SECONDS = 12 * 60 * 60;

// A nonempty allowlist opts in. A broken deployment must not silently reopen
// initials-only access, even if a legacy shared password is still configured.
function teamConfig() {
  const raw = process.env.APP_TEAM_ALLOWLIST;
  if (!raw) return null;
  const invalid = { valid: false };
  if ((process.env.SESSION_SECRET || "").trim().length < 32) return invalid;
  try {
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return invalid;
    const accounts = new Map();
    const keys = new Set();
    let hasAdmin = false;
    for (const entry of entries) {
      const { actorName, role, keyHash } = entry;
      if (typeof actorName !== "string" || !actorName || actorName !== actorName.trim() ||
          actorName.length > 80 || /[\x00-\x1f\x7f]/.test(actorName) ||
          !["admin", "reviewer"].includes(role) || typeof keyHash !== "string" ||
          !/^[a-f0-9]{64}$/.test(keyHash) || keys.has(keyHash)) return invalid;
      const name = actorName.normalize("NFKC").toLowerCase();
      if (accounts.has(name)) return invalid;
      keys.add(keyHash);
      accounts.set(name, { actorName, role, keyHash });
      if (role === "admin") hasAdmin = true;
    }
    return hasAdmin ? { valid: true, accounts } : invalid;
  } catch {
    return invalid;
  }
}

export function loginMode() {
  const team = teamConfig();
  if (team) return team.valid ? "team" : "invalid";
  return passwordConfigured() ? "shared" : "initials";
}

export function hashPassword(password) {
  return crypto.createHash("sha256").update(String(password || ""), "utf8").digest("hex");
}

export function passwordConfigured() {
  return Boolean(process.env.APP_SHARED_PASSWORD_HASH);
}

export function verifyPassword(password) {
  const expected = process.env.APP_SHARED_PASSWORD_HASH || "";
  if (!expected) return false;
  const actual = hashPassword(password);
  return safeEqual(actual, expected);
}

export function createSessionToken({ actorName, password = "" }) {
  const team = teamConfig();
  let account;
  if (team) {
    if (!team.valid) throw Object.assign(new Error("Team login is not configured correctly."), { status: 503 });
    account = team.accounts.get(String(actorName || "").trim().normalize("NFKC").toLowerCase());
    // Personal keys are random 32-byte credentials, not user-chosen passwords.
    const matches = safeEqual(hashPassword(password), account?.keyHash || "0".repeat(64));
    if (!matches || !account || !/^[A-Za-z0-9_-]{43}$/.test(password)) {
      throw Object.assign(new Error("Invalid account or personal key."), { status: 401 });
    }
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = {
    sid: crypto.randomUUID(),
    actorName: account?.actorName || String(actorName || "Reviewer").trim().slice(0, 80) || "Reviewer",
    ...(account ? { mode: "team-v1" } : {}),
    iat: issuedAt,
    exp: issuedAt + (account ? TEAM_SESSION_SECONDS : THIRTY_DAYS_SECONDS)
  };
  const encoded = base64url(JSON.stringify(payload));
  const signature = account ? signTeam(encoded, account) : initialsOnlyMode() ? INITIALS_ONLY_MARKER : sign(encoded);
  return `${encoded}.${signature}`;
}

export function parseSessionToken(token) {
  if (typeof token !== "string" || token.length > 4096) return null;
  const [encoded, signature, extra] = String(token || "").split(".");
  if (!encoded || !signature || extra !== undefined) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (typeof payload?.actorName !== "string" || !payload.actorName.trim() || payload.actorName.length > 80) return null;
    const team = teamConfig();
    let account;
    if (team) {
      if (!team.valid || payload.mode !== "team-v1") return null;
      account = team.accounts.get(payload.actorName.normalize("NFKC").toLowerCase());
      if (!account || account.actorName !== payload.actorName || !safeEqual(signature, signTeam(encoded, account))) return null;
      if (!Number.isInteger(payload.exp) || payload.exp !== payload.iat + TEAM_SESSION_SECONDS) return null;
    } else {
      if (payload.mode || payload.role || payload.verified) return null;
      if (initialsOnlyMode() ? signature !== INITIALS_ONLY_MARKER : !safeEqual(signature, sign(encoded))) return null;
    }
    if (!Number.isFinite(payload.iat) || payload.iat <= 0) return null;
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = Number(payload.exp || (Number(payload.iat || 0) + THIRTY_DAYS_SECONDS));
    if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > payload.iat + THIRTY_DAYS_SECONDS || payload.iat > now) return null;
    return {
      actorName: String(payload.actorName),
      iat: Number(payload.iat || 0),
      verified: Boolean(account),
      role: account?.role || null,
      accessMode: account ? "team" : passwordConfigured() ? "shared" : "initials"
    };
  } catch {
    return null;
  }
}

// Domain separation also invalidates existing sessions on key or role changes.
function signTeam(encoded, { actorName, keyHash, role }) {
  return crypto.createHmac("sha256", process.env.SESSION_SECRET)
    .update(JSON.stringify(["team-v1", actorName, keyHash, role, encoded]))
    .digest("base64url");
}

function initialsOnlyMode() {
  return !process.env.SESSION_SECRET && !passwordConfigured();
}

// Including the password ends every older session when it is turned on or changed.
function sign(value) {
  const secret = (process.env.SESSION_SECRET || "") + (process.env.APP_SHARED_PASSWORD_HASH || "");
  return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}

function base64url(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""), "utf8");
  const right = Buffer.from(String(b || ""), "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
