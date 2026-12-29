import Keycloak from "keycloak-js";
import type { Role } from "@/config/roles";
import { ROLES } from "@/config/roles";
import { setAccessToken, setTokenRefresher } from "@/lib/api";
import { safeReturnUrl } from "@/lib/auth/return-url";

/**
 * Keycloak OIDC client (realm healthdoc · public client healthdoc-frontend · PKCE).
 * Access token stays in memory via lib/api — never cookies / localStorage.
 */

const url =
  process.env.NEXT_PUBLIC_KEYCLOAK_URL ??
  process.env.NEXT_PUBLIC_KEYCLOAK_PUBLIC_URL ??
  "";
const realm = process.env.NEXT_PUBLIC_KEYCLOAK_REALM ?? "healthdoc";
const clientId =
  process.env.NEXT_PUBLIC_OIDC_CLIENT_ID ?? "healthdoc-frontend";

let keycloak: Keycloak | null = null;
let initPromise: Promise<boolean> | null = null;
const sessionExpiredListeners = new Set<() => void>();

export function onKeycloakSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => sessionExpiredListeners.delete(listener);
}

function notifySessionExpired() {
  for (const listener of sessionExpiredListeners) listener();
}

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  /** null when the token carries no role this app has a workspace for. */
  role: Role | null;
  sub: string;
  /** Every role on the token, unmapped — what the backend will actually check. */
  roles: string[];
  /** Keycloak OIDC session identifier for deduplicating login audit entries across reloads. */
  sessionId?: string | null;
};

function getKeycloak(): Keycloak {
  if (!keycloak) {
    // HealthDoc reverse-proxies Keycloak under /auth. Keep the browser on the
    // current deployment host even when an old build-time URL names another LAN IP.
    const configured = new URL(url, window.location.origin);
    const sameOriginUrl = window.location.origin + configured.pathname.replace(/\/$/, "");
    keycloak = new Keycloak({ url: sameOriginUrl, realm, clientId });
  }
  return keycloak;
}

/**
 * Which workspace to open for a user holding these realm roles.
 *
 * Ordered most-privileged first, because a user can hold several: a HOD who is
 * also a doctor should land in the HOD view, and picking by token order would
 * make the landing page depend on how Keycloak happened to serialise the claim.
 *
 * Returns null for a token carrying no role we recognise. The previous version
 * returned RECEPTIONIST as a catch-all, which meant an auditor, a radiology
 * technician, a HOD or a patient all silently landed in the registration desk —
 * a screen they cannot use and whose API calls would 403 with no explanation.
 * "I don't know where you belong" is information; guessing is not.
 */
/**
 * Which workspace someone lands in when their token carries several roles.
 * Lower number wins.
 *
 * Typed as a TOTAL Record<Role, number> on purpose. The previous array form
 * was a hand-maintained list of role names, and adding `billing` to the realm
 * without adding it here made mapKeycloakRolesToAppRole return null: the
 * account authenticated, held every backend permission, and was dropped on "/"
 * with no workspace and no sidebar. A missing entry is now a compile error.
 */
const ROLE_RANK: Record<Role, number> = {
  [ROLES.SUPERADMIN]: 0,
  [ROLES.ADMIN]: 1,
  [ROLES.HOD]: 2,
  [ROLES.SUPERVISOR]: 3,
  [ROLES.AUDITOR]: 4,
  [ROLES.DOCTOR]: 5,
  [ROLES.NURSE]: 6,
  [ROLES.PHARMACIST]: 7,
  [ROLES.LAB_TECH]: 8,
  [ROLES.RADIOLOGY_TECH]: 9,
  [ROLES.EMERGENCY]: 10,
  // Below the clinical roles: somebody who is a pharmacist AND on the billing
  // desk should still open in the pharmacy, where their patients are.
  [ROLES.BILLING]: 11,
  [ROLES.RECEPTIONIST]: 12,
  [ROLES.PATIENT]: 13,
  // A control-room officer holds no other role; ranked last so it never
  // displaces a clinical workspace if one is ever added.
  [ROLES.MONITOR]: 14,
};

const ROLE_PRECEDENCE: readonly Role[] = (Object.keys(ROLE_RANK) as Role[]).sort(
  (a, b) => ROLE_RANK[a] - ROLE_RANK[b],
);

/** Every workspace role the token carries, highest precedence first. */
export function heldAppRoles(roles: string[]): Role[] {
  const held = new Set(roles.map((r) => r.toLowerCase()));
  return ROLE_PRECEDENCE.filter((role) => held.has(role));
}

export function mapKeycloakRolesToAppRole(roles: string[]): Role | null {
  const held = new Set(roles.map((r) => r.toLowerCase()));
  const healthDocRole = ROLE_PRECEDENCE.find((role) => held.has(role));
  if (healthDocRole) return healthDocRole;
  // Keycloak's own realm-management role is only a compatibility fallback.
  // A platform superadmin commonly holds realm-admin too; checking it first
  // downgraded that user into the facility-admin workspace.
  if (held.has("realm-admin")) return ROLES.ADMIN;
  return null;
}

export function sessionUserFromKeycloak(kc: Keycloak): SessionUser | null {
  if (!kc.authenticated || !kc.tokenParsed) return null;
  const parsed = kc.tokenParsed as {
    sub?: string;
    sid?: string;
    session_state?: string;
    preferred_username?: string;
    name?: string;
    email?: string;
    realm_access?: { roles?: string[] };
    resource_access?: Record<string, { roles?: string[] }>;
  };
  const realmRoles = parsed.realm_access?.roles ?? [];
  const clientRoles = parsed.resource_access?.[clientId]?.roles ?? [];
  const roles = [...realmRoles, ...clientRoles];
  const role = mapKeycloakRolesToAppRole(roles);
  const sub = parsed.sub ?? "";
  return {
    id: sub,
    sub,
    name: parsed.name || parsed.preferred_username || "User",
    email: parsed.email || "",
    role,
    roles,
    sessionId: kc.sessionId ?? parsed.sid ?? parsed.session_state ?? null,
  };
}

