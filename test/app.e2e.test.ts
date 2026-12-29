/// <reference types="node" />
import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { PairingSessionObject } from "../src/pairingSessionObject";
import { clearRateLimitBuckets } from "../src/rateLimit";
import type { Env } from "../src/types";

describe("SpotfurryAuth routes", () => {
  beforeEach(() => {
    clearRateLimitBuckets();
    // Match Workers' Web Crypto extension without loading any real credentials.
    vi.stubGlobal("crypto", {
      getRandomValues: crypto.getRandomValues.bind(crypto),
      subtle: { digest: crypto.subtle.digest.bind(crypto.subtle), timingSafeEqual }
    });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network call"); }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("completes an Apple Music pairing once without wildcard CORS", async () => {
    const env = createTestEnv({
      PUBLIC_BASE_URL: "https://auth.example.test"
    });
    const startResponse =
      await fetchApp("/api/pairing/start", env, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.10"
        }
      });

    expect(startResponse.status).toBe(200);
    expect(startResponse.headers.get("access-control-allow-origin")).toBeNull();
    expect(startResponse.headers.get("x-content-type-options")).toBe("nosniff");

    const startPayload = await readJson(startResponse);
    const sessionId = String(startPayload.sessionId);
    const watchSecret = String(startPayload.watchSecret);
    const pairUrl = new URL(String(startPayload.pairUrl));
    const phoneSecret = pairUrl.searchParams.get("p") ?? "";

    expect(pairUrl.origin).toBe("https://auth.example.test");
    expect(pairUrl.pathname).toBe("/apple-music/pair");
    expect(pairUrl.searchParams.get("s")).toBe(sessionId);
    expect(phoneSecret.length).toBeGreaterThan(30);
    expect(pairUrl.toString()).not.toContain(watchSecret);

    const pendingResponse =
      await fetchApp(`/api/pairing/status?sessionId=${sessionId}`, env, {
        headers: {
          authorization: `Bearer ${watchSecret}`
        }
      });
    expect(await readJson(pendingResponse)).toMatchObject({
      status: "pending"
    });

    const forbiddenResponse =
      await fetchApp(`/api/pairing/status?sessionId=${sessionId}`, env, {
        headers: {
          authorization: "Bearer wrong-secret"
        }
      });
    expect(forbiddenResponse.status).toBe(403);

    const completeResponse =
      await fetchApp("/api/pairing/complete", env, {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({
          sessionId,
          phoneSecret,
          musicUserToken: "music-user-token"
        })
      });
    expect(completeResponse.status).toBe(200);

    const authorizedResponse =
      await fetchApp(`/api/pairing/status?sessionId=${sessionId}`, env, {
        headers: {
          authorization: `Bearer ${watchSecret}`
        }
      });
    expect(await readJson(authorizedResponse)).toMatchObject({
      status: "authorized",
      musicUserToken: "music-user-token",
      developerTokenAvailable: false
    });

    const replayResponse =
      await fetchApp(`/api/pairing/status?sessionId=${sessionId}`, env, {
        headers: {
          authorization: `Bearer ${watchSecret}`
        }
      });
    expect(await readJson(replayResponse)).toMatchObject({
      status: "expired"
    });
  });

  it("completes Spotify OAuth pairing without returning refresh tokens", async () => {
    const env = createTestEnv({
      PUBLIC_BASE_URL: "https://auth.example.test",
      SPOTIFY_CLIENT_ID: "spotify-client-id",
      SPOTIFY_CLIENT_SECRET: "spotify-client-secret"
    });
    const startResponse =
      await fetchApp("/api/spotify/pairing/start", env, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.20"
        }
      });
    const startPayload = await readJson(startResponse);
    const sessionId = String(startPayload.sessionId);
    const watchSecret = String(startPayload.watchSecret);
    const pairUrl = new URL(String(startPayload.pairUrl));
    const phoneSecret = pairUrl.searchParams.get("p") ?? "";

    expect(pairUrl.pathname).toBe("/spotify/pair");
    expect(phoneSecret.length).toBeGreaterThan(30);

    const loginResponse =
      await fetchApp(
        `/spotify/login?s=${encodeURIComponent(sessionId)}&p=${encodeURIComponent(phoneSecret)}`,
        env
      );
    const authorizeUrl = new URL(loginResponse.headers.get("location") ?? "");
    const oauthState = authorizeUrl.searchParams.get("state") ?? "";

    expect(loginResponse.status).toBe(302);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(
      "https://accounts.spotify.com/authorize"
    );
    expect(authorizeUrl.searchParams.get("client_id")).toBe("spotify-client-id");
    expect(oauthState).toContain(".");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("https://accounts.spotify.com/api/token");
        expect(String(init?.body)).toContain("code=spotify-code");
        return new Response(
          JSON.stringify({
            access_token: "spotify-access-token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "streaming user-read-email",
            refresh_token: "must-not-leave-worker"
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        );
      })
    );

    const callbackResponse =
      await fetchApp(
        `/spotify/callback?code=spotify-code&state=${encodeURIComponent(oauthState)}`,
        env
      );
    expect(callbackResponse.status).toBe(200);
    expect(await callbackResponse.text()).toContain("Spotify 已连接");

    const statusResponse =
      await fetchApp(`/api/spotify/pairing/status?sessionId=${sessionId}`, env, {
        headers: {
          authorization: `Bearer ${watchSecret}`
        }
      });
    const statusPayload = await readJson(statusResponse);

    expect(statusPayload).toMatchObject({
      status: "authorized",
      accessToken: "spotify-access-token",
      tokenType: "Bearer",
      expiresIn: 3600,
      scope: "streaming user-read-email"
    });
    expect(statusPayload).not.toHaveProperty("refresh_token");
    expect(statusPayload).not.toHaveProperty("refreshToken");
  });

  it("sends one legacy exchange on the pinned Workers runtime without following redirects", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "watch-client", SPOTIFY_CLIENT_SECRET: "test-only" });
    const legacy = await startWatch(env, "legacy");
    const state = await loginState(legacy.loginPath, env);
    let outbound = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      // Node accepts redirect:error, but the 2026-04-24 Worker rejects it before sending.
      if (init.redirect === "error") throw new TypeError("Invalid redirect value");
      outbound++;
      expect(init.redirect).toBe("manual");
      return Response.json({ access_token: "sample-access", expires_in: 3600 });
    }));
    const callback = await fetchApp(`/spotify/callback?state=${state}&code=test-code`, env);
    const poll = await readJson(await fetchApp(legacy.statusPath, env, legacy.auth));
    expect([callback.status, poll.status, outbound]).toEqual([200, "authorized", 1]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a redirect even if its body looks like a successful token response", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "watch-client", SPOTIFY_CLIENT_SECRET: "test-only" });
    const legacy = await startWatch(env, "legacy");
    const state = await loginState(legacy.loginPath, env);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ access_token: "not-a-grant" }, {
      status: 307, headers: { location: "https://example.invalid/never-follow" }
    })));
    const callback = await fetchApp(`/spotify/callback?state=${state}&code=test-code`, env);
    expect(callback.status).toBe(502);
    const html = await callback.text();
    expect(html).toContain("L502");
    expect(html).not.toMatch(/test-code|not-a-grant|never-follow|test-only/u);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await readJson(await fetchApp(legacy.statusPath, env, legacy.auth)))
      .toEqual({ status: "failed", error: "L502" });
  });

  it("reports client and scope readiness separately without disclosing configuration", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: " ", SPOTIFY_SCOPES: "user-library-read" });
    const health = async () => readJson(await fetchApp("/api/health", env));
    expect(await health()).toMatchObject({
      spotifyWatchPkce: true, spotifyWatchPkceConfigured: false,
      spotifyOAuthConfigured: false, spotifyWatchScopesConfigured: false
    });
    const start = await fetchApp("/api/spotify/pairing/start", env, {
      method: "POST", headers: { "X-Spotfurry-PKCE": CHALLENGE }
    });
    expect(start.status).toBe(503);
    expect(await readJson(start)).not.toHaveProperty("pairUrl");

    env.SPOTIFY_CLIENT_ID = "watch-only-client";
    expect(await health()).toMatchObject({
      spotifyWatchPkceConfigured: true, spotifyOAuthConfigured: false, spotifyWatchScopesConfigured: false
    });
    const legacy = await startWatch(env, "legacy");
    expect((await fetchApp(legacy.loginPath, env)).status).toBe(503);
    env.SPOTIFY_CLIENT_SECRET = "test-only-secret";
    env.SPOTIFY_SCOPES = "playlist-read-private playlist-read-collaborative user-library-read " +
      "user-modify-playback-state user-read-playback-state extra-scope";
    const ready = await health();
    expect(ready).toMatchObject({
      spotifyWatchPkceConfigured: true, spotifyOAuthConfigured: true, spotifyWatchScopesConfigured: true
    });
    expect(JSON.stringify(ready)).not.toMatch(/watch-only-client|test-only-secret|extra-scope/u);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("negotiates watch PKCE and delivers exactly one code, never exchanging it", async () => {
    const env = createTestEnv({
      SPOTIFY_CLIENT_ID: "watch-client",
      SPOTIFY_REDIRECT_URI: "https://callback.example.test/spotify/callback"
    });
    const health = await readJson(await fetchApp("/api/health", env));
    expect(health).toMatchObject({
      spotifyWatchPkce: true, spotifyWatchPkceConfigured: true, spotifyWatchScopesConfigured: true
    });
    const watch = await startWatch(env);
    expect(watch.start.pkce).toBe(true);
    expect(watch.start.pairUrl).not.toContain(CHALLENGE);
    expect(watch.start.pairUrl).not.toContain(watch.start.watchSecret);
    const page = await fetchApp(watch.pairPath, env);
    const html = await page.text();
    expect(html).toContain(watch.loginPath.replace("&", "&amp;"));
    expect(html).not.toContain(CHALLENGE);
    expect(html).not.toContain(watch.start.watchSecret);
    expect(await readJson(await fetchApp(watch.statusPath, env, watch.auth)))
      .toEqual({ status: "pending", expiresAt: watch.start.expiresAt });

    const badLogin = await fetchApp(`${watch.loginPath}-bad`, env);
    expect(badLogin.status).toBe(403);
    expect(badLogin.headers.has("location")).toBe(false);
    expect(await badLogin.text()).not.toContain(CHALLENGE);
    const login = await fetchApp(`${watch.loginPath}&code_challenge=ignored&pkce=false`, env);
    expect(login.status).toBe(302);
    expect(login.headers.get("referrer-policy")).toBe("no-referrer");
    expect(login.headers.get("cache-control")).toBe("no-store");
    const authorize = new URL(login.headers.get("location")!);
    expect(authorize.searchParams.get("code_challenge")).toBe(CHALLENGE);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("scope")).toBe(
      "user-read-playback-state user-modify-playback-state user-library-read playlist-read-private playlist-read-collaborative"
    );
    expect(authorize.searchParams.has("code_verifier")).toBe(false);
    expect(authorize.href).not.toContain(watch.phoneSecret);
    expect(authorize.href).not.toContain(watch.start.watchSecret);
    const state = authorize.searchParams.get("state")!;
    // Pin the values used at authorization, not callback-time configuration or query parameters.
    env.SPOTIFY_CLIENT_ID = "another-client";
    env.SPOTIFY_REDIRECT_URI = "https://different.example.test/spotify/callback";
    const path = `/spotify/callback?state=${state}&code=watch-code&pkce=false&client_id=forged`;
    const callback = await fetchApp(path, env);
    expect(callback.status).toBe(200);
    const resultPage = await callback.text();
    expect(resultPage).not.toContain("watch-code");
    expect(resultPage).not.toContain(state);
    expect(resultPage).not.toContain(CHALLENGE);
    expect((await fetchApp(path, env)).status).toBe(409);
    expect((await fetchApp(watch.statusPath, env)).status).toBe(401);
    expect((await fetchApp(`${watch.statusPath}&watchSecret=${watch.start.watchSecret}`, env)).status).toBe(401);
    expect((await fetchApp(watch.statusPath, env, {
      headers: { authorization: `Bearer ${watch.phoneSecret}` }
    })).status).toBe(403);
    expect((await fetchApp(watch.statusPath, env, { ...watch.auth, method: "HEAD" })).status).toBe(405);
    expect((await fetchApp(watch.statusPath.replace("/spotify", ""), env, watch.auth)).status).toBe(403);

    const results = await Promise.all(Array.from({ length: 4 }, async () => {
      const poll = await fetchApp(watch.statusPath, env, watch.auth);
      expect(poll.headers.get("cache-control")).toBe("no-store");
      return readJson(poll);
    }));
    expect(results.filter((result) => result.status === "authorized")).toEqual([{
      status: "authorized",
      authorizationCode: "watch-code",
      clientId: "watch-client",
      redirectUri: "https://callback.example.test/spotify/callback"
    }]);
    expect(results.filter((result) => result.status === "expired")).toHaveLength(3);
    expect((await fetchApp(path, env)).status).toBe(410);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves the state usable after malformed callbacks and delivers an opaque code unchanged", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "watch-client" });
    const watch = await startWatch(env);
    const state = await loginState(watch.loginPath, env);
    const callback = `/spotify/callback?state=${state}&`;
    for (const query of [
      "code=", "code=bad%20code", "code=bad%0Acode", "code=a&code=b", "error=",
      "error=a&error=b", "code=ok&error=cancelled"
    ]) {
      expect((await fetchApp(callback + query, env)).status).toBe(400);
    }
    const code = "opaque+value/%2F=";
    const valid = callback + `code=${encodeURIComponent(code)}`;
    expect((await fetchApp(valid, env, { method: "HEAD" })).status).toBe(400);
    expect((await fetchApp(valid, env)).status).toBe(200);
    expect(await readJson(await fetchApp(watch.statusPath, env, watch.auth))).toMatchObject({
      status: "authorized", authorizationCode: code
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects malformed, duplicate, empty or cross-provider challenges without downgrading", async () => {
    const env = createTestEnv();
    const invalid = ["", " ", CHALLENGE.slice(1), `${CHALLENGE}A`, `${CHALLENGE}, ${CHALLENGE}`,
      ...["+", "/", "=", "~", ".", " "].map((char) => CHALLENGE.slice(0, 20) + char + CHALLENGE.slice(21))];
    for (const value of invalid) {
      const response = await fetchApp("/api/spotify/pairing/start", env, {
        method: "POST", headers: { "X-Spotfurry-PKCE": value }
      });
      expect(response.status).toBe(400);
      expect(await readJson(response)).toEqual({ error: "Invalid PKCE challenge" });
    }
    expect((await fetchApp("/api/pairing/start", env, {
      method: "POST", headers: { "X-Spotfurry-PKCE": CHALLENGE }
    })).status).toBe(400);
  });

  it("isolates providers, sessions, state rotations and the legacy exchange", async () => {
    const env = createTestEnv({
      SPOTIFY_CLIENT_ID: "watch-client",
      SPOTIFY_CLIENT_SECRET: "fake-secret",
      SPOTIFY_SCOPES: "user-library-read"
    });
    const watch = await startWatch(env);
    const legacy = await startWatch(env, "legacy");
    const apple = await startWatch(env, "apple");
    expect((await fetchApp(apple.loginPath, env)).status).toBe(403);
    expect((await fetchApp(apple.statusPath, env, apple.auth)).status).toBe(403);
    for (const session of [watch, legacy]) {
      const complete = await fetchApp("/api/pairing/complete", env, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: session.start.sessionId, phoneSecret: session.phoneSecret, musicUserToken: "wrong-provider"
        })
      });
      expect(complete.status).toBe(403);
    }
    const olderState = await loginState(watch.loginPath, env);
    const state = await loginState(watch.loginPath, env);
    const legacyState = await loginState(legacy.loginPath, env);
    const swappedState = `${legacy.start.sessionId}.${state.split(".")[1]}`;
    for (const invalid of [olderState, swappedState, `${state}.extra`, `${state}&state=${legacyState}`]) {
      const response = await fetchApp(`/spotify/callback?code=hidden-code&state=${invalid}`, env);
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toContain("hidden-code");
    }
    const denied = await fetchApp(`/spotify/callback?error=hidden-error&state=${state}`, env);
    expect(denied.status).toBe(400);
    expect(await denied.text()).not.toContain("hidden-error");
    expect((await fetchApp(`/spotify/callback?code=retry&state=${state}`, env)).status).toBe(403);
    const retry = await fetchApp(watch.loginPath, env);
    const authorize = new URL(retry.headers.get("location")!);
    expect(authorize.searchParams.get("scope")).toBe("user-library-read");
    expect(authorize.searchParams.get("code_challenge")).toBe(CHALLENGE);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["pkce", "legacy"] as const)("rejects expired %s callbacks before any exchange", async (mode) => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "watch-client", SPOTIFY_CLIENT_SECRET: "fake-secret" });
    const watch = await startWatch(env, mode);
    const state = await loginState(watch.loginPath, env);
    vi.spyOn(Date, "now").mockReturnValue(Number(watch.start.expiresAt));
    const callback = await fetchApp(`/spotify/callback?state=${state}&code=expired-code`, env);
    expect(callback.status).toBe(410);
    expect(await callback.text()).not.toContain("expired-code");
    expect(await readJson(await fetchApp(watch.statusPath, env, watch.auth))).toEqual({ status: "expired" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the legacy query poll and original redirect URI without adding PKCE fields", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "legacy-client", SPOTIFY_CLIENT_SECRET: "test-only" });
    const legacy = await startWatch(env, "legacy");
    expect(legacy.start).not.toHaveProperty("pkce");
    const state = await loginState(legacy.loginPath, env);
    env.SPOTIFY_REDIRECT_URI = "https://changed.example.test/spotify/callback";
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const form = new URLSearchParams(String(init.body));
      expect(form.get("redirect_uri")).toBe("https://auth.example.test/spotify/callback");
      expect(form.has("code_verifier")).toBe(false);
      return Response.json({ access_token: "legacy-only", expires_in: 3600, refresh_token: "discard" });
    }));
    expect((await fetchApp(`/spotify/callback?state=${state}&code=ok`, env)).status).toBe(200);
    const path = `${legacy.statusPath}&watchSecret=${legacy.start.watchSecret}`;
    expect(await readJson(await fetchApp(path, env))).toEqual({
      status: "authorized", accessToken: "legacy-only", tokenType: "Bearer", expiresIn: 3600, scope: ""
    });
    expect(await readJson(await fetchApp(path, env))).toEqual({ status: "expired" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not revive a pairing that expired during the legacy token exchange", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "legacy-client", SPOTIFY_CLIENT_SECRET: "test-only" });
    const legacy = await startWatch(env, "legacy");
    const state = await loginState(legacy.loginPath, env);
    vi.stubGlobal("fetch", vi.fn(async () => {
      vi.spyOn(Date, "now").mockReturnValue(legacy.start.expiresAt);
      return Response.json({ access_token: "too-late" });
    }));
    const callback = await fetchApp(`/spotify/callback?state=${state}&code=ok`, env);
    expect(callback.status).toBe(410);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await readJson(await fetchApp(legacy.statusPath, env, legacy.auth))).toEqual({ status: "expired" });
  });

  it("never recreates an expired session on a late transport failure", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "test-client", SPOTIFY_CLIENT_SECRET: "test-only" });
    const watch = await startWatch(env, "legacy");
    const state = await loginState(watch.loginPath, env);
    vi.stubGlobal("fetch", vi.fn(async () => {
      vi.spyOn(Date, "now").mockReturnValue(watch.start.expiresAt);
      throw new TypeError("sensitive transport error");
    }));
    const result = await fetchApp(`/spotify/callback?state=${state}&code=test-only`, env);
    expect(result.status).toBe(410);
    expect(await result.text()).toContain("C410");
    expect(await readJson(await fetchApp(watch.statusPath, env, watch.auth))).toEqual({ status: "expired" });
  });

  it("claims legacy state before exchange and never echoes upstream errors", async () => {
    const env = createTestEnv({ SPOTIFY_CLIENT_ID: "watch-client", SPOTIFY_CLIENT_SECRET: "fake-secret" });
    const legacy = await startWatch(env, "legacy");
    const state = await loginState(legacy.loginPath, env);
    const path = `/spotify/callback?state=${state}&code=hidden-code&pkce=true`;
    const response = deferred<Response>();
    const called = deferred<void>();
    vi.stubGlobal("fetch", vi.fn(() => { called.resolve(undefined); return response.promise; }));
    const first = fetchApp(path, env);
    await called.promise;
    expect((await fetchApp(path, env)).status).toBe(409);
    expect((await fetchApp(legacy.loginPath, env)).status).toBe(409);
    response.resolve(Response.json({ error: "hidden-error", error_description: "hidden-code fake-secret" }, { status: 400 }));
    const result = await first;
    expect(result.status).toBe(502);
    const message = await result.text();
    expect(message).toContain("L502");
    expect(message).not.toMatch(/hidden-error|hidden-code|fake-secret/u);
    expect((await fetchApp(legacy.statusPath, env)).status).toBe(401);
    for (let i = 0; i < 2; i++) {
      expect(await readJson(await fetchApp(legacy.statusPath, env, legacy.auth)))
        .toEqual({ status: "failed", error: "L502" });
    }
    expect((await fetchApp(path, env)).status).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, "now").mockReturnValue(legacy.start.expiresAt);
    expect(await readJson(await fetchApp(legacy.statusPath, env, legacy.auth))).toEqual({ status: "expired" });
  });

  it("rate limits repeated pairing session creation", async () => {
    const env = createTestEnv();

    for (let requestIndex = 0; requestIndex < 20; requestIndex += 1) {
      const response =
        await fetchApp("/api/pairing/start", env, {
          method: "POST",
          headers: {
            "cf-connecting-ip": "203.0.113.30"
          }
        });
      expect(response.status).toBe(200);
    }

    const limitedResponse =
      await fetchApp("/api/pairing/start", env, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.30"
        }
      });

    expect(limitedResponse.status).toBe(429);
    expect(limitedResponse.headers.get("retry-after")).toBeTruthy();
    expect(await readJson(limitedResponse)).toMatchObject({
      error: "Too many requests"
    });
  });

  it("supports Spotify Desktop PlayPlay pairing via pasted callback URL", async () => {
    const env = createTestEnv();
    const startResponse = await fetchApp("/api/spotify/desktop/pairing/start", env, {
      method: "POST",
      headers: { "X-Spotfurry-PKCE": CHALLENGE }
    });
    expect(startResponse.status).toBe(200);
    const start = await startResponse.json<import("../src/types").StartPairingResponse>();
    expect(start.pkce).toBe(true);
    const pair = new URL(start.pairUrl);
    expect(pair.pathname).toBe("/spotify/desktop/pair");
    const phoneSecret = pair.searchParams.get("p")!;

    const pairHtml = await (await fetchApp(pair.pathname + pair.search, env)).text();
    expect(pairHtml).toContain("PlayPlay v5");

    const loginRes = await fetchApp(`/spotify/desktop/login?s=${start.sessionId}&p=${phoneSecret}`, env);
    expect(loginRes.status).toBe(302);
    const authUrl = new URL(loginRes.headers.get("location")!);
    expect(authUrl.searchParams.get("client_id")).toBe("65b708073fc0480ea92a077233ca87bd");
    expect(authUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:8898/login");
    const state = authUrl.searchParams.get("state")!;

    const completeRes = await fetchApp("/api/spotify/desktop/pairing/complete", env, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: start.sessionId,
        phoneSecret,
        callbackUrl: `http://127.0.0.1:8898/login?code=AQD_desktop_code&state=${encodeURIComponent(state)}`
      })
    });
    expect(completeRes.status).toBe(200);

    const statusRes = await fetchApp(
      `/api/spotify/desktop/pairing/status?sessionId=${start.sessionId}`,
      env,
      { headers: { authorization: `Bearer ${start.watchSecret}` } }
    );
    expect(statusRes.status).toBe(200);
    expect(await readJson(statusRes)).toEqual({
      status: "authorized",
      mode: "code",
      clientId: "65b708073fc0480ea92a077233ca87bd",
      redirectUri: "http://127.0.0.1:8898/login",
      authorizationCode: "AQD_desktop_code"
    });
  });

  it("supports Spotify Desktop PlayPlay pairing via portable credentials import", async () => {
    const env = createTestEnv();
    const startResponse = await fetchApp("/api/spotify/desktop/pairing/start", env, {
      method: "POST",
      headers: { "X-Spotfurry-PKCE": CHALLENGE }
    });
    const start = await startResponse.json<import("../src/types").StartPairingResponse>();
    const phoneSecret = new URL(start.pairUrl).searchParams.get("p")!;
    const pem = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgtestkeydata1234567890\n-----END PRIVATE KEY-----";

    const completeRes = await fetchApp("/api/spotify/desktop/pairing/complete", env, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: start.sessionId,
        phoneSecret,
        refreshToken: "AQD_refresh_token_123",
        dpopPrivateKeyPem: pem
      })
    });
    expect(completeRes.status).toBe(200);

    const statusRes = await fetchApp(
      `/api/spotify/desktop/pairing/status?sessionId=${start.sessionId}`,
      env,
      { headers: { authorization: `Bearer ${start.watchSecret}` } }
    );
    expect(await readJson(statusRes)).toEqual({
      status: "authorized",
      mode: "credentials",
      clientId: "65b708073fc0480ea92a077233ca87bd",
      refreshToken: "AQD_refresh_token_123",
      dpopPrivateKeyPem: pem
    });
  });

  it("keeps recent desktop OAuth states valid across prefetch or repeated clicks", async () => {
    const env = createTestEnv();
    const startResponse = await fetchApp("/api/spotify/desktop/pairing/start", env, {
      method: "POST",
      headers: { "X-Spotfurry-PKCE": CHALLENGE }
    });
    const start = await startResponse.json<import("../src/types").StartPairingResponse>();
    const phoneSecret = new URL(start.pairUrl).searchParams.get("p")!;

    const firstLogin = await fetchApp(`/spotify/desktop/login?s=${start.sessionId}&p=${phoneSecret}`, env);
    expect(firstLogin.status).toBe(302);
    const firstState = new URL(firstLogin.headers.get("location")!).searchParams.get("state")!;

    // Simulate browser prefetch or user tapping the button again.
    const secondLogin = await fetchApp(`/spotify/desktop/login?s=${start.sessionId}&p=${phoneSecret}`, env);
    expect(secondLogin.status).toBe(302);

    const completeRes = await fetchApp("/api/spotify/desktop/pairing/complete", env, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: start.sessionId,
        phoneSecret,
        callbackUrl: `http://127.0.0.1:8898/login?code=AQD_first_tab_code&state=${encodeURIComponent(firstState)}`
      })
    });
    expect(completeRes.status).toBe(200);
  });
});

