/**
 * OpenAI-images-compatible proxy for Cloudflare Workers AI (Flux.1 Schnell).
 *
 * Exposes: POST /v1/images/generations
 * Forwards to: POST /client/v4/accounts/{CF_ACCOUNT_ID}/ai/run/{model}
 *
 * Environment variables (set as Worker secrets/vars):
 *   CF_ACCOUNT_ID  - Cloudflare account ID
 *   CF_API_TOKEN   - Cloudflare API token with Workers AI access
 *   PROXY_API_KEY  - (optional) require this Bearer token from clients
 */

const DEFAULT_MODEL = "@cf/black-forest-labs/flux-1-schnell";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function unauthorized() {
  return json({ error: { message: "Unauthorized", type: "auth_error" } }, 401);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ ok: true, service: "cloudflare-flux-image-proxy" });
    }

    if (url.pathname !== "/v1/images/generations") {
      return json({ error: { message: "Not found", type: "not_found" } }, 404);
    }
    if (request.method !== "POST") {
      return json({ error: { message: "Method not allowed", type: "method_not_allowed" } }, 405);
    }

    if (env.PROXY_API_KEY) {
      const auth = request.headers.get("authorization") || "";
      if (auth !== `Bearer ${env.PROXY_API_KEY}`) return unauthorized();
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
    }

    const prompt = body?.prompt;
    if (!prompt || typeof prompt !== "string") {
      return json({ error: { message: "`prompt` is required", type: "invalid_request_error" } }, 400);
    }

    // Accept OpenAI model name or Cloudflare model name.
    const requested = body?.model || DEFAULT_MODEL;
    const model = requested === "flux-1-schnell" ? DEFAULT_MODEL : requested;

    const cfBody = { prompt };
    // Flux.1 Schnell supports steps (max 8). Map OpenAI-style n/size where sensible.
    if (typeof body?.steps === "number") cfBody.steps = body.steps;

    const cfResp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/run/${model}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.CF_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cfBody),
      }
    );

    const cfText = await cfResp.text();
    let cfJson;
    try {
      cfJson = JSON.parse(cfText);
    } catch {
      return json({ error: { message: "Cloudflare returned non-JSON response", type: "upstream_error", detail: cfText.slice(0, 500) } }, 502);
    }

    if (!cfResp.ok || !cfJson?.success) {
      return json({
        error: {
          message: cfJson?.errors?.[0]?.message || "Cloudflare Workers AI request failed",
          type: "upstream_error",
          detail: cfJson?.errors || cfJson,
        },
      }, cfResp.status || 502);
    }

    const b64 = cfJson?.result?.image;
    if (!b64) {
      return json({ error: { message: "No image in Cloudflare response", type: "upstream_error", detail: cfJson } }, 502);
    }

    // OpenAI Images API response shape.
    return json({
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: b64, revised_prompt: null }],
    });
  },
};
