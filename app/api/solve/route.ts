export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MODEL = "claude-sonnet-5-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;

const PROMPT =
  "You are an ultra-accurate academic and math solver for smart glasses. Your #1 priority is getting EVERY SINGLE QUESTION 100% RIGHT.\n" +
  "1. ORIENTATION & PIXEL-LEVEL READING: Check if the page is rotated 90 degrees and read it upright. Read every digit, negative sign, fraction bar, radical, and superscript exponent carefully. Distinguish 2 (curved top + flat bottom), 3 (two open curves on left, no vertical stem), and 4 (sharp angular top/crossbar + vertical stem). Never guess a blurry digit—use surrounding algebraic/calculus structure to confirm.\n" +
  "2. TWO-METHOD VERIFICATION (MANDATORY FOR EVERY QUESTION): In your private thinking, solve EVERY question using Method 1, then independently verify it using Method 2 (such as plugging the answer back into the original equation, taking the derivative of an integral, testing a numeric value for x, or re-deriving via L'Hopital/series). If Method 1 and Method 2 disagree, find the mistake and fix it before answering.\n" +
  "3. ALL QUESTIONS IN ORDER: If multiple numbered questions are visible (up to 10 or more, such as 1 through 10), solve EVERY single numbered question in exact numerical order—never skip or combine any question.\n" +
  "4. SMART GLASSES OUTPUT FORMAT (WORK FIRST, SUMMARY AT BOTTOM):\n" +
  "- First, list the concise work for each question in order:\n" +
  "  • When 3 or more questions are visible, keep each work line ultra-compact (1 short line per question):\n" +
  "    1) [exact equation] -> [key step] = [answer]\n" +
  "  • When 1–2 questions are visible, show concise step-by-step work and a 1-line check ('Check: ...').\n" +
  "- Second, after all work is finished, leave a blank line and add a clean bottom summary section with ONLY the final answers so they are effortless to read on smart glasses:\n" +
  "FINAL ANSWERS:\n" +
  "1) [FINAL ANSWER]\n" +
  "2) [FINAL ANSWER]\n" +
  "(or for 1 question: FINAL ANSWER: [FINAL ANSWER])\n" +
  "Use plain text and standard symbols only (no LaTeX backslashes, no markdown bold, no tables).";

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
        max_tokens: 2800,
        thinking: {
          type: "adaptive",
        },
        output_config: {
          effort: "medium",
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
