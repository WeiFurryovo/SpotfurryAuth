import type { PairingProvider } from "./pairing";
import type { SpotifyAuthorizedPayload } from "./spotify";

export interface Env {
  PAIRING_SESSION: DurableObjectNamespace;
  PUBLIC_BASE_URL?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  APPLE_PRIVATE_KEY?: string;
  MUSICKIT_TOKEN_PROVIDER_URL?: string;
  MUSICKIT_TOKEN_PROVIDER_AUTHORIZATION?: string;
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;
  SPOTIFY_REDIRECT_URI?: string;
  SPOTIFY_SCOPES?: string;
}

export interface SpotifyClient {
  clientId: string;
  redirectUri: string;
}

export interface PreparedSpotifyOAuth extends SpotifyClient {
  codeChallenge: string | null;
}

export interface SpotifyDesktopAuthorizedPayload {
  mode: "code" | "credentials";
  clientId: string;
  redirectUri?: string;
  authorizationCode?: string;
  refreshToken?: string;
  dpopPrivateKeyPem?: string;
}

export interface PairingSessionRecord {
  sessionId: string;
  provider: PairingProvider;
  codeChallenge: string | null;
  code: string;
  phoneSecretHash: string;
  watchSecretHash: string;
  status: "pending" | "authorized" | "failed";
  createdAt: number;
  expiresAt: number;
  musicUserToken?: string;
  oauth?: SpotifyClient & {
    stateHash: string;
    stateHashes?: string[];
    exchanging?: boolean;
  };
  authorizedPayload?:
    | SpotifyAuthorizedPayload
    | (SpotifyClient & { authorizationCode: string })
    | SpotifyDesktopAuthorizedPayload;
}

export interface StartPairingInput {
  sessionId: string;
  code: string;
  phoneSecret: string;
  watchSecret: string;
  createdAt: number;
  expiresAt: number;
}

export interface StartSessionInput extends StartPairingInput {
  provider: PairingProvider;
  codeChallenge: string | null;
}

export interface StartPairingResponse {
  sessionId: string;
  watchSecret: string;
  code: string;
  pairUrl: string;
  expiresAt: number;
  pollAfterMs: number;
  pkce?: boolean;
}

export interface CompletePairingInput {
  sessionId: string;
  phoneSecret: string;
  musicUserToken: string;
}

export interface PrepareOAuthPairingInput {
  phoneSecret: string;
  stateSecret: string;
  publicBaseUrl: string;
}

export interface CompleteOAuthPairingInput {
  sessionId: string;
  stateSecret: string;
  code: string | null;
}

export interface PrepareDesktopOAuthInput {
  phoneSecret: string;
  stateSecret: string;
}

export interface CompleteDesktopPairingInput {
  sessionId: string;
  phoneSecret: string;
  callbackUrl?: string;
  refreshToken?: string;
  dpopPrivateKeyPem?: string;
  clientId?: string;
}