function syncAccessToken(kc: Keycloak) {
  setAccessToken(kc.token ?? null);
}

function clearStoredRefreshToken() {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.removeItem("hd_rt");
  } catch {}
  try {
    localStorage.removeItem("hd_rt");
  } catch {}
}

/** The library allows its own cookie check 10 s; the silent sign-in gets as long again. */
const INIT_TIMEOUT_MS = 20_000;

/**
 * One silent sign-in attempt. keycloak-js waits without a limit for the message
 * from its hidden frame, so a lost request there left the whole app loading
 * until the user reloaded (seen in CI, 29 Dec 2026). Resolves "timeout" then.
 */
async function silentSignIn(kc: Keycloak): Promise<boolean | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      kc.init({
        onLoad: "check-sso",
        pkceMethod: "S256",
        checkLoginIframe: false,
        silentCheckSsoRedirectUri: `${window.location.origin}/silent-check-sso.html`,
      }),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), INIT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Without its frame a late answer to the abandoned attempt can't arrive. */
function removeSignInFrames() {
  document.querySelectorAll('iframe[title^="keycloak-"]').forEach((frame) => frame.remove());
}

async function startSession(): Promise<boolean> {
  let authenticated = await silentSignIn(getKeycloak());
  if (authenticated === "timeout") {
    console.warn("[keycloak] silent sign-in got no answer; trying once more");
    removeSignInFrames();
    keycloak = null; // An instance can be initialised only once.
    authenticated = await silentSignIn(getKeycloak());
  }
  if (authenticated === "timeout") {
    // The sign-in page is a way on; an endless loading screen is not. Its button
    // still works on this instance, which knows where Keycloak is.
    removeSignInFrames();
    throw new Error("Silent sign-in got no answer");
  }
  if (!authenticated) return false;

  const kc = getKeycloak();
  syncAccessToken(kc);
  setTokenRefresher(async () => {
    if (await kc.updateToken(30)) syncAccessToken(kc);
  });
  kc.onTokenExpired = () => {
    void kc
      .updateToken(30)
      .then((refreshed) => {
        if (refreshed) syncAccessToken(kc);
      })
      .catch(() => {
        setAccessToken(null);
        setTokenRefresher(null);
        notifySessionExpired();
      });
  };
  return true;
}

/**
 * Initialize Keycloak once (silent SSO). Returns whether the user is authenticated.
 */
export async function initKeycloak(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  clearStoredRefreshToken(); // Remove legacy password-grant credentials; tokens stay in memory.
  initPromise ??= startSession().catch((err) => {
    console.error("[keycloak] init failed", err);
    initPromise = null;
    return false;
  });
  return initPromise;
}

export async function loginWithKeycloak(redirectUri?: string): Promise<void> {
  await initKeycloak();
  const kc = getKeycloak(); // After the start: a retry replaces the instance.
  await kc.login({
    // Preserve the current route, including query/fragment. Unsafe targets
    // fall back to the root, which selects the authenticated role's workspace.
    redirectUri: safeReturnUrl(redirectUri ?? window.location.href, window.location.origin),
  });
}

/**
 * Change the signed-in user's own password on Keycloak's themed page
 * (application-initiated action), then come back to the same screen. The app
 * never sees either password. Nobody is forced to do this at sign-in: the
 * owner chose a self-service link over a forced change (15 Dec 2026).
 */
export async function changePasswordWithKeycloak(redirectUri?: string): Promise<void> {
  const authenticated = await initKeycloak();
  const kc = getKeycloak();
  if (!authenticated) {
    throw new Error("Sign in before changing your password.");
  }
  await kc.login({
    action: "UPDATE_PASSWORD",
    redirectUri: safeReturnUrl(redirectUri ?? window.location.href, window.location.origin),
  });
}

/** Whether the current access token proves an OTP/MFA authenticator ran. */
export function hasKeycloakMfaSession(): boolean {
  const parsed = keycloak?.tokenParsed as { amr?: string[] } | undefined;
  const methods = parsed?.amr ?? [];
  return methods.includes("otp") || methods.includes("mfa");
}

/**
 * Force a fresh Keycloak browser authentication before a sensitive action.
 *
 * The application never receives a TOTP code. Keycloak owns credential entry
 * and the backend accepts the resulting request only when the access token's
 * `amr` claim proves that OTP/MFA actually ran.
 */
export async function stepUpWithKeycloak(redirectUri?: string): Promise<void> {
  const authenticated = await initKeycloak();
  const kc = getKeycloak();
  if (!authenticated) {
    throw new Error("Sign in before requesting emergency access.");
  }
  await kc.login({
    redirectUri: safeReturnUrl(redirectUri ?? window.location.href, window.location.origin),
    prompt: "login",
    maxAge: 0,
  });
}

export async function logoutFromKeycloak(redirectUri?: string): Promise<void> {
  const kc = getKeycloak();
  setAccessToken(null);
  setTokenRefresher(null);
  clearStoredRefreshToken();
  if (kc.authenticated) {
    await kc.logout({
      redirectUri: safeReturnUrl(redirectUri ?? "/login", window.location.origin, "/login"),
    });
  }
}

export function getKeycloakSessionUser(): SessionUser | null {
  if (!keycloak) return null;
  return sessionUserFromKeycloak(keycloak);
}

export function isKeycloakConfigured(): boolean {
  return Boolean(url && realm && clientId);
}