// Public S256 example challenge, not a credential.
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

async function startWatch(env: Env, mode: "pkce" | "legacy" | "apple" = "pkce") {
  const path = mode === "apple" ? "/api/pairing/start" : "/api/spotify/pairing/start";
  const response = await fetchApp(path, env, {
    method: "POST",
    headers: mode === "pkce" ? { "X-Spotfurry-PKCE": CHALLENGE } : {}
  });
  expect(response.status).toBe(200);
  const start = await response.json<import("../src/types").StartPairingResponse>();
  expect(start.pkce ?? false).toBe(mode === "pkce");
  const pair = new URL(start.pairUrl);
  const phoneSecret = pair.searchParams.get("p")!;
  return {
    start, phoneSecret,
    pairPath: pair.pathname + pair.search,
    loginPath: `/spotify/login?s=${start.sessionId}&p=${phoneSecret}`,
    statusPath: `/api/spotify/pairing/status?sessionId=${start.sessionId}`,
    auth: { headers: { authorization: `Bearer ${start.watchSecret}` } }
  };
}

async function loginState(path: string, env: Env): Promise<string> {
  const login = await fetchApp(path, env);
  expect(login.status).toBe(302);
  return new URL(login.headers.get("location")!).searchParams.get("state")!;
}

async function fetchApp(
  path: string,
  env: Env,
  init?: RequestInit
): Promise<Response> {
  return await app.fetch(new Request(`https://auth.example.test${path}`, init), env);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

function createTestEnv(overrides: Partial<Env> = {}): Env {
  const env = {
    ...overrides
  } as Env;
  env.PAIRING_SESSION = createPairingNamespace(env);
  return env;
}

function createPairingNamespace(env: Env): DurableObjectNamespace {
  const objects = new Map<string, PairingSessionObject>();

  return {
    idFromName(name: string): DurableObjectId {
      return name as unknown as DurableObjectId;
    },
    get(id: DurableObjectId): DurableObjectStub {
      const objectId = String(id);
      let object = objects.get(objectId);
      if (!object) {
        object =
          new PairingSessionObject(
            {
              storage: new InMemoryDurableObjectStorage()
            } as unknown as DurableObjectState,
            env
          );
        objects.set(objectId, object);
      }

      return {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          return await object.fetch(request);
        }
      } as unknown as DurableObjectStub;
    }
  } as unknown as DurableObjectNamespace;
}

class InMemoryDurableObjectStorage {
  private readonly values = new Map<string, unknown>();
  readonly kv = {
    get: (key: string) => structuredClone(this.values.get(key)),
    put: (key: string, value: unknown) => this.values.set(key, structuredClone(value)),
    delete: (key: string) => this.values.delete(key)
  };

  async deleteAll(): Promise<void> {
    this.values.clear();
  }

  async setAlarm(scheduledTime: number): Promise<void> {
    void scheduledTime;
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}
