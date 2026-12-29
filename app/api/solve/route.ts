export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MODEL = "claude-sonnet-4-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;

const PROMPT =
  "Solve every numbered question visible on the page or screen (Math, English, Book/Literature Quizzes, Reading, Science, History, Economics, Government, Multiple Choice, or Quick Writes).\n" +
  "1. ORIENTATION & EXPONENTS: If rotated 90 degrees, read upright. Inspect every digit, negative sign, fraction, and superscript exponent carefully (distinguish 1 vs 2 vs 3 vs 4 using calculus structure—for example, in trig limits with cos(x) - 1 or 1 - cos(x), check carefully whether the denominator is x or x^2; never guess an exponent without verifying).\n" +
  "2. DOUBLE-CHECK YOUR WORK: Before writing your final response, verify every copied number/exponent, passage detail, or book plot/character fact, re-evaluate your steps, and confirm the final answer matches the question.\n" +
  "3. ALL QUESTIONS: Solve EVERY numbered question in exact numerical order (up to 10+ questions) without skipping any.\n" +
  "4. BOOK MULTIPLE CHOICE & QUIZZES: For multiple-choice questions (including novel/book comprehension even without a printed excerpt), include BOTH the option letter and exact choice text (e.g., '1) B - [exact answer text]').\n" +
  "5. QUICK WRITES / SHORT RESPONSES: If the page asks for a written paragraph, short answer, or quick write, write a clear, natural, human-sounding response that directly answers every part of the prompt in the requested length (or 4–6 concise sentences if unspecified) under FINAL ANSWERS:.\n" +
  "6. REQUIRED LAYOUT (WORK ON TOP, FINAL ANSWERS AT BOTTOM):\n" +
  "WORK:\n" +
  "1) [problem or question] -> [key step or text evidence] = [answer]\n" +
  "2) [problem or question] -> [key step or text evidence] = [answer]\n" +
  "\n" +
  "FINAL ANSWERS:\n" +
  "1) [ANSWER]\n" +
  "2) [ANSWER]\n" +
  "Use plain text only (no LaTeX backslashes, no markdown bold **, no tables).";

type AnthropicResponse = {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  error?: { message?: string };
};

const fail = (error: string, status: number) => Response.json({ error }, { status });

async function solveBase64Image(raw: string, apiKey: string): Promise<Response> {
  const isPng = raw.startsWith("data:image/png");
  const mediaType = isPng ? "image/png" : "image/jpeg";
  const image = raw
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "")
    .replace(/\s+/g, "")
    .trim();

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
        max_tokens: 4500,
        thinking: {
          type: "enabled",
          budget_tokens: 2500,
        },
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

  let headerPayload = "";
  for (let i = 0; i < 32; i++) {
    const part = request.headers.get(`x-c${i}`);
    if (!part) break;
    headerPayload += part;
  }

  const d = headerPayload || searchParams.get("d");

  if (!d) {
    return Response.json({ configured: Boolean(process.env.ANTHROPIC_API_KEY) });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return fail("API key missing. Set ANTHROPIC_API_KEY and redeploy.", 500);

  const accessCode = process.env.ACCESS_CODE;
  if (accessCode && request.headers.get("x-access-code") !== accessCode) {
    return fail("Invalid access code.", 401);
  }

  return solveBase64Image(d, apiKey);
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
