export function renderHomePage(): string {
  return layout({
    title: "Spotfurry Auth",
    body: `
      <main class="card">
        <p class="eyebrow">Spotfurry Auth</p>
        <h1>Spotfurry 扫码登录后端</h1>
        <p>
          这个 Worker 负责创建手表配对会话、展示手机授权页，并把 Apple Music
          或 Spotify 的登录结果安全地中转回手表。
        </p>
        <p class="hint">
          请从手表端二维码进入授权页面。这个首页不会显示任何密钥或 token。
        </p>
      </main>
    `
  });
}

export function renderSpotifyPairPage(params: {
  sessionId?: string;
  phoneSecret?: string;
  code?: string;
}): string {
  if (!params.sessionId || !params.phoneSecret) {
    return layout({
      title: "无法配对",
      body: `
        <main class="card">
          <p class="eyebrow danger">配对链接无效</p>
          <h1>缺少扫码参数</h1>
          <p>请回到 Spotfurry 手表端刷新二维码，然后重新扫码。</p>
        </main>
      `
    });
  }

  const loginHref =
    `/spotify/login?s=${encodeURIComponent(params.sessionId)}` +
    `&p=${encodeURIComponent(params.phoneSecret)}`;

  return layout({
    title: "连接 Spotify",
    body: `
      <main class="card">
        <p class="eyebrow">Spotify</p>
        <h1>连接到 Spotfurry</h1>
        <p>
          确认配对码与手表显示一致，然后用你的 Spotify Premium 账号授权。
        </p>
        <div class="code">${escapeHtml(params.code ?? "---- ----")}</div>
        <a class="button" href="${escapeHtml(loginHref)}">登录 Spotify</a>
        <p class="hint">
          仅为你自己的手表授权。完成后请回到手表查看登录结果。
        </p>
      </main>
    `
  });
}

export function renderSpotifyDesktopPairPage(params: {
  sessionId?: string;
  phoneSecret?: string;
  code?: string;
}): string {
  if (!params.sessionId || !params.phoneSecret) {
    return layout({
      title: "无法配对",
      body: `
        <main class="card">
          <p class="eyebrow danger">配对链接无效</p>
          <h1>缺少扫码参数</h1>
          <p>请回到 Spotfurry 手表端刷新二维码，然后重新扫码。</p>
        </main>
      `
    });
  }

  const loginHref =
    `/spotify/desktop/login?s=${encodeURIComponent(params.sessionId)}` +
    `&p=${encodeURIComponent(params.phoneSecret)}`;

  return layout({
    title: "Spotify PlayPlay 本机授权",
    body: `
      <main class="card">
        <p class="eyebrow">Spotify · PlayPlay v5</p>
        <h1>手表独立播放授权</h1>
        <p>
          确认配对码与手表显示一致。此模式使用 Spotify Desktop 客户端协议，存在账号受限风险，建议仅用于自用或小号。
        </p>
        <div class="code">${escapeHtml(params.code ?? "---- ----")}</div>

        <section class="panel">
          <h2>方式一：浏览器登录并粘贴回调链接</h2>
          <p class="hint">
            1. 点击下方按钮前往 Spotify 登录并同意授权。<br>
            2. 授权完成后，浏览器会跳转到 <code>http://127.0.0.1:8898/login?code=...</code> 并提示“无法访问此网站”——这是正常的。<br>
            3. 复制浏览器地址栏中的<strong>完整链接</strong>，回到本页粘贴提交即可。
          </p>
          <button id="open-spotify-auth" type="button">1. 打开 Spotify 授权页</button>
          <label class="field-label" for="callback-url">2. 粘贴完整回调 URL</label>
          <textarea id="callback-url" rows="3" placeholder="http://127.0.0.1:8898/login?code=...&amp;state=..."></textarea>
          <button id="submit-callback" type="button">提交回调链接到手表</button>
        </section>

        <details class="panel">
          <summary>方式二：直接导入桌面凭据（PortableCredentials JSON）</summary>
          <p class="hint">
            可粘贴 Flutify 或桌面端导出的 JSON（包含 <code>refresh_token</code> 与 <code>dpop_private_key_pem</code>）。
          </p>
          <textarea id="portable-json" rows="5" placeholder='{"client_id":"65b708073fc0480ea92a077233ca87bd","refresh_token":"...","dpop_private_key_pem":"-----BEGIN PRIVATE KEY-----\n..."}'></textarea>
          <button id="submit-portable" type="button" class="secondary">导入桌面凭据到手表</button>
        </details>

        <p id="status" class="status">等待操作</p>
      </main>
      <script>
        const sessionId = ${JSON.stringify(params.sessionId)};
        const phoneSecret = ${JSON.stringify(params.phoneSecret)};
        const loginHref = ${JSON.stringify(loginHref)};
        const statusNode = document.getElementById("status");
        const openAuthBtn = document.getElementById("open-spotify-auth");
        const cbInput = document.getElementById("callback-url");
        const cbBtn = document.getElementById("submit-callback");
        const jsonInput = document.getElementById("portable-json");
        const jsonBtn = document.getElementById("submit-portable");

        openAuthBtn.addEventListener("click", () => {
          const popup = window.open(loginHref, "_blank", "noopener");
          if (!popup) {
            window.location.href = loginHref;
          }
        });

        function setStatus(message, failed = false) {
          statusNode.textContent = message;
          statusNode.classList.toggle("failed", failed);
        }

        async function postComplete(payload, button) {
          button.disabled = true;
          setStatus("正在提交到手表配对会话...");
          try {
            const response = await fetch("/api/spotify/desktop/pairing/complete", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ sessionId, phoneSecret, ...payload })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
              throw new Error(data.error || "提交失败，请检查输入或刷新手表二维码");
            }
            setStatus("已提交！请回到手表查看本机授权结果。");
          } catch (error) {
            button.disabled = false;
            setStatus(error instanceof Error ? error.message : "提交失败", true);
          }
        }

        cbBtn.addEventListener("click", () => {
          const callbackUrl = cbInput.value.trim();
          if (!callbackUrl) {
            setStatus("请先粘贴完整的 http://127.0.0.1:8898/login?code=... 链接", true);
            return;
          }
          postComplete({ callbackUrl }, cbBtn);
        });

        jsonBtn.addEventListener("click", () => {
          const raw = jsonInput.value.trim();
          if (!raw) {
            setStatus("请先粘贴凭据 JSON", true);
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            setStatus("JSON 格式无效，请检查内容是否完整", true);
            return;
          }
          const refreshToken = (parsed.refresh_token || parsed.refreshToken || "").trim();
          const dpopPrivateKeyPem = (parsed.dpop_private_key_pem || parsed.dpopPrivateKeyPem || "").trim();
          const clientId = (parsed.client_id || parsed.clientId || "").trim() || undefined;
          if (!refreshToken || !dpopPrivateKeyPem) {
            setStatus("JSON 缺少 refresh_token 或 dpop_private_key_pem", true);
            return;
          }
          postComplete({ refreshToken, dpopPrivateKeyPem, clientId }, jsonBtn);
        });
      </script>
    `
  });
}

