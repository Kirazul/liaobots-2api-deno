/**
 * =================================================================================
 * Project: liaobots-2api (Deno Server)
 * Version: 5.1.0
 * Date: 2025-12-04
 * 
 * Features:
 * - OpenAI-compatible API proxy for LiaoBots
 * - Infinite mode: Always requests fresh AuthCode for each request
 * - Streaming support for chat completions
 * - Web UI dashboard for testing
 * =================================================================================
 */

const CONFIG = {
  PROJECT_NAME: "liaobots-2api",
  VERSION: "5.1.0",
  PORT: parseInt(Deno.env.get("PORT") || "8000"),
  API_MASTER_KEY: Deno.env.get("API_MASTER_KEY") || "1",

  // Upstream endpoints
  ORIGIN: "https://liaobots.work",
  API_USER: "https://liaobots.work/api/user",
  API_CHAT: "https://liaobots.work/api/chat",
  
  // Seed cookie from HAR (can be overridden via env)
  HAR_COOKIE: Deno.env.get("LIAOBOTS_COOKIE") || "gkp2=cbbabc2c794fa14aea643469a4841c83.6a9fe6bece85f04e4fae9491792b64ec7359974ea5bfdb1d635393ac1862921b",
  
  // Browser fingerprint headers
  HEADERS: {
    "authority": "liaobots.work",
    "accept": "*/*",
    "accept-language": "zh-CN,zh;q=0.9",
    "content-type": "application/json",
    "origin": "https://liaobots.work",
    "referer": "https://liaobots.work/",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    "sec-ch-ua": '"Chromium";v="142", "Google Chrome";v="142", "Not_A Brand";v="99"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
    "priority": "u=1, i"
  },

  DEFAULT_MODEL: "gpt-4o",
  MODELS: [
    "gemini-3-pro-preview",
    "gpt-4o",
    "gpt-4o-mini",
    "gpt-4-turbo"
  ]
};

// --- Logger ---
interface LogEntry {
  time: string;
  step: string;
  content: string;
}

class DebugLogger {
  logs: LogEntry[] = [];
  
  log(step: string, data: unknown): void {
    const time = new Date().toISOString().split('T')[1].slice(0, -1);
    let content = "";
    try {
      content = typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data);
    } catch {
      content = `[Cannot serialize]: ${String(data)}`;
    }
    if (content.length > 3000) content = content.substring(0, 3000) + "...(truncated)";
    this.logs.push({ time, step, content });
  }
  
  getLogs(): LogEntry[] {
    return this.logs;
  }
}

// --- CORS ---
function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Max-Age': '86400'
  };
}

function handleCors(): Response {
  return new Response(null, { status: 204, headers: corsHeaders() });
}


// --- Infinite Mode: Always get fresh token ---
async function getFreshToken(logger: DebugLogger, seedCookie: string): Promise<string | null> {
  logger.log("Auth-Init", `Getting fresh identity. Seed cookie: ${seedCookie.substring(0, 15)}...`);
  
  try {
    const res = await fetch(CONFIG.API_USER, {
      method: "POST",
      headers: { ...CONFIG.HEADERS, "Cookie": seedCookie },
      body: JSON.stringify({ "authcode": "", "recommendUrl": "https://liaobots.work/" })
    });

    const contentType = res.headers.get("content-type");
    const text = await res.text();

    if (!res.ok || (contentType && contentType.includes("text/html")) || text.trim().startsWith("<")) {
      logger.log("Auth-Blocked", `Request blocked (Status: ${res.status}). Cookie may be expired. Preview: ${text.substring(0, 100)}`);
      throw new Error("WAF blocked / captcha required");
    }

    const data = JSON.parse(text);
    if (data.authCode) {
      logger.log("Auth-Success", {
        msg: "Successfully obtained fresh credentials (Infinite Mode)",
        newAuthCode: data.authCode,
        balance: data.amount,
        isNew: true
      });
      return data.authCode;
    } else {
      throw new Error("Response JSON missing authCode");
    }
  } catch (e) {
    logger.log("Auth-Fail", `Failed to get fresh credentials: ${(e as Error).message}`);
    return null; 
  }
}

