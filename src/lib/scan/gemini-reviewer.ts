"use client";

import { getGenerativeModel, type ObjectSchema, type Part } from "firebase/ai";
import type { z } from "zod";
import { GEMINI_MODEL, GEMINI_PROXY_URL, getAIService, getDirectKey } from "@/lib/firebase/client";
import { ERROR_MESSAGE, ScanError, toScanError } from "./errors";
import { compareSchema, curationSchema, descriptionSchema, garmentAnalysisSchema, shotReviewSchema, storySchema } from "./gemini-schemas";
import { blobToBase64 } from "./image";
import { comparePrompt, curationPrompt, descriptionPrompt, garmentAnalysisPrompt, shotReviewPrompt, storyPrompt } from "./prompts";
import { guardDescription, guardStory, sanitizeAnalysis, sanitizeShotReview } from "./sanitize";
import { CompareSchema, CurationSchema, DescriptionSchema, GarmentAnalysisSchema, ShotReviewSchema, StorySchema } from "./schemas";
import type { AnalysisImage, ShotInput, ShotReviewer } from "./reviewer";
import type { GarmentAnalysis } from "./schemas";

/**
 * Firebase AI Logic(Gemini Developer API) 구현.
 * - responseMimeType application/json + responseSchema 로 구조화된 응답을 받는다.
 * - 응답은 zod 로 다시 검증하고, sanitize 로 규칙 위반 값을 걸러 낸다.
 * - 네트워크 · 서버 오류는 1회만 자동 재시도한다. 나머지는 ScanError 로 올려 화면에서 재시도 버튼을 보여 준다.
 */

const TIMEOUT = { review: 45_000, analysis: 120_000, small: 45_000, curation: 120_000 };

async function imagePart(blob: Blob): Promise<Part> {
  return { type: "inlineData", inlineData: { mimeType: blob.type || "image/jpeg", data: await blobToBase64(blob) } } as Part;
}

/** Firebase Schema JSON → Gemini REST responseSchema (타입 대문자, nullable:false 제거) */
function toRestSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toRestSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "nullable" && v === false) continue;
    if (k === "type" && typeof v === "string") out[k] = v.toUpperCase();
    else if (k === "enum" || k === "required") out[k] = v;
    else out[k] = toRestSchema(v);
  }
  return out;
}

/** 기본 모델이 혼잡(503) · 한도 초과(429) · 서버 오류(500)일 때 대신 쓰는 모델 (같은 키로 이미지 + 응답 스키마 동작 확인) */
const FALLBACK_MODEL = "gemini-2.5-flash";
/** 기본 모델이 혼잡하면 이 시각까지는 바로 대체 모델로 보낸다 — 사진마다 혼잡한 모델을 먼저 두드리지 않도록 */
const PRIMARY_COOLDOWN_MS = 3 * 60_000;
let primaryBusyUntil = 0;

type GeminiBody = {
  error?: { message?: string; status?: string; details?: { "@type"?: string; retryDelay?: string }[] };
  promptFeedback?: { blockReason?: string };
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
} | null;

