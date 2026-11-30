/**
 * OAuth 2.1 resource-server support for the MCP endpoint (MCP
 * authorization spec, protocol 2025-03-26 / 2025-06-18).
 *
 * Kosu is a protected resource only: the authorization server is
 * 0g0-id (the same OIDC issuer as browser login, env.OIDC_ISSUER).
 * Clients discover this module through the Protected Resource
 * Metadata document, register themselves at 0g0-id's dynamic client
 * registration endpoint, run authorization code + PKCE, and present
 * the resulting access token as a Bearer token to POST /mcp. Kosu
 * runs no registration or authorization endpoints of its own — the
 * metadata document is the distribution mechanism: a client that is
 * given the Kosu URL can assemble the whole connection by itself.
 *
 * Access tokens are JWTs verified against the issuer JWKS (ES256,
 * src/oidc.ts) with the MCP endpoint URL as the required audience
 * (RFC 8707 resource indicator). The verified `sub` is resolved to
 * the internal account through the same mapping as session login;
 * the sub itself never reaches screens, APIs or the audit log.
 */
import { profileFromClaims, resolveAccount } from "./accounts";
import { verifyJwt } from "./oidc";
import type { Env, Principal } from "./types";

/** Scopes Kosu defines for its MCP resource. Write implies read. */
export const OAUTH_SCOPES = ["kosu:read", "kosu:write"] as const;

/** Canonical resource identifier of the MCP endpoint. */
export function mcpResourceUrl(requestUrl: string): string {
  return `${new URL(requestUrl).origin}/mcp`;
}

/** URL of the Protected Resource Metadata document for /mcp. */
export function resourceMetadataUrl(requestUrl: string): string {
  return `${new URL(requestUrl).origin}/.well-known/oauth-protected-resource/mcp`;
}

/** RFC 9728 Protected Resource Metadata for the MCP endpoint. */
export function protectedResourceMetadata(env: Env, requestUrl: string) {
  return {
    resource: mcpResourceUrl(requestUrl),
    authorization_servers: [env.OIDC_ISSUER.replace(/\/+$/, "")],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Kosu MCP",
  };
}

/**
 * `WWW-Authenticate` challenge for 401 responses from /mcp, pointing
 * clients at the metadata document (RFC 9728 §5.1). `error` carries
 * the RFC 6750 code ("invalid_token") when a presented token failed.
 */
export function wwwAuthenticateHeader(
  requestUrl: string,
  error?: string,
): string {
  let value =
    `Bearer resource_metadata="${resourceMetadataUrl(requestUrl)}", ` +
    `scope="${OAUTH_SCOPES.join(" ")}"`;
  if (error) value += `, error="${error}"`;
  return value;
}

/** API keys are opaque tokens; a three-segment dotted value is a JWT. */
export function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

/**
 * Map the token's OAuth scopes onto the API-key scope model the MCP
 * dispatcher enforces: kosu:write -> ["read", "write"],
 * kosu:read -> ["read"], anything else -> no access.
 */
export function scopesFromClaims(claims: Record<string, unknown>): string[] {
  const raw = claims["scope"];
  const granted =
    typeof raw === "string" ? raw.split(/\s+/).filter(Boolean) : [];
  if (granted.includes("kosu:write")) return ["read", "write"];
  if (granted.includes("kosu:read")) return ["read"];
  return [];
}

/**
 * Verify a 0g0-id access token and resolve it to a principal.
 * Returns null for any failure (bad signature, wrong issuer or
 * audience, expired, no Kosu scope, unresolvable account) so the
 * caller can answer with a uniform 401 challenge.
 */
export async function resolveOAuthPrincipal(
  env: Env,
  token: string,
  requestUrl: string,
): Promise<Principal | null> {
  let verified;
  try {
    verified = await verifyJwt(env, token, {
      audience: mcpResourceUrl(requestUrl),
      purpose: "access_token",
    });
  } catch {
    return null;
  }
  const scopes = scopesFromClaims(verified.claims);
  if (scopes.length === 0) return null;
  const account = await resolveAccount(
    env,
    verified.sub,
    profileFromClaims(verified.claims),
  );
  return { kind: "oauth", accountId: account.id, scopes };
}
