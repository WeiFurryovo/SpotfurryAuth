import { HttpError } from "./http";
import type { Env, PreparedSpotifyOAuth, SpotifyClient } from "./types";

const SPOTIFY_AUTHORIZE_ENDPOINT = "https://accounts.spotify.com/authorize";
const SPOTIFY_TOKEN_ENDPOINT = "https://accounts.spotify.com/api/token";

export const SPOTIFY_DESKTOP_CLIENT_ID = "65b708073fc0480ea92a077233ca87bd";
export const SPOTIFY_DESKTOP_REDIRECT_URI = "http://127.0.0.1:8898/login";
export const SPOTIFY_DESKTOP_SCOPES = [
  "streaming",
  "user-read-email",
  "user-read-private",
  "user-read-playback-state",
  "user-modify-playback-state",
  "playlist-read",
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-library-read",
  "user-library-modify",
  "user-follow-read",
  "user-follow-modify",
  "user-personalized",
  "user-modify",
  "user-read-recently-played",
  "user-top-read"
] as const;

export function createSpotifyDesktopAuthorizeUrl(params: {
  codeChallenge: string;
  state: string;
}): string {
  if (!isSpotifyChallenge(params.codeChallenge)) {
    throw new HttpError(400, "Invalid PKCE challenge");
  }
  const url = new URL(SPOTIFY_AUTHORIZE_ENDPOINT);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", SPOTIFY_DESKTOP_CLIENT_ID);
  url.searchParams.set("scope", SPOTIFY_DESKTOP_SCOPES.join(" "));
  url.searchParams.set("redirect_uri", SPOTIFY_DESKTOP_REDIRECT_URI);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("code_challenge", params.codeChallenge);
  return url.toString();
}

export function parseDesktopCallbackInput(rawInput: string): {
  code: string;
  state?: string;
} {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new HttpError(400, "Missing callback URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "Invalid callback URL");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port !== "8898" ||
    parsed.pathname !== "/login" ||
    parsed.hash !== ""
  ) {
    throw new HttpError(400, "Callback URL must match http://127.0.0.1:8898/login");
  }
  const error = parsed.searchParams.get("error");
  if (error) {
    throw new HttpError(400, "Spotify authorization was declined");
  }
  const codes = parsed.searchParams.getAll("code");
  if (codes.length !== 1 || !isSpotifyOAuthValue(codes[0])) {
    throw new HttpError(400, "Invalid authorization code in callback URL");
  }
  const states = parsed.searchParams.getAll("state");
  if (states.length > 1) {
    throw new HttpError(400, "Duplicate state parameter in callback URL");
  }
  const state = states.length === 1 ? states[0].trim() : undefined;
  return { code: codes[0], state: state || undefined };
}

export function isValidPemPrivateKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length >= 64 &&
    trimmed.length <= 4096 &&
    trimmed.includes("BEGIN") &&
    trimmed.includes("PRIVATE KEY") &&
    trimmed.includes("END")
  );
}

export const SPOTIFY_DEFAULT_SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-library-read",
  "playlist-read-private",
  "playlist-read-collaborative"
] as const;

export interface SpotifyAuthorizedPayload {
  accessToken: string;
  expiresIn: number;
  tokenType: string;
  scope: string;
}

interface SpotifyTokenResponse {
  access_token?: unknown;
  token_type?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  refresh_token?: unknown;
}

// Match the watch's printable, non-whitespace OAuth fields before handing
// off a one-use code. Do not normalize or decode an opaque code twice.
export function isSpotifyOAuthValue(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[!-~]+$/u.test(value);
}

export function hasSpotifyWatchClient(env: Pick<Env, "SPOTIFY_CLIENT_ID">): boolean {
  return isSpotifyOAuthValue(env.SPOTIFY_CLIENT_ID?.trim());
}