/** Gemini API 키로 generativelanguage REST 를 직접 호출하고 응답 텍스트를 돌려준다 */
async function generateDirect(schema: ObjectSchema, parts: (string | Part)[], timeout: number, signal?: AbortSignal, temperature = 0.1): Promise<string> {
  // AbortSignal.any / AbortSignal.timeout 은 iOS 17.4 미만 · 구형 삼성 인터넷에 없어 TypeError 가 난다 → 직접 합친다
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException("signal timed out", "TimeoutError")), timeout);
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await generateDirectInner(schema, parts, temperature, ctrl.signal);
  } catch (err) {
    // 타임아웃으로 끊긴 경우 AbortError 대신 timeout 으로 분류되도록
    if (ctrl.signal.aborted && !signal?.aborted) throw new ScanError("timeout", ERROR_MESSAGE.timeout, String(err));
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function generateDirectInner(schema: ObjectSchema, parts: (string | Part)[], temperature: number, fetchSignal: AbortSignal): Promise<string> {
  const restParts = parts.map((p) =>
    typeof p === "string" ? { text: p } : { inlineData: (p as { inlineData: { mimeType: string; data: string } }).inlineData },
  );
  const requestBody = JSON.stringify({
    contents: [{ role: "user", parts: restParts }],
    generationConfig: { responseMimeType: "application/json", responseSchema: toRestSchema(JSON.parse(JSON.stringify(schema))), temperature },
  });
  // 기기에 키가 있으면 Google 로 바로, 없으면 키를 숨긴 프록시로 보낸다 (프록시가 키를 붙인다)
  const key = getDirectKey();
  const base = key ? "https://generativelanguage.googleapis.com/v1beta" : GEMINI_PROXY_URL;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers["x-goog-api-key"] = key;
  const post = (model: string) =>
    fetch(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers,
      signal: fetchSignal,
      body: requestBody,
    });
  const busy = (status: number) => status === 503 || status === 429 || status === 500;

  const canFallback = GEMINI_MODEL !== FALLBACK_MODEL;
  let model = canFallback && Date.now() < primaryBusyUntil ? FALLBACK_MODEL : GEMINI_MODEL;
  let res = await post(model);
  if (canFallback && model === GEMINI_MODEL && busy(res.status)) {
    primaryBusyUntil = Date.now() + PRIMARY_COOLDOWN_MS;
    model = FALLBACK_MODEL;
    res = await post(model);
  }

  const body = (await res.json().catch(() => null)) as GeminiBody;
  if (!res.ok) {
    const msg = body?.error?.message ?? res.statusText;
    if (/API key not valid|API_KEY_INVALID/i.test(msg)) throw new ScanError("not_configured", "Gemini API 키가 올바르지 않습니다. 스캔 화면에서 키를 다시 입력해 주세요.", msg);
    if (res.status === 403) throw new ScanError("not_configured", "Gemini API 키에 이 모델을 쓸 권한이 없습니다.", msg);
    if (res.status === 404) throw new ScanError("not_configured", `모델 ${model} 을(를) 찾을 수 없습니다. NEXT_PUBLIC_GEMINI_MODEL 을 확인해 주세요.`, msg);
    // 429 응답의 RetryInfo(예: "23s") — 이 시간만큼 기다렸다가 다시 보낸다
    const delay = body?.error?.details?.find((d) => d.retryDelay)?.retryDelay;
    const retryAfterMs = delay ? Math.ceil(parseFloat(delay) * 1000) : undefined;
    throw Object.assign(new Error(`[${res.status}] ${model}: ${msg}`), { customErrorData: { status: res.status }, retryAfterMs });
  }
  if (body?.promptFeedback?.blockReason) throw new ScanError("blocked", ERROR_MESSAGE.blocked, body.promptFeedback.blockReason);
  const cand = body?.candidates?.[0];
  if (cand?.finishReason && /SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(cand.finishReason)) throw new ScanError("blocked", ERROR_MESSAGE.blocked, cand.finishReason);
  const text = (cand?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
  if (cand?.finishReason === "MAX_TOKENS") throw new ScanError("invalid_response", ERROR_MESSAGE.invalid_response, `응답이 길이 제한에서 잘림 (${model}, MAX_TOKENS)`);
  if (!text) throw new ScanError("invalid_response", ERROR_MESSAGE.invalid_response, `빈 응답 (finishReason: ${cand?.finishReason ?? "없음"})`);
  return text;
}

async function callStructured<T>(
  schema: ObjectSchema,
  validator: z.ZodType<T>,
  parts: (string | Part)[],
  timeout: number,
  signal?: AbortSignal,
  temperature = 0.1,
): Promise<T> {
  const generate: () => Promise<string> = getDirectKey() || GEMINI_PROXY_URL
    ? () => generateDirect(schema, parts, timeout, signal, temperature)
    : (() => {
        const model = getGenerativeModel(
          getAIService(),
          {
            model: GEMINI_MODEL,
            generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature },
          },
          { timeout },
        );
        return async () => (await model.generateContent(parts, { signal, timeout })).response.text();
      })();

  /**
   * 재시도 규칙 (분석 화면에서 실패하지 않도록)
   * - 네트워크 · 서버 오류: 1.2초 뒤 다시
   * - 요청 한도(429): 서버가 알려 준 시간(없으면 15초, 최대 30초)만큼 기다렸다가 다시 — 최대 2번
   * - 응답 형식 오류 · 잘린 응답: 바로 한 번 더
   */
  const MAX_TRIES = 3;
  let lastError: ScanError | null = null;
  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    if (signal?.aborted) throw new ScanError("aborted", ERROR_MESSAGE.aborted);
    try {
      const text = await generate();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch (e) {
        throw new ScanError("invalid_response", ERROR_MESSAGE.invalid_response, String(e));
      }
      const parsed = validator.safeParse(json);
      if (!parsed.success) {
        throw new ScanError("invalid_response", ERROR_MESSAGE.invalid_response, parsed.error.message.slice(0, 400));
      }
      return parsed.data;
    } catch (err) {
      lastError = toScanError(err);
      const kind = lastError.kind;
      const wait =
        kind === "network" || kind === "server"
          ? attempt < 1 ? 1200 : null
          : kind === "rate_limited"
            ? Math.min((err as { retryAfterMs?: number }).retryAfterMs ?? 15_000, 30_000)
            : kind === "invalid_response"
              ? attempt < 1 ? 0 : null
              : null;
      console.warn(`[Gemini] 시도 ${attempt + 1}/${MAX_TRIES} 실패 · ${kind}`, lastError.detail ?? lastError.message);
      if (wait === null || attempt === MAX_TRIES - 1) throw lastError;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastError ?? new ScanError("unknown", ERROR_MESSAGE.unknown);
}

export class GeminiImageReviewer implements ShotReviewer {
  readonly model = GEMINI_MODEL;

  async reviewShot(input: ShotInput, signal?: AbortSignal) {
    const out = await callStructured(
      shotReviewSchema,
      ShotReviewSchema,
      [shotReviewPrompt(input.target, input.imageId, input.attempt), `IMAGE ${input.imageId}`, await imagePart(input.blob)],
      TIMEOUT.review,
      signal,
    );
    return sanitizeShotReview(out);
  }

  async analyzeGarment(images: AnalysisImage[], signal?: AbortSignal) {
    const parts: (string | Part)[] = [garmentAnalysisPrompt(images)];
    for (const im of images) {
      parts.push(`IMAGE ${im.id}`, await imagePart(im.blob));
    }
    const out = await callStructured(garmentAnalysisSchema, GarmentAnalysisSchema, parts, TIMEOUT.analysis, signal);
    return sanitizeAnalysis(out, images.map((i) => i.id));
  }

  /** 사진 + 분석 결과 → 아카이브 상세(Figma 05)에 들어갈 큐레이션 (프로토타입: 상품 DB 대신 Gemini 가 작성) */
  async curateGarment(images: AnalysisImage[], analysis: GarmentAnalysis, signal?: AbortSignal) {
    const today = new Date().toISOString().slice(0, 10);
    const parts: (string | Part)[] = [curationPrompt(JSON.stringify(analysis), today)];
    // 앞면 · 뒷면 · 케어라벨만 보낸다 (요청 크기를 줄이고 판단에 필요한 사진만)
    for (const im of images.filter((i) => ["front_full", "back_full", "care_label", "main_tag"].includes(i.target))) {
      parts.push(`IMAGE ${im.id}`, await imagePart(im.blob));
    }
    return callStructured(curationSchema, CurationSchema, parts, TIMEOUT.curation, signal, 0.6);
  }

  async compareWithReference(user: Blob, reference: Blob, candidateName: string, signal?: AbortSignal) {
    return callStructured(
      compareSchema,
      CompareSchema,
      [comparePrompt(candidateName), "IMAGE A (user photo)", await imagePart(user), "IMAGE B (reference)", await imagePart(reference)],
      TIMEOUT.small,
      signal,
    );
  }

  async writeDescription(facts: Record<string, unknown>, observations: Record<string, unknown>, signal?: AbortSignal) {
    const out = await callStructured(
      descriptionSchema,
      DescriptionSchema,
      [descriptionPrompt(JSON.stringify(facts), JSON.stringify(observations))],
      TIMEOUT.small,
      signal,
    );
    return guardDescription(out, facts);
  }

  async writeStory(product: Record<string, unknown>, sources: { id: string; scope: string; excerpt: string; publisher: string }[], signal?: AbortSignal) {
    if (sources.length === 0) return [];
    const out = await callStructured(storySchema, StorySchema, [storyPrompt(JSON.stringify(product), JSON.stringify(sources))], TIMEOUT.small, signal);
    return guardStory(out, sources);
  }
}
