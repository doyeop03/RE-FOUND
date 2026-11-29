import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * 키 없이 프록시(NEXT_PUBLIC_GEMINI_PROXY_URL)로 호출 — 브라우저 요청에 키가 실리지 않는지 (fetch 모킹)
 */

const ok = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }] }), { status: 200 });
const LINES = JSON.stringify({ lines: [{ text: "회색 플리스 카디건", basis: "ai_observation", fact_keys: [] }] });

let mod: typeof import("@/lib/scan/gemini-reviewer");
let client: typeof import("@/lib/firebase/client");

beforeAll(async () => {
  vi.stubEnv("NEXT_PUBLIC_GEMINI_API_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_GEMINI_PROXY_URL", "https://proxy.example.workers.dev/");
  vi.stubEnv("NEXT_PUBLIC_GEMINI_MODEL", "gemini-primary");
  mod = await import("@/lib/scan/gemini-reviewer");
  client = await import("@/lib/firebase/client");
});

afterEach(() => vi.unstubAllGlobals());

describe("Gemini 프록시 모드", () => {
  it("키 없이 준비됨으로 표시된다", () => {
    expect(client.firebaseStatus()).toMatchObject({ configured: true, mode: "proxy" });
  });

  it("프록시 주소로 보내고 키 헤더를 싣지 않는다", async () => {
    const fetchMock = vi.fn(async () => ok(LINES));
    vi.stubGlobal("fetch", fetchMock);
    await new mod.GeminiImageReviewer().writeDescription({}, {});
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://proxy.example.workers.dev/models/gemini-primary:generateContent");
    expect(init.headers as Record<string, string>).not.toHaveProperty("x-goog-api-key");
  });
});