export function hasSpotifyOAuthConfig(
  env: Pick<Env, "SPOTIFY_CLIENT_ID" | "SPOTIFY_CLIENT_SECRET">
): boolean {
  return Boolean(hasSpotifyWatchClient(env) && env.SPOTIFY_CLIENT_SECRET?.trim());
}

export function getSpotifyScopes(
  env: Pick<Env, "SPOTIFY_SCOPES">
): string[] {
  const configured = env.SPOTIFY_SCOPES?.trim();
  return configured ? configured.split(/\s+/u) : [...SPOTIFY_DEFAULT_SCOPES];
}

export function isSpotifyChallenge(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
}

export function createSpotifyOAuthState(
  sessionId: string,
  stateSecret: string
): string {
  if (!sessionId.trim() || !stateSecret.trim()) {
    throw new HttpError(400, "Missing Spotify OAuth state");
  }

  return `${sessionId}.${stateSecret}`;
}

export function parseSpotifyOAuthState(
  state: string
): { sessionId: string; stateSecret: string } | undefined {
  // Exactly the two unpadded random values generated by start (18 B) and login (32 B).
  const match = /^([A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/u.exec(state);
  return match ? { sessionId: match[1], stateSecret: match[2] } : undefined;
}

export function createSpotifyAuthorizeUrl(params: {
  env: Pick<Env, "SPOTIFY_SCOPES">;
  prepared: PreparedSpotifyOAuth;
  state: string;
}): string {
  const { clientId, redirectUri, codeChallenge } = params.prepared;
  const url = new URL(SPOTIFY_AUTHORIZE_ENDPOINT);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("scope", getSpotifyScopes(params.env).join(" "));
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", params.state);
  if (codeChallenge !== null) {
    if (!isSpotifyChallenge(codeChallenge)) {
      throw new HttpError(500, "Invalid pairing configuration");
    }
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("code_challenge", codeChallenge);
  }
  return url.toString();
}

export async function exchangeSpotifyCodeForToken(params: {
  env: Env;
  client: SpotifyClient;
  code: string;
}): Promise<SpotifyAuthorizedPayload> {
  const { clientId, redirectUri } = params.client;
  const clientSecret = params.env.SPOTIFY_CLIENT_SECRET?.trim();
  if (!clientSecret || clientId !== params.env.SPOTIFY_CLIENT_ID?.trim()) {
    throw new HttpError(503, "Spotify OAuth unavailable");
  }
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: redirectUri
  });
  const response = await fetch(SPOTIFY_TOKEN_ENDPOINT, {
    method: "POST",
    // Pinned Workers compatibility rejects "error" before the request is sent.
    // Do not follow redirects: the !response.ok check below also rejects every 3xx.
    redirect: "manual",
    headers: {
      authorization: `Basic ${base64Encode(`${clientId}:${clientSecret}`)}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body
  });
  if (!response.ok) {
    throw new HttpError(502, "Spotify token exchange failed");
  }
  return toSpotifyAuthorizedPayload(await response.json<SpotifyTokenResponse>());
}

export function resolveSpotifyRedirectUri(
  env: Pick<Env, "SPOTIFY_REDIRECT_URI">,
  publicBaseUrl: string
): string {
  const configured = env.SPOTIFY_REDIRECT_URI?.trim();
  if (configured) {
    return configured;
  }

  return new URL("/spotify/callback", publicBaseUrl).toString();
}

export function toSpotifyAuthorizedPayload(
  payload: SpotifyTokenResponse
): SpotifyAuthorizedPayload {
  if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    throw new HttpError(502, "Spotify token response did not include access_token");
  }

  return {
    accessToken: payload.access_token.trim(),
    expiresIn: normalizeExpiresIn(payload.expires_in),
    tokenType:
      typeof payload.token_type === "string" && payload.token_type.trim() ?
        payload.token_type.trim() :
        "Bearer",
    scope:
      typeof payload.scope === "string" ?
        payload.scope.trim() :
        ""
  };
}

function normalizeExpiresIn(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 3600;
  }

  return Math.max(1, Math.floor(value));
}

function base64Encode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}