// --- API Handler ---
interface RequestContext {
  apiKey: string;
  seedCookie: string;
}

async function handleApi(request: Request, ctx: RequestContext): Promise<Response> {
  const url = new URL(request.url);
  const auth = request.headers.get('Authorization');
  
  if (ctx.apiKey !== "1" && (!auth || auth.split(' ')[1] !== ctx.apiKey)) {
    return new Response(JSON.stringify({ 
      error: { message: "Unauthorized - Invalid API Key", type: "auth_error", code: 401 }
    }), { status: 401, headers: { ...corsHeaders(), "Content-Type": "application/json" } });
  }

  if (url.pathname === '/v1/models') {
    const modelsData = CONFIG.MODELS.map(id => ({
      id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "liaobots",
      permission: [{
        id: `modelperm-${id}`, object: "model_permission", created: Math.floor(Date.now() / 1000),
        allow_create_engine: false, allow_sampling: true, allow_logprobs: true,
        allow_search_indices: false, allow_view: true, allow_fine_tuning: false,
        organization: "*", group: null, is_blocking: false
      }],
      root: id, parent: null
    }));
    return new Response(JSON.stringify({ object: "list", data: modelsData }), { 
      status: 200, headers: { ...corsHeaders(), "Content-Type": "application/json" } 
    });
  }

  if (url.pathname === '/v1/chat/completions') {
    return handleChat(request, ctx);
  }

  return new Response(JSON.stringify({ error: "Method not supported" }), { 
    status: 404, headers: { ...corsHeaders(), "Content-Type": "application/json" } 
  });
}


