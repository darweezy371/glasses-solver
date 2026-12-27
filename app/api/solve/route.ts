export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;


const MODEL = "claude-sonnet-4-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;


const PROMPT =
  "Look closely at all questions, passages, or problems visible on the paper, board, or screen (Math, English, Reading, Science, History, or Multiple Choice). " +
  "ORIENTATION & EXPONENT RULE: First check if the page is rotated sideways (90 degrees) and read it upright. On full-page worksheet photos, tiny superscript 2 exponents often blur into 3 or 4. Whenever a tiny exponent looks ambiguous between 2 and 3 (or 4), default to 2 unless 3 or 4 is unmistakably clear—and verify using calculus structure (for example, in L'Hopital limits with 1 - cos(kx), the numerator is quadratic x^2 so the limit is a non-zero fraction, not x^3; and polynomial derivatives are typically quadratics like 6x^2 + x). " +
  "MULTI-QUESTION RULE: If multiple numbered questions are visible (such as 1 through 9), you MUST solve EVERY single numbered question in exact numerical order—do not skip or stop early on any question. " +
  "FORMAT RULE: When 3 or more questions are visible, format EACH question on just 2 lines so all answers fit cleanly on smart glasses:\n" +
  "1) [short equation/question] -> [1-line key step]\n" +
  "FINAL ANSWER: [answer]\n" +
  "When 1–2 questions are visible, show clear step-by-step work followed by 'FINAL ANSWER: [answer]'. Use plain text and standard symbols only (no LaTeX backslashes, no bold, no tables).";


type AnthropicResponse = {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  error?: { message?: string };
};


const fail = (error: string, status: number) => Response.json({ error }, { status });


export function GET() {
  return Response.json({ configured: Boolean(process.env.ANTHROPIC_API_KEY) });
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
  const isPng = raw.startsWith("data:image/png");
  const mediaType = isPng ? "image/png" : "image/jpeg";
  const image = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();


  if (!image) {
    return fail("No photo received.", 400);
  }
  if (image.length > MAX_IMAGE_CHARS) {
    return fail("Photo too large. Try again.", 413);
  }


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
        max_tokens: 3000,
        thinking: {
          type: "enabled",
          budget_tokens: 1024,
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
