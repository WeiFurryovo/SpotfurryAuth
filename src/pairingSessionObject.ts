import { hashesMatch, sha256Hex } from "./crypto";
import { HttpError, jsonResponse, parseJsonBody, readBearerToken } from "./http";
import { isExpired } from "./pairing";
import {
  exchangeSpotifyCodeForToken,
  isSpotifyChallenge,
  isSpotifyOAuthValue,
  isValidPemPrivateKey,
  parseDesktopCallbackInput,
  parseSpotifyOAuthState,
  resolveSpotifyRedirectUri,
  SPOTIFY_DESKTOP_CLIENT_ID,
  SPOTIFY_DESKTOP_REDIRECT_URI
} from "./spotify";
import type {
  CompleteDesktopPairingInput,
  CompleteOAuthPairingInput,
  CompletePairingInput,
  Env,
  PairingSessionRecord,
  PrepareDesktopOAuthInput,
  PreparedSpotifyOAuth,
  PrepareOAuthPairingInput,
  StartSessionInput
} from "./types";

const SESSION_KEY = "session";

export class PairingSessionObject {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env
  ) {}

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (request.method === "POST" && url.pathname === "/start") {
        return await this.start(request);
      }

      if (request.method === "GET" && url.pathname === "/status") {
        return await this.status(request);
      }

      if (request.method === "POST" && url.pathname === "/complete") {
        return await this.complete(request);
      }

      if (request.method === "POST" && url.pathname === "/oauth/prepare") {
        return await this.prepareOAuth(request);
      }

      if (request.method === "POST" && url.pathname === "/oauth/complete") {
        return await this.completeOAuth(request);
      }

      if (request.method === "POST" && url.pathname === "/desktop/prepare") {
        return await this.prepareDesktopOAuth(request);
      }

      if (request.method === "POST" && url.pathname === "/desktop/complete") {
        return await this.completeDesktopPairing(request);
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (error) {
      return jsonResponse({ error: "Pairing failed" }, error instanceof HttpError ? error.status : 500);
    }
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }

  private async start(request: Request): Promise<Response> {
    const input = await parseJsonBody<StartSessionInput>(request);
    const { provider, codeChallenge } = input;
    const isSpotifyLike = provider === "spotify" || provider === "spotify-desktop";
    if (
      (provider !== "spotify" && provider !== "apple-music" && provider !== "spotify-desktop") ||
      (provider === "spotify-desktop" && !isSpotifyChallenge(codeChallenge)) ||
      (codeChallenge !== null && (!isSpotifyLike || !isSpotifyChallenge(codeChallenge)))
    ) {
      return jsonResponse({ error: "Invalid pairing mode" }, 400);
    }

    const record: PairingSessionRecord = {
      sessionId: input.sessionId,
      provider,
      codeChallenge,
      code: input.code,
      phoneSecretHash: await sha256Hex(input.phoneSecret),
      watchSecretHash: await sha256Hex(input.watchSecret),
      status: "pending",
      createdAt: input.createdAt,
      expiresAt: input.expiresAt
    };

    if (this.state.storage.kv.get(SESSION_KEY)) {
      return jsonResponse({ error: "Pairing session already exists" }, 409);
    }
    this.save(record);
    await this.state.storage.setAlarm(input.expiresAt + 60_000);
    return jsonResponse({ status: record.status, pkce: codeChallenge !== null });
  }

  private async status(request: Request): Promise<Response> {
    const watchSecret = readBearerToken(request);
    if (!watchSecret) {
      return jsonResponse({ error: "Missing watch secret" }, 401);
    }

    // Do all asynchronous work before the synchronous SQLite read/check/delete.
    // Concurrent polls must never both receive the authorized payload.
    const digest = await sha256Hex(watchSecret);
    const record = this.getActiveRecord();
    if (!record) {
      return jsonResponse({ status: "expired" });
    }
    if (record.codeChallenge !== null && request.headers.get("x-pairing-auth") !== "bearer") {
      return jsonResponse({ error: "Bearer authorization required" }, 401);
    }
    if (
      record.provider !== request.headers.get("x-pairing-provider") ||
      !hashesMatch(digest, record.watchSecretHash)
    ) {
      return jsonResponse({ error: "Invalid pairing credentials" }, 403);
    }

    if (record.status === "failed") {
      // Keep this non-sensitive terminal result until the original expiry. A lost
      // poll must not turn a failed exchange into a misleading timeout.
      return jsonResponse({ status: "failed", error: "L502" });
    }
    if (record.status === "authorized") {
      this.state.storage.kv.delete(SESSION_KEY);
      return record.provider === "spotify" || record.provider === "spotify-desktop" ?
        jsonResponse({ status: "authorized", ...record.authorizedPayload }) :
        jsonResponse({ status: "authorized", musicUserToken: record.musicUserToken });
    }
    return jsonResponse({ status: "pending", expiresAt: record.expiresAt });
  }

  private async complete(request: Request): Promise<Response> {
    const input = await parseJsonBody<CompletePairingInput>(request);
    if (typeof input.phoneSecret !== "string" || !input.phoneSecret) {
      return jsonResponse({ error: "Missing phone secret" }, 401);
    }
    if (typeof input.musicUserToken !== "string" || !input.musicUserToken.trim()) {
      return jsonResponse({ error: "Missing Apple Music user token" }, 400);
    }

    const digest = await sha256Hex(input.phoneSecret);
    const record = this.pendingSession("apple-music");
    if (!hashesMatch(digest, record.phoneSecretHash)) {
      return jsonResponse({ error: "Invalid phone secret" }, 403);
    }
    this.save({ ...record, status: "authorized", musicUserToken: input.musicUserToken.trim() });
    return jsonResponse({ status: "authorized" });
  }

  private async prepareOAuth(request: Request): Promise<Response> {
    const input = await parseJsonBody<PrepareOAuthPairingInput>(request);
    if (!input.phoneSecret || !input.stateSecret) {
      return jsonResponse({ error: "Missing credentials" }, 401);
    }
    const [digest, stateHash] = await Promise.all([
      sha256Hex(input.phoneSecret),
      sha256Hex(input.stateSecret)
    ]);
    const record = this.pendingSession("spotify");
    if (!hashesMatch(digest, record.phoneSecretHash)) {
      return jsonResponse({ error: "Invalid phone secret" }, 403);
    }

    const clientId = this.env.SPOTIFY_CLIENT_ID?.trim();
    const { codeChallenge } = record;
    if (!isSpotifyOAuthValue(clientId) || (codeChallenge === null && !this.env.SPOTIFY_CLIENT_SECRET?.trim())) {
      return jsonResponse({ error: "Spotify OAuth unavailable" }, 503);
    }
    const redirectUri = resolveSpotifyRedirectUri(this.env, input.publicBaseUrl);
    // Pin the exact public client and redirect URI used on the phone. A new
    // login replaces the old state but can never change this session's mode.
    this.save({ ...record, oauth: { stateHash, clientId, redirectUri } });
    return jsonResponse({ clientId, redirectUri, codeChallenge } satisfies PreparedSpotifyOAuth);
  }

  private async completeOAuth(request: Request): Promise<Response> {
    const { sessionId, stateSecret, code } = await parseJsonBody<CompleteOAuthPairingInput>(request);
    const digest = await sha256Hex(stateSecret);
    const record = this.pendingSession("spotify");
    const { oauth } = record;
    if (sessionId !== record.sessionId || !oauth || !hashesMatch(digest, oauth.stateHash)) {
      return jsonResponse({ error: "Invalid OAuth state" }, 403);
    }
    if (code === null) {
      // Spotify declined: consume this state, not the user's QR link.
      this.save({ ...record, oauth: undefined });
      return jsonResponse({ status: "cancelled" }, 400);
    }
    if (!isSpotifyOAuthValue(code)) {
      return jsonResponse({ error: "Invalid OAuth code" }, 400);
    }

    const { clientId, redirectUri } = oauth;
    if (record.codeChallenge !== null) {
      this.save({
        ...record,
        oauth: undefined,
        status: "authorized",
        authorizedPayload: { authorizationCode: code, clientId, redirectUri }
      });
      return jsonResponse({ status: "authorized", pkce: true });
    }

    // Only legacy sessions may exchange here. Reserve the state before network
    // I/O, then check the live record again so expiry cannot be undone.
    this.save({ ...record, oauth: { ...oauth, exchanging: true } });
    // Do not delete the session on a transport/provider failure: otherwise the
    // next watch poll sees an expired QR even if it was created seconds ago.
    // Discard the actual exception (it may include sensitive response data).
    const payload = await exchangeSpotifyCodeForToken({ env: this.env, client: oauth, code })
      .catch(() => undefined);
    const current = this.getActiveRecord();
    if (!current) {
      return jsonResponse({ status: "expired" }, 410);
    }
    if (
      current.provider !== "spotify" || current.codeChallenge !== null ||
      current.status !== "pending" || !current.oauth?.exchanging ||
      !hashesMatch(digest, current.oauth.stateHash)
    ) {
      return jsonResponse({ error: "Invalid pairing state" }, 409);
    }
    if (!payload) {
      this.save({ ...current, oauth: undefined, status: "failed" });
      return jsonResponse({ error: "Spotify token exchange failed" }, 502);
    }
    this.save({ ...current, oauth: undefined, status: "authorized", authorizedPayload: payload });
    return jsonResponse({ status: "authorized", pkce: false });
  }

  private async prepareDesktopOAuth(request: Request): Promise<Response> {
    const input = await parseJsonBody<PrepareDesktopOAuthInput>(request);
    if (!input.phoneSecret || !input.stateSecret) {
      return jsonResponse({ error: "Missing credentials" }, 401);
    }
    const [digest, stateHash] = await Promise.all([
      sha256Hex(input.phoneSecret),
      sha256Hex(input.stateSecret)
    ]);
    const record = this.pendingSession("spotify-desktop");
    if (!hashesMatch(digest, record.phoneSecretHash)) {
      return jsonResponse({ error: "Invalid phone secret" }, 403);
    }
    if (!record.codeChallenge) {
      return jsonResponse({ error: "Missing PKCE challenge" }, 400);
    }
    const existingHashes = record.oauth?.stateHashes ?? (record.oauth?.stateHash ? [record.oauth.stateHash] : []);
    const stateHashes = [...existingHashes.filter((h) => h !== stateHash), stateHash].slice(-5);
    this.save({
      ...record,
      oauth: {
        stateHash,
        stateHashes,
        clientId: SPOTIFY_DESKTOP_CLIENT_ID,
        redirectUri: SPOTIFY_DESKTOP_REDIRECT_URI
      }
    });
    return jsonResponse({
      clientId: SPOTIFY_DESKTOP_CLIENT_ID,
      redirectUri: SPOTIFY_DESKTOP_REDIRECT_URI,
      codeChallenge: record.codeChallenge
    } satisfies PreparedSpotifyOAuth);
  }

  private async completeDesktopPairing(request: Request): Promise<Response> {
    const input = await parseJsonBody<CompleteDesktopPairingInput>(request);
    if (typeof input.phoneSecret !== "string" || !input.phoneSecret) {
      return jsonResponse({ error: "Missing phone secret" }, 401);
    }
    const digest = await sha256Hex(input.phoneSecret);
    const record = this.pendingSession("spotify-desktop");
    if (!hashesMatch(digest, record.phoneSecretHash)) {
      return jsonResponse({ error: "Invalid phone secret" }, 403);
    }

    const hasCallback = typeof input.callbackUrl === "string" && input.callbackUrl.trim().length > 0;
    const hasRefresh = typeof input.refreshToken === "string" && input.refreshToken.trim().length > 0;
    if (hasCallback && hasRefresh) {
      return jsonResponse({ error: "Provide either callbackUrl or credentials, not both" }, 400);
    }

    if (hasCallback) {
      const parsed = parseDesktopCallbackInput(input.callbackUrl!);
      if (record.oauth) {
        if (!parsed.state) {
          return jsonResponse({ error: "Missing state in callback URL" }, 400);
        }
        const parsedState = parseSpotifyOAuthState(parsed.state);
        if (!parsedState || parsedState.sessionId !== record.sessionId) {
          return jsonResponse({ error: "Callback state does not match this pairing session" }, 403);
        }
        const stateDigest = await sha256Hex(parsedState.stateSecret);
        const validHashes = record.oauth.stateHashes ?? [record.oauth.stateHash];
        if (!validHashes.some((expected) => hashesMatch(stateDigest, expected))) {
          return jsonResponse({ error: "Callback state mismatch; please retry from the latest login button" }, 403);
        }
      }
      this.save({
        ...record,
        oauth: undefined,
        status: "authorized",
        authorizedPayload: {
          mode: "code",
          clientId: SPOTIFY_DESKTOP_CLIENT_ID,
          redirectUri: SPOTIFY_DESKTOP_REDIRECT_URI,
          authorizationCode: parsed.code
        }
      });
      return jsonResponse({ status: "authorized", mode: "code" });
    }

    if (hasRefresh) {
      const refreshToken = input.refreshToken!.trim();
      const dpopPrivateKeyPem = input.dpopPrivateKeyPem?.trim() ?? "";
      const clientId = input.clientId?.trim() || SPOTIFY_DESKTOP_CLIENT_ID;
      if (!isSpotifyOAuthValue(refreshToken)) {
        return jsonResponse({ error: "Invalid refreshToken" }, 400);
      }
      if (!isSpotifyOAuthValue(clientId)) {
        return jsonResponse({ error: "Invalid clientId" }, 400);
      }
      if (!isValidPemPrivateKey(dpopPrivateKeyPem)) {
        return jsonResponse({ error: "Invalid dpopPrivateKeyPem" }, 400);
      }
      this.save({
        ...record,
        oauth: undefined,
        status: "authorized",
        authorizedPayload: {
          mode: "credentials",
          clientId,
          refreshToken,
          dpopPrivateKeyPem
        }
      });
      return jsonResponse({ status: "authorized", mode: "credentials" });
    }

    return jsonResponse({ error: "Missing callbackUrl or portable credentials" }, 400);
  }

  private pendingSession(provider: PairingSessionRecord["provider"]): PairingSessionRecord {
    const record = this.getActiveRecord();
    if (!record) {
      throw new HttpError(410, "Pairing expired");
    }
    if (record.provider !== provider) {
      throw new HttpError(403, "Invalid pairing provider");
    }
    if (record.status !== "pending" || record.oauth?.exchanging) {
      throw new HttpError(409, "Pairing already claimed");
    }
    return record;
  }

  private getActiveRecord(): PairingSessionRecord | undefined {
    const record = this.state.storage.kv.get<PairingSessionRecord>(SESSION_KEY);
    if (!record) {
      return undefined;
    }
    // Do not infer a provider or protocol for untagged pre-upgrade sessions.
    if (isExpired(record.expiresAt) || !record.provider || record.codeChallenge === undefined) {
      this.state.storage.kv.delete(SESSION_KEY);
      return undefined;
    }
    return record;
  }

  private save(record: PairingSessionRecord): void {
    this.state.storage.kv.put(SESSION_KEY, record);
  }
}
