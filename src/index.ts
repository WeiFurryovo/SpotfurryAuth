import { Hono } from "hono";
import {
  getDeveloperTokenSource,
  getAppleDeveloperToken,
  hasDeveloperTokenSource
} from "./appleDeveloperToken";
import {
  HttpError,
  htmlResponse,
  jsonResponse,
  parseJsonBody,
  readBearerToken
} from "./http";
import {
  createPairingSession,
  createPairUrl,
  type PairingProvider,
  POLL_AFTER_MS,
  resolvePublicBaseUrl
} from "./pairing";
import { PairingSessionObject } from "./pairingSessionObject";
import { rateLimitResponse } from "./rateLimit";
import { randomBase64Url } from "./crypto";
import {
  createSpotifyAuthorizeUrl,
  createSpotifyDesktopAuthorizeUrl,
  createSpotifyOAuthState,
  getSpotifyScopes,
  hasSpotifyOAuthConfig,
  hasSpotifyWatchClient,
  isSpotifyChallenge,
  isSpotifyOAuthValue,
  parseSpotifyOAuthState,
  SPOTIFY_DEFAULT_SCOPES
} from "./spotify";
import {
  renderAppleMusicPairPage,
  renderHomePage,
  renderSpotifyDesktopPairPage,
  renderSpotifyPairPage,
  renderSpotifyPairResultPage
} from "./html";
import type {
  CompleteDesktopPairingInput,
  CompleteOAuthPairingInput,
  CompletePairingInput,
  Env,
  PrepareDesktopOAuthInput,
  PreparedSpotifyOAuth,
  PrepareOAuthPairingInput,
  StartPairingResponse,
  StartSessionInput
} from "./types";

export { PairingSessionObject };

const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", async (context, next) => {
  const limitedResponse = rateLimitResponse(context.req.raw);
  if (limitedResponse) {
    return limitedResponse;
  }

  await next();
});

app.get("/", () => htmlResponse(renderHomePage()));

app.get("/apple-music/pair", (context) => {
  return htmlResponse(
    renderAppleMusicPairPage({
      sessionId: context.req.query("s"),
      phoneSecret: context.req.query("p"),
      code: context.req.query("code")
    })
  );
});

app.get("/spotify/pair", (context) => {
  return htmlResponse(
    renderSpotifyPairPage({
      sessionId: context.req.query("s"),
      phoneSecret: context.req.query("p"),
      code: context.req.query("code")
    })
  );
});

app.get("/spotify/desktop/pair", (context) => {
  return htmlResponse(
    renderSpotifyDesktopPairPage({
      sessionId: context.req.query("s"),
      phoneSecret: context.req.query("p"),
      code: context.req.query("code")
    })
  );
});

app.get("/spotify/desktop/login", async (context) => {
  const sessionId = context.req.query("s") ?? "";
  const phoneSecret = context.req.query("p") ?? "";
  if (context.req.method !== "GET" || !sessionId || !phoneSecret) {
    return spotifyResult("无法连接 Spotify", "配对链接无效，请刷新手表二维码后重试。", false, 400);
  }

  const stateSecret = randomBase64Url(32);
  const objectResponse = await pairingObject(context.env, sessionId).fetch(
    "https://pairing-session/desktop/prepare",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        phoneSecret,
        stateSecret
      } satisfies PrepareDesktopOAuthInput)
    }
  );
  if (!objectResponse.ok) {
    return spotifyResult(
      "无法连接 Spotify",
      "无法准备 Desktop 授权，请回到手表刷新二维码后重试。",
      false,
      objectResponse.status
    );
  }

  const prepared = await objectResponse.json<PreparedSpotifyOAuth>();
  if (!prepared.codeChallenge) {
    return spotifyResult("无法连接 Spotify", "缺少 PKCE 校验参数，请刷新二维码后重试。", false, 500);
  }
  const authorizeUrl = createSpotifyDesktopAuthorizeUrl({
    codeChallenge: prepared.codeChallenge,
    state: createSpotifyOAuthState(sessionId, stateSecret)
  });
  return htmlResponse("", { status: 302, headers: { location: authorizeUrl } });
});