async function handleChat(request: Request, ctx: RequestContext): Promise<Response> {
  const logger = new DebugLogger();
  const requestId = crypto.randomUUID();

  try {
    const body = await request.json();
    const isWebUI = body.is_web_ui === true;
    const model = body.model || CONFIG.DEFAULT_MODEL;
    
    logger.log("1. Request started", { model, stream: body.stream !== false, isWebUI });

    // Infinite mode: Always get fresh token
    const authCode = await getFreshToken(logger, ctx.seedCookie);
    
    if (!authCode) {
      throw new Error("Failed to get fresh credentials. Please update LIAOBOTS_COOKIE.");
    }

    const messages = body.messages || [];
    
    const modelConfig: Record<string, { id: string; name: string; provider: string; context: number }> = {
      "gemini-3-pro-preview": { id: "gemini-3-pro-preview", name: "Gemini-3-Pro-Preview", provider: "Google", context: 1000 },
      "gpt-4o": { id: "gpt-4o", name: "GPT-4o", provider: "OpenAI", context: 128000 },
      "claude-3-5-sonnet": { id: "claude-3-5-sonnet", name: "Claude-3.5-Sonnet", provider: "Anthropic", context: 200000 },
      "gpt-4o-mini": { id: "gpt-4o-mini", name: "GPT-4o-Mini", provider: "OpenAI", context: 128000 },
      "o1-preview": { id: "o1-preview", name: "O1-Preview", provider: "OpenAI", context: 128000 },
      "o1-mini": { id: "o1-mini", name: "O1-Mini", provider: "OpenAI", context: 128000 },
      "gpt-4-turbo": { id: "gpt-4-turbo", name: "GPT-4-Turbo", provider: "OpenAI", context: 128000 },
      "claude-3-opus": { id: "claude-3-opus", name: "Claude-3-Opus", provider: "Anthropic", context: 200000 }
    };
    
    const config = modelConfig[model] || { id: model, name: model, provider: "Unknown", context: 10000 };

    const payload = {
      "conversationId": crypto.randomUUID(),
      "models": [{
        "CreatedAt": new Date().toISOString(),
        "context": config.context,
        "modelId": config.id,
        "name": config.name,
        "provider": config.provider,
        "inputOrigin": 0, "inputPricing": 0, "outputOrigin": 0, "outputPricing": 0,
        "supportFiles": "jpg,jpeg,png,webp,wav,aac,mp3,ogg"
      }],
      "search": "false",
      "messages": messages.map((m: { role: string; content: string }) => ({ role: m.role, content: m.content })),
      "key": "",
      "prompt": "You are {{model}}, a large language model trained by {{provider}}. Follow user instructions carefully.",
      "prompt_id": ""
    };

    logger.log("2. Sending chat request", { url: CONFIG.API_CHAT, usingToken: authCode.substring(0, 8) + "..." });

    const upstreamRes = await fetch(CONFIG.API_CHAT, {
      method: "POST",
      headers: { ...CONFIG.HEADERS, "x-auth-code": authCode, "Cookie": ctx.seedCookie },
      body: JSON.stringify(payload)
    });

    logger.log("3. Upstream response", { status: upstreamRes.status });

    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text();
      throw new Error(`Upstream error ${upstreamRes.status}: ${errText.substring(0, 200)}`);
    }

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    (async () => {
      try {
        if (isWebUI) {
          await writer.write(encoder.encode(`data: ${JSON.stringify({ debug: logger.getLogs(), auth_status: "FRESH (Infinite Mode)" })}\n\n`));
        }

        const reader = upstreamRes.body!.getReader();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const dataStr = line.slice(6).trim();
              if (!dataStr || dataStr === '[DONE]') continue;
              try {
                const data = JSON.parse(dataStr);
                if (data.content) {
                  const chunk = {
                    id: requestId, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
                    choices: [{ index: 0, delta: { content: data.content }, finish_reason: null }]
                  };
                  await writer.write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                }
              } catch { /* ignore */ }
            }
          }
        }
        
        await writer.write(encoder.encode(`data: ${JSON.stringify({
          id: requestId, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        })}\n\n`));
        await writer.write(encoder.encode('data: [DONE]\n\n'));
      } catch (e) {
        await writer.write(encoder.encode(`data: ${JSON.stringify({
          id: requestId, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
          choices: [{ index: 0, delta: { content: `\n\n[Stream error: ${(e as Error).message}]` }, finish_reason: "error" }]
        })}\n\n`));
      } finally {
        await writer.close();
      }
    })();

    return new Response(readable, {
      headers: { ...corsHeaders(), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' }
    });

  } catch (e) {
    return new Response(JSON.stringify({
      error: { message: (e as Error).message, type: "internal_error", logs: logger.getLogs() }
    }), { status: 500, headers: { ...corsHeaders(), "Content-Type": "application/json" } });
  }
}


