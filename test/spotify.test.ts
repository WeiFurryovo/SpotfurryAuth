import { describe, expect, it } from "vitest";
import {
  createSpotifyAuthorizeUrl,
  createSpotifyDesktopAuthorizeUrl,
  createSpotifyOAuthState,
  getSpotifyScopes,
  parseDesktopCallbackInput,
  parseSpotifyOAuthState,
  resolveSpotifyRedirectUri,
  SPOTIFY_DESKTOP_CLIENT_ID,
  SPOTIFY_DESKTOP_REDIRECT_URI,
  toSpotifyAuthorizedPayload
} from "../src/spotify";

describe("Spotify OAuth helpers", () => {
  it("defaults to watch scopes and respects explicit overrides verbatim", () => {
    const defaults = [
      "user-read-playback-state",
      "user-modify-playback-state",
      "user-library-read",
      "playlist-read-private",
      "playlist-read-collaborative"
    ];
    expect(getSpotifyScopes({})).toEqual(defaults);
    expect(getSpotifyScopes({ SPOTIFY_SCOPES: " " })).toEqual(defaults);
    expect(getSpotifyScopes({ SPOTIFY_SCOPES: " streaming  user-read-email " }))
      .toEqual(["streaming", "user-read-email"]);
  });

  it("creates and parses OAuth state without embedding the phone secret", () => {
    const sessionId = "a".repeat(24);
    const stateSecret = "b".repeat(43);
    const state = createSpotifyOAuthState(sessionId, stateSecret);

    expect(state).toBe(`${sessionId}.${stateSecret}`);
    expect(state).not.toContain("phone-secret");
    expect(parseSpotifyOAuthState(state)).toEqual({ sessionId, stateSecret });
    expect(parseSpotifyOAuthState("bad-state")).toBeUndefined();
    expect(parseSpotifyOAuthState(`${state}.extra`)).toBeUndefined();
    expect(parseSpotifyOAuthState(` ${state}`)).toBeUndefined();
  });

  it("builds the legacy Spotify authorize URL without PKCE", () => {
    const url = new URL(
      createSpotifyAuthorizeUrl({
        env: {},
        prepared: {
          clientId: "client-id",
          redirectUri: "https://auth.example.com/spotify/callback",
          codeChallenge: null
        },
        state: "session.state"
      })
    );

    expect(url.origin + url.pathname).toBe("https://accounts.spotify.com/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://auth.example.com/spotify/callback"
    );
    expect(url.searchParams.has("code_challenge")).toBe(false);
    expect(url.searchParams.has("code_challenge_method")).toBe(false);
    expect(url.searchParams.get("scope")).toBe(getSpotifyScopes({}).join(" "));
    expect(url.searchParams.get("state")).toBe("session.state");
  });

  it("prefers a configured Spotify redirect URI", () => {
    expect(
      resolveSpotifyRedirectUri(
        { SPOTIFY_REDIRECT_URI: "https://auth.example.com/callback" },
        "https://worker.example.dev"
      )
    ).toBe("https://auth.example.com/callback");
  });

  it("normalizes the token response and strips refresh tokens", () => {
    const payload = toSpotifyAuthorizedPayload({
      access_token: " access-token ",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "streaming user-read-email",
      refresh_token: "do-not-return-this"
    });

    expect(payload).toEqual({
      accessToken: "access-token",
      tokenType: "Bearer",
      expiresIn: 3600,
      scope: "streaming user-read-email"
    });
    expect(payload).not.toHaveProperty("refresh_token");
    expect(payload).not.toHaveProperty("refreshToken");
  });

  it("builds desktop authorize URL and validates pasted 127.0.0.1 callback URL", () => {
    const challenge = "a".repeat(43);
    const authUrl = new URL(
      createSpotifyDesktopAuthorizeUrl({
        codeChallenge: challenge,
        state: "session.state"
      })
    );
    expect(authUrl.searchParams.get("client_id")).toBe(SPOTIFY_DESKTOP_CLIENT_ID);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(SPOTIFY_DESKTOP_REDIRECT_URI);
    expect(authUrl.searchParams.get("code_challenge")).toBe(challenge);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    expect(
      parseDesktopCallbackInput(
        "http://127.0.0.1:8898/login?code=AQD_valid_code&state=abc.def"
      )
    ).toEqual({ code: "AQD_valid_code", state: "abc.def" });

    expect(() =>
      parseDesktopCallbackInput("https://evil.example/login?code=123")
    ).toThrow();
    expect(() =>
      parseDesktopCallbackInput("http://127.0.0.1:8898/login?code=123#frag")
    ).toThrow();
  });
});