app.get("/spotify/login", async (context) => {
  const sessionId = context.req.query("s") ?? "";
  const phoneSecret = context.req.query("p") ?? "";
  if (context.req.method !== "GET" || !sessionId || !phoneSecret) {
    return spotifyResult("无法连接 Spotify", "配对链接无效，请刷新二维码后重试。", false, 400);
  }

  const stateSecret = randomBase64Url(32);
  const objectResponse = await pairingObject(context.env, sessionId).fetch(
    "https://pairing-session/oauth/prepare",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        phoneSecret,
        stateSecret,
        publicBaseUrl: resolvePublicBaseUrl(context.env.PUBLIC_BASE_URL, context.req.raw)
      } satisfies PrepareOAuthPairingInput)
    }
  );
  if (!objectResponse.ok) {
    return spotifyResult(
      "无法连接 Spotify",
      "无法准备授权，请回到手表刷新二维码后重试。",
      false,
      objectResponse.status
    );
  }

  const authorizeUrl = createSpotifyAuthorizeUrl({
    env: context.env,
    prepared: await objectResponse.json<PreparedSpotifyOAuth>(),
    state: createSpotifyOAuthState(sessionId, stateSecret)
  });
  return htmlResponse("", { status: 302, headers: { location: authorizeUrl } });
});

app.get("/spotify/callback", async (context) => {
  const query = new URL(context.req.url).searchParams;
  const state = parseSpotifyOAuthState(query.get("state") ?? "");
  const code = query.get("code");
  const declined = query.has("error");
  const validResult = declined ?
    code === null && query.getAll("error").length === 1 && Boolean(query.get("error")?.trim()) :
    query.getAll("code").length === 1 && isSpotifyOAuthValue(code);
  if (context.req.method !== "GET" || !state || query.getAll("state").length !== 1 || !validResult) {
    return spotifyResult("Spotify 回调无效", "请回到手表刷新二维码后重试。", false, 400);
  }

  // The DO alone knows the session's mode. Validate state and claim it there
  // before permitting a legacy token exchange or storing a watch-bound code.
  const objectResponse = await pairingObject(context.env, state.sessionId).fetch(
    "https://pairing-session/oauth/complete",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...state, code } satisfies CompleteOAuthPairingInput)
    }
  );
  if (!objectResponse.ok) {
    // Show only stable diagnostic labels, never OAuth parameters or response bodies.
    const status = objectResponse.status;
    if (declined && status === 400) {
      return spotifyResult("Spotify 授权已取消", "如需登录，请重新扫码。", false, status);
    }
    const message = status === 502 ?
      "L502 · 旧版登录换取令牌失败，并非二维码超时。请用支持 PKCE 的手表版本重新扫码。" :
      status === 403 ? "C403 · 登录请求不匹配。请关闭旧页面，仅在最新扫码页点击一次登录。" :
      status === 409 ? "C409 · 本次请求已在处理或已提交，请先查看手表，不要重复登录。" :
      status === 410 ? "C410 · 本次配对已过期或已领取，请先查看手表的登录状态。" :
      "C500 · 配对服务未能处理本次请求，请稍后重试。";
    return spotifyResult("Spotify 授权未完成", message, false, status);
  }

  const { pkce } = await objectResponse.json<{ pkce: boolean }>();
  return spotifyResult(
    pkce ? "Spotify 授权已提交" : "Spotify 已连接",
    pkce ? "请回到手表完成登录。" : "登录成功，可以回到手表继续播放。",
    true
  );
});

app.get("/api/health", (context) => {
  // Report configured capabilities, not a user's grant or the configured values.
  const scopes = new Set(getSpotifyScopes(context.env));
  return jsonResponse({
    ok: true,
    appleDeveloperTokenConfigured: hasDeveloperTokenSource(context.env),
    developerTokenSource: getDeveloperTokenSource(context.env) ?? "missing",
    spotifyOAuthConfigured: hasSpotifyOAuthConfig(context.env),
    spotifyWatchPkce: true,
    spotifyWatchPkceConfigured: hasSpotifyWatchClient(context.env),
    spotifyWatchScopesConfigured: SPOTIFY_DEFAULT_SCOPES.every((scope) => scopes.has(scope)),
    spotifyDesktopPlayPlay: true
  });
});

app.get("/api/apple/developer-token", async (context) => {
  if (!hasDeveloperTokenSource(context.env)) {
    return jsonResponse(
      {
        error: "Apple Music developer token source is not configured"
      },
      503
    );
  }

  return jsonResponse(await getAppleDeveloperToken(context.env));
});

app.post("/api/pairing/start", async (context) => {
  return await startPairing(context.env, context.req.raw, "apple-music");
});

app.post("/api/spotify/pairing/start", async (context) => {
  return await startPairing(context.env, context.req.raw, "spotify");
});

app.post("/api/spotify/desktop/pairing/start", async (context) => {
  return await startPairing(context.env, context.req.raw, "spotify-desktop");
});

app.post("/api/spotify/desktop/pairing/complete", async (context) => {
  const input = await parseJsonBody<CompleteDesktopPairingInput>(context.req.raw);
  const sessionId = input.sessionId?.trim();
  if (!sessionId) {
    return jsonResponse({ error: "Missing sessionId" }, 400);
  }
  return await pairingObject(context.env, sessionId).fetch(
    "https://pairing-session/desktop/complete",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    }
  );
});