// --- Web UI ---
function handleWebUI(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>LiaoBots 2API Dashboard (v5.1 Deno)</title>
    <style>
        :root { --bg: #0f172a; --panel: #1e293b; --text: #e2e8f0; --accent: #38bdf8; --border: #334155; --code: #0f172a; --success: #4ade80; --error: #f87171; }
        body { margin: 0; font-family: 'Segoe UI', sans-serif; background: var(--bg); color: var(--text); height: 100vh; display: flex; }
        .container { display: flex; width: 100%; height: 100%; }
        .sidebar { width: 340px; background: var(--panel); border-right: 1px solid var(--border); padding: 20px; display: flex; flex-direction: column; gap: 15px; overflow-y: auto; }
        .main { flex: 1; display: flex; flex-direction: column; padding: 20px; gap: 20px; }
        h1 { margin: 0; font-size: 18px; color: var(--accent); display: flex; align-items: center; gap: 10px; }
        .badge { font-size: 10px; background: var(--accent); color: #000; padding: 2px 6px; border-radius: 4px; }
        .card { background: rgba(0,0,0,0.2); padding: 12px; border-radius: 8px; border: 1px solid var(--border); }
        .label { font-size: 12px; color: #94a3b8; margin-bottom: 5px; display: block; font-weight: 600; }
        input, select, textarea { width: 100%; background: var(--code); border: 1px solid var(--border); color: var(--text); padding: 8px; border-radius: 4px; box-sizing: border-box; font-family: monospace; font-size: 12px; }
        button { width: 100%; background: var(--accent); color: #000; border: none; padding: 10px; border-radius: 4px; cursor: pointer; font-weight: bold; }
        button:disabled { background: #475569; cursor: not-allowed; }
        .chat-box { flex: 1; background: var(--code); border: 1px solid var(--border); border-radius: 8px; padding: 15px; overflow-y: auto; font-family: monospace; white-space: pre-wrap; font-size: 13px; }
        .log-panel { height: 200px; background: #000; border: 1px solid var(--border); border-radius: 8px; padding: 10px; overflow-y: auto; font-family: monospace; font-size: 11px; }
        .log-entry { margin-bottom: 4px; border-bottom: 1px solid #222; padding-bottom: 4px; }
        .log-time { color: #64748b; margin-right: 8px; }
        .log-step { color: var(--accent); font-weight: bold; margin-right: 8px; }
        .log-content { color: #94a3b8; word-break: break-all; }
        .msg-user { color: var(--accent); margin-top: 15px; font-weight: bold; }
        .msg-ai { color: #a5f3fc; margin-top: 5px; }
        .status-indicator { display: flex; align-items: center; gap: 5px; font-size: 12px; margin-top: 5px; }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; }
        .dot.active { background: var(--success); box-shadow: 0 0 5px var(--success); }
        .dot.error { background: var(--error); box-shadow: 0 0 5px var(--error); }
    </style>
</head>
<body>
    <div class="container">
        <div class="sidebar">
            <h1>LiaoBots 2API <span class="badge">v5.1 Deno</span></h1>
            <div class="card">
                <span class="label">API Endpoint (copy to client)</span>
                <input type="text" id="apiUrl" readonly onclick="this.select()">
                <div style="font-size: 10px; color: #64748b; margin-top: 5px;">Compatible with Cherry Studio, NextChat, OneAPI, etc.</div>
            </div>
            <div class="card">
                <span class="label">Auth Status (Infinite Mode)</span>
                <div class="status-indicator">
                    <div id="statusDot" class="dot"></div>
                    <span id="statusText">Waiting for request...</span>
                </div>
                <div style="font-size: 10px; color: #64748b; margin-top: 5px;">Always uses fresh AuthCode for each request.</div>
            </div>
            <div class="card">
                <span class="label">API Key</span>
                <input type="password" id="apiKey" value="${CONFIG.API_MASTER_KEY}">
            </div>
            <div class="card">
                <span class="label">Model</span>
                <select id="model">${CONFIG.MODELS.map(m => `<option value="${m}">${m}</option>`).join('')}</select>
            </div>
            <div class="card">
                <span class="label">Prompt</span>
                <textarea id="prompt" rows="4">Hello, please introduce yourself.</textarea>
            </div>
            <button id="sendBtn" onclick="sendRequest()">🚀 Send Request</button>
            <div class="card" style="font-size: 11px; color: #64748b;">
                <p>⚠️ <strong>Maintenance:</strong></p>
                <p>If you see "Auth-Blocked" errors, update the <code>LIAOBOTS_COOKIE</code> environment variable.</p>
            </div>
        </div>
        <div class="main">
            <div class="chat-box" id="chatBox">
                <div style="color: #64748b; text-align: center; margin-top: 50px;">LiaoBots proxy ready (Deno).<br>Infinite mode activated.<br><br>Copy the API endpoint to your client.</div>
            </div>
            <div class="log-panel" id="logPanel">
                <div class="log-entry"><span class="log-content">System initialized.</span></div>
            </div>
        </div>
    </div>
    <script>
        window.onload = () => document.getElementById('apiUrl').value = window.location.origin + "/v1";
        function log(step, content) {
            const panel = document.getElementById('logPanel');
            const div = document.createElement('div');
            div.className = 'log-entry';
            div.innerHTML = '<span class="log-time">[' + new Date().toLocaleTimeString() + ']</span><span class="log-step">' + step + '</span><span class="log-content">' + content + '</span>';
            panel.appendChild(div);
            panel.scrollTop = panel.scrollHeight;
        }
        function updateStatus(type) {
            const dot = document.getElementById('statusDot'), text = document.getElementById('statusText');
            dot.className = 'dot';
            if (type === 'FRESH') { dot.classList.add('active'); text.innerText = "Fresh credentials obtained"; text.style.color = "var(--success)"; }
            else if (type === 'ERROR') { dot.classList.add('error'); text.innerText = "Failed to get credentials"; text.style.color = "var(--error)"; }
            else { text.innerText = "Waiting for request..."; text.style.color = "#64748b"; }
        }
        async function sendRequest() {
            const prompt = document.getElementById('prompt').value, model = document.getElementById('model').value;
            const apiKey = document.getElementById('apiKey').value, chatBox = document.getElementById('chatBox'), btn = document.getElementById('sendBtn');
            if (!prompt) return alert("Please enter a prompt");
            btn.disabled = true; btn.innerText = "Requesting...";
            if (chatBox.innerText.includes("ready")) chatBox.innerHTML = "";
            document.getElementById('logPanel').innerHTML = "";
            chatBox.innerHTML += '<div class="msg-user">User: ' + prompt + '</div>';
            const aiMsgDiv = document.createElement('div'); aiMsgDiv.className = 'msg-ai'; aiMsgDiv.innerText = "AI: "; chatBox.appendChild(aiMsgDiv);
            try {
                const response = await fetch('/v1/chat/completions', {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
                    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], stream: true, is_web_ui: true })
                });
                if (!response.ok) { const err = await response.json(); log("Error", JSON.stringify(err)); if (err.error?.logs) err.error.logs.forEach(l => log(l.step, l.content)); updateStatus('ERROR'); throw new Error(err.error?.message || "Request failed"); }
                const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = "";
                while (true) {
                    const { done, value } = await reader.read(); if (done) break;
                    buffer += decoder.decode(value, { stream: true }); const lines = buffer.split('\\n'); buffer = lines.pop();
                    for (const line of lines) {
                        if (line.startsWith('data: ')) {
                            const dataStr = line.slice(6); if (dataStr === '[DONE]') continue;
                            try {
                                const data = JSON.parse(dataStr);
                                if (data.debug) { data.debug.forEach(l => log(l.step, l.content)); if (data.auth_status) updateStatus(data.auth_status.includes("FRESH") ? 'FRESH' : 'ERROR'); continue; }
                                if (data.choices?.[0]?.delta?.content) { aiMsgDiv.innerText += data.choices[0].delta.content; chatBox.scrollTop = chatBox.scrollHeight; }
                            } catch {}
                        }
                    }
                }
            } catch (e) { aiMsgDiv.innerText += '\\n[Error: ' + e.message + ']'; aiMsgDiv.style.color = "var(--error)"; }
            finally { btn.disabled = false; btn.innerText = "🚀 Send Request"; }
        }
    </script>
</body>
</html>`;
  return new Response(html, { headers: { "content-type": "text/html;charset=UTF-8" } });
}

// --- Main Server ---
async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return handleCors();

  const ctx: RequestContext = { apiKey: CONFIG.API_MASTER_KEY, seedCookie: CONFIG.HAR_COOKIE };

  if (url.pathname === '/' || url.pathname === '/index.html') return handleWebUI();
  if (url.pathname.startsWith('/v1/')) return handleApi(request, ctx);

  return new Response(JSON.stringify({ error: "Not Found" }), { 
    status: 404, headers: { ...corsHeaders(), "Content-Type": "application/json" }
  });
}

console.log(`🚀 LiaoBots 2API (Deno) v${CONFIG.VERSION} starting on port ${CONFIG.PORT}`);
Deno.serve({ port: CONFIG.PORT }, handler);