export function renderSpotifyPairResultPage(params: {
  succeeded: boolean;
  title: string;
  message: string;
}): string {
  return layout({
    title: params.title,
    body: `
      <script>history.replaceState(null, "", location.pathname);</script>
      <main class="card">
        <p class="eyebrow ${params.succeeded ? "" : "danger"}">
          ${params.succeeded ? "Spotify" : "Spotify 连接失败"}
        </p>
        <h1>${escapeHtml(params.title)}</h1>
        <p>${escapeHtml(params.message)}</p>
      </main>
    `
  });
}

export function renderAppleMusicPairPage(params: {
  sessionId?: string;
  phoneSecret?: string;
  code?: string;
}): string {
  if (!params.sessionId || !params.phoneSecret) {
    return layout({
      title: "无法配对",
      body: `
        <main class="card">
          <p class="eyebrow danger">配对链接无效</p>
          <h1>缺少扫码参数</h1>
          <p>请回到 Spotfurry 手表端刷新二维码，然后重新扫码。</p>
        </main>
      `
    });
  }

  return layout({
    title: "连接 Apple Music",
    body: `
      <main class="card">
        <p class="eyebrow">Apple Music</p>
        <h1>连接到 Spotfurry</h1>
        <p>
          确认配对码与手表显示一致，然后在手机上完成 Apple Music 授权。
        </p>
        <div class="code">${escapeHtml(params.code ?? "---- ----")}</div>
        <button id="connect-button" type="button">连接 Apple Music</button>
        <p id="status" class="status">等待操作</p>
      </main>
      <script src="https://js-cdn.music.apple.com/musickit/v1/musickit.js"></script>
      <script>
        const sessionId = ${JSON.stringify(params.sessionId)};
        const phoneSecret = ${JSON.stringify(params.phoneSecret)};
        const statusNode = document.getElementById("status");
        const connectButton = document.getElementById("connect-button");

        function setStatus(message, failed = false) {
          statusNode.textContent = message;
          statusNode.classList.toggle("failed", failed);
        }

        connectButton.addEventListener("click", async () => {
          connectButton.disabled = true;
          setStatus("正在请求 Apple Music 授权...");

          try {
            const tokenResponse = await fetch("/api/apple/developer-token");
            const tokenPayload = await tokenResponse.json();

            if (!tokenResponse.ok) {
              throw new Error(tokenPayload.error || "后端尚未配置 Apple Music developer token");
            }

            await MusicKit.configure({
              developerToken: tokenPayload.developerToken,
              app: {
                name: "Spotfurry",
                build: "0.1.0"
              }
            });

            const music = MusicKit.getInstance();
            const musicUserToken = await music.authorize();

            const completeResponse = await fetch("/api/pairing/complete", {
              method: "POST",
              headers: {
                "content-type": "application/json"
              },
              body: JSON.stringify({
                sessionId,
                phoneSecret,
                musicUserToken
              })
            });
            const completePayload = await completeResponse.json();

            if (!completeResponse.ok) {
              throw new Error(completePayload.error || "无法完成手表配对");
            }

            setStatus("登录成功，可以回到手表。");
          } catch (error) {
            connectButton.disabled = false;
            setStatus(error instanceof Error ? error.message : "登录失败", true);
          }
        });
      </script>
    `
  });
}