app.get("/api/spotify/pairing/status", async (context) => {
  return await fetchPairingStatus(context.env, context.req.raw, "spotify");
});

app.get("/api/spotify/desktop/pairing/status", async (context) => {
  return await fetchPairingStatus(context.env, context.req.raw, "spotify-desktop");
});

app.get("/api/pairing/status", async (context) => {
  return await fetchPairingStatus(context.env, context.req.raw, "apple-music");
});

async function startPairing(
  env: Env,
  request: Request,
  provider: PairingProvider
): Promise<Response> {
  const codeChallenge = request.headers.get("X-Spotfurry-PKCE");
  if (provider === "spotify-desktop" && !isSpotifyChallenge(codeChallenge)) {
    return jsonResponse({ error: "Desktop pairing requires a valid PKCE challenge" }, 400);
  }
  if (
    codeChallenge !== null &&
    ((provider !== "spotify" && provider !== "spotify-desktop") || !isSpotifyChallenge(codeChallenge))
  ) {
    return jsonResponse({ error: "Invalid PKCE challenge" }, 400);
  }
  if (provider === "spotify" && codeChallenge !== null && !hasSpotifyWatchClient(env)) {
    return jsonResponse({ error: "Spotify OAuth unavailable" }, 503);
  }

  const session = createPairingSession();
  const pairUrl = createPairUrl(resolvePublicBaseUrl(env.PUBLIC_BASE_URL, request), session, provider);
  const objectResponse = await pairingObject(env, session.sessionId).fetch(
    "https://pairing-session/start",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...session, provider, codeChallenge } satisfies StartSessionInput)
    }
  );
  if (!objectResponse.ok) {
    return objectResponse;
  }
  const { pkce } = await objectResponse.json<{ pkce: boolean }>();
  if (pkce !== (codeChallenge !== null)) {
    return jsonResponse({ error: "Pairing mode unavailable" }, 503);
  }

  const response: StartPairingResponse = {
    sessionId: session.sessionId,
    watchSecret: session.watchSecret,
    code: session.code,
    pairUrl,
    expiresAt: session.expiresAt,
    pollAfterMs: POLL_AFTER_MS,
    ...(pkce ? { pkce } : {})
  };
  return jsonResponse(response);
}

app.post("/api/pairing/complete", async (context) => {
  const input = await parseJsonBody<CompletePairingInput>(context.req.raw);
  const sessionId = input.sessionId?.trim();

  if (!sessionId) {
    return jsonResponse({ error: "Missing sessionId" }, 400);
  }

  return await pairingObject(context.env, sessionId).fetch(
    "https://pairing-session/complete",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    }
  );
});

app.notFound(() => jsonResponse({ error: "Not found" }, 404));

app.onError((error) => {
  return jsonResponse({ error: "Request failed" }, error instanceof HttpError ? error.status : 500);
});

function pairingObject(env: Env, sessionId: string): DurableObjectStub {
  return env.PAIRING_SESSION.get(env.PAIRING_SESSION.idFromName(sessionId));
}

async function fetchPairingStatus(
  env: Env,
  request: Request,
  provider: PairingProvider
): Promise<Response> {
  // Hono also routes HEAD to GET. It must never consume a successful poll.
  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const query = new URL(request.url).searchParams;
  const sessionId = query.get("sessionId");
  if (!sessionId) {
    return jsonResponse({ error: "Missing sessionId" }, 400);
  }
  const bearer = readBearerToken(request);
  const watchSecret = bearer ?? query.get("watchSecret");
  if (!watchSecret) {
    return jsonResponse({ error: "Missing watch secret" }, 401);
  }

  const objectResponse = await pairingObject(env, sessionId).fetch(
    "https://pairing-session/status",
    {
      headers: {
        authorization: `Bearer ${watchSecret}`,
        "x-pairing-auth": bearer ? "bearer" : "legacy-query",
        "x-pairing-provider": provider
      }
    }
  );
  if (!objectResponse.ok || provider === "spotify" || provider === "spotify-desktop") {
    return objectResponse;
  }
  const payload = await objectResponse.json<Record<string, unknown>>();
  if (payload.status !== "authorized") {
    return jsonResponse(payload);
  }
  const developerToken = hasDeveloperTokenSource(env) ?
    await getAppleDeveloperToken(env) : { developerTokenAvailable: false };
  return jsonResponse({ ...payload, ...developerToken });
}

function spotifyResult(
  title: string,
  message: string,
  succeeded: boolean,
  status: number = 200
): Response {
  return htmlResponse(
    renderSpotifyPairResultPage({ succeeded, title, message }),
    status
  );
}

export default app;
