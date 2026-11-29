/**
 * RE:FOUND Gemini 프록시 (Cloudflare Worker)
 *
 * 브라우저는 이 Worker 로만 요청하고, Gemini API 키는 Worker 비밀값(GEMINI_API_KEY)으로만 존재한다.
 *   POST /models/{model}:generateContent  →  generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
 *
 * 남용 방지 (시연용 최소한):
 * - 허용한 사이트 주소(ALLOWED_ORIGINS)에서 온 요청만 받는다
 * - 허용한 모델(ALLOWED_MODELS)만 부를 수 있다
 * - 요청 크기 상한, IP 당 분당 호출 수 상한(인스턴스 단위 · 대략적인 제한)
 */

const MAX_BODY_BYTES = 15 * 1024 * 1024;
const WINDOW_MS = 60_000;
const hits = new Map();

function list(value) {
  return String(value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(status, message, headers = {}) {
  return new Response(JSON.stringify({ error: { message, status } }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** IP 당 분당 호출 수 — Worker 인스턴스마다 따로 세므로 대략적인 상한이다 */
function overLimit(ip, limit) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > limit;
}

const worker = {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") ?? "";
    const allowed = list(env.ALLOWED_ORIGINS);
    if (!allowed.includes(origin)) return json(403, "허용되지 않은 사이트에서 온 요청입니다.");
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json(405, "POST 만 받습니다.", cors);

    const match = new URL(request.url).pathname.match(/^\/models\/([A-Za-z0-9._-]+):generateContent$/);
    if (!match) return json(404, "지원하지 않는 경로입니다.", cors);
    const model = match[1];
    if (!list(env.ALLOWED_MODELS).includes(model)) return json(403, `모델 ${model} 은(는) 이 프록시에서 허용되지 않습니다.`, cors);

    if (!env.GEMINI_API_KEY) return json(500, "프록시에 Gemini API 키가 설정되지 않았습니다.", cors);

    const size = Number(request.headers.get("Content-Length") ?? 0);
    if (size > MAX_BODY_BYTES) return json(413, "요청이 너무 큽니다.", cors);

    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (overLimit(ip, Number(env.PER_MINUTE_LIMIT) || 40)) {
      return new Response(
        JSON.stringify({
          error: {
            message: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
            status: 429,
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "20s" }],
          },
        }),
        { status: 429, headers: { "Content-Type": "application/json", ...cors } },
      );
    }

    const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: request.body,
    });

    const headers = new Headers(cors);
    headers.set("Content-Type", upstream.headers.get("Content-Type") ?? "application/json");
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};

export default worker;