function layout(params: {
  title: string;
  body: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(params.title)}</title>
    <style>
      :root {
        color-scheme: dark;
        font-family: ui-rounded, "SF Pro Rounded", "MiSans", "Noto Sans CJK SC", system-ui, sans-serif;
        background: #050505;
        color: #f4f4f4;
      }

      * {
        box-sizing: border-box;
      }

      body {
        min-height: 100vh;
        margin: 0;
        display: grid;
        place-items: center;
        padding: 24px;
        background:
          radial-gradient(circle at top, rgba(105, 255, 157, 0.18), transparent 34rem),
          linear-gradient(145deg, #070707, #000);
      }

      .card {
        width: min(100%, 430px);
        border: 1px solid rgba(255, 255, 255, 0.11);
        border-radius: 30px;
        padding: 28px;
        background: rgba(17, 17, 17, 0.82);
        box-shadow: 0 24px 70px rgba(0, 0, 0, 0.42);
        backdrop-filter: blur(18px);
      }

      .eyebrow {
        width: fit-content;
        margin: 0 0 16px;
        padding: 6px 11px;
        border: 1px solid rgba(129, 255, 169, 0.32);
        border-radius: 999px;
        color: #8dffaf;
        background: rgba(129, 255, 169, 0.10);
        font-size: 13px;
        font-weight: 700;
      }

      .eyebrow.danger {
        border-color: rgba(255, 123, 123, 0.34);
        color: #ffb2b2;
        background: rgba(255, 95, 95, 0.10);
      }

      h1 {
        margin: 0;
        font-size: clamp(30px, 10vw, 46px);
        line-height: 0.98;
        letter-spacing: -0.06em;
      }

      p {
        margin: 18px 0 0;
        color: #b9b9b9;
        line-height: 1.65;
      }

      .hint {
        color: #858585;
        font-size: 14px;
      }

      .code {
        margin: 24px 0;
        padding: 18px;
        border-radius: 22px;
        background: #f5f5f5;
        color: #090909;
        font-size: clamp(28px, 12vw, 44px);
        font-weight: 850;
        letter-spacing: 0.04em;
        text-align: center;
      }

      button,
      .button {
        display: block;
        width: 100%;
        border: 0;
        border-radius: 999px;
        padding: 15px 18px;
        color: #041007;
        background: #8dffaf;
        font: inherit;
        font-weight: 850;
        cursor: pointer;
        text-align: center;
        text-decoration: none;
      }

      button:disabled {
        cursor: wait;
        opacity: 0.65;
      }

      .status {
        min-height: 1.65em;
        color: #8dffaf;
        font-weight: 700;
      }

      .status.failed {
        color: #ffb2b2;
      }

      .panel {
        margin-top: 20px;
        padding: 16px;
        border-radius: 20px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: rgba(255, 255, 255, 0.03);
      }

      .panel h2,
      .panel summary {
        margin: 0;
        font-size: 16px;
        font-weight: 700;
        color: #f4f4f4;
        cursor: pointer;
      }

      .field-label {
        display: block;
        margin: 14px 0 8px;
        font-size: 13px;
        color: #c8c8c8;
      }

      textarea {
        width: 100%;
        margin-bottom: 12px;
        padding: 12px;
        border-radius: 14px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(0, 0, 0, 0.55);
        color: #f4f4f4;
        font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
        resize: vertical;
      }

      button.secondary {
        background: rgba(255, 255, 255, 0.12);
        color: #f4f4f4;
      }

      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 0.92em;
        color: #d8ffe4;
      }
    </style>
  </head>
  <body>${params.body}</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}
