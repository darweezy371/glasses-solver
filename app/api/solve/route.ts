export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MODEL = "claude-sonnet-4-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;

const chunkStore = new Map<string, { parts: string[]; updatedAt: number }>();

const PROMPT =
  "Solve every numbered question visible on the page or screen (Math, English, Reading, Science, History, Government, Multiple Choice).\n" +
  "1. ORIENTATION & EXPONENTS: If rotated 90 degrees, read upright. Read every digit, negative sign, fraction, and superscript exponent carefully (distinguish 2 vs 3 vs 4 using algebraic/calculus structure; never default an exponent to 2 without checking).\n" +
  "2. VERIFY: Double-check every copied number/exponent and verify your math or passage rule before writing the answer.\n" +
  "3. ALL QUESTIONS: Solve EVERY numbered question in exact numerical order (up to 10+ questions)—never skip any.\n" +
  "4. FORMAT (CONCISE WORK FIRST, FINAL ANSWERS AT BOTTOM):\n" +
  "- For 3+ questions, keep each work line ultra-short (1 line per question):\n" +
  "  1) [problem] -> [key step] = [answer]\n" +
  "- For 1–2 questions, show brief steps + 'Check: [verification]'.\n" +
  "- At the very bottom, leave a blank line and list ONLY the final answers:\n" +
  "FINAL ANSWERS:\n" +
  "1) [ANSWER]\n" +
  "2) [ANSWER]\n" +
  "Plain text only (no LaTeX backslashes, no markdown bold, no tables).";

type AnthropicResponse = {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  error?: { message?: string };
};

const fail = (error: string, status: number) => Response.json({ error }, { status });

async function solveBase64Image(raw: string, apiKey: string): Promise<Response> {
  const isPng = raw.startsWith("data:image/png");
  const mediaType = isPng ? "image/png" : "image/jpeg";
  const image = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();

  if (!image) return fail("No photo received.", 400);
  if (image.length > MAX_IMAGE_CHARS) return fail("Photo too large. Try again.", 413);

  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1500,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: mediaType,
                  data: image,
                },
              },
              {
                type: "text",
                text: PROMPT,
              },
            ],
          },
        ],
      }),
    });

    const data = (await res.json().catch(() => ({}))) as AnthropicResponse;

    if (!res.ok) {
      if (res.status === 401) return fail("API key was rejected. Check ANTHROPIC_API_KEY.", 502);
      if (res.status === 429) return fail("Rate limit reached. Wait a moment and retry.", 429);
      if (res.status === 529) return fail("Claude is busy. Try again.", 503);
      return fail(data.error?.message ?? "Claude API error (" + res.status + ").", 502);
    }

    let solution = (data.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("")
      .trim();

    if (!solution) return fail("Claude returned no answer. Retake the photo.", 502);
    if (data.stop_reason === "max_tokens") solution += "\n(answer cut off)";

    return Response.json({ solution });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return fail(timedOut ? "Claude took too long. Try again." : "Could not reach Claude.", 502);
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");

  if (!id) {
    return Response.json({ configured: Boolean(process.env.ANTHROPIC_API_KEY) });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return fail("API key missing. Set ANTHROPIC_API_KEY and redeploy.", 500);

  const accessCode = process.env.ACCESS_CODE;
  if (accessCode && request.headers.get("x-access-code") !== accessCode) {
    return fail("Invalid access code.", 401);
  }

  const idx = Number(searchParams.get("i") ?? "0");
  const total = Number(searchParams.get("n") ?? "1");
  const part = searchParams.get("d") ?? "";

  const now = Date.now();
  for (const [k, v] of chunkStore.entries()) {
    if (now - v.updatedAt > 120_000) chunkStore.delete(k);
  }

  let entry = chunkStore.get(id);
  if (!entry) {
    entry = { parts: new Array(total).fill(""), updatedAt: now };
    chunkStore.set(id, entry);
  }
  entry.parts[idx] = part;
  entry.updatedAt = now;

  if (idx < total - 1) {
    return Response.json({ ok: true, received: idx + 1, total });
  }

  const fullImage = entry.parts.join("");
  chunkStore.delete(id);
  return solveBase64Image(fullImage, apiKey);
}

export async function POST(request: Request) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return fail("API key missing. Set ANTHROPIC_API_KEY and redeploy.", 500);
  }

  const accessCode = process.env.ACCESS_CODE;
  if (accessCode && request.headers.get("x-access-code") !== accessCode) {
    return fail("Invalid access code.", 401);
  }

  let body: { image?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request body.", 400);
  }

  const raw = typeof body.image === "string" ? body.image : "";
  return solveBase64Image(raw, apiKey);
}
