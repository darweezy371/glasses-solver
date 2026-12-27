export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MODEL = "claude-sonnet-4-6";
const API_URL = "https://api.anthropic.com/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000; // stays under Vercel's 4.5 MB request limit

const PROMPT =
  "Look at the image of the paper or Chromebook screen. Find the main question or math problem. " +
  "Put the direct answer (or the correct multiple-choice letter and answer) on the very first line, " +
  "followed by 2 to 4 short bullet points showing the steps or explanation. " +
  "Format for a small 600x600 smart glasses display: use plain readable text and standard symbols only, " +
  "with zero LaTeX backslashes or markdown tables. Do not use markdown bold or headings. " +
  "If the image is too blurry or cut off to read, say so on the first line and do not guess.";

type AnthropicResponse = {
  content?: { type: string; text?: string }[];
  stop_reason?: string;
  error?: { message?: string };
};

const fail = (error: string, status: number) => Response.json({ error }, { status });

/** Lets the page warn about a missing key before the first photo. Never returns the key. */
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
    return fail("Wrong access code. Open the app with ?code=YOUR_CODE.", 401);
  }

  const body = (await request.json().catch(() => null)) as { image?: unknown } | null;
  const image = body?.image;
  if (typeof image !== "string" || !image.startsWith("/9j/")) {
    return fail("No JPEG photo received.", 400);
  }
  if (image.length > MAX_IMAGE_CHARS) {
    return fail("Photo is too large.", 413);
  }

  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } },
              { type: "text", text: PROMPT },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(55_000),
    });

    const data = (await res.json().catch(() => ({}))) as AnthropicResponse;

    if (!res.ok) {
      console.error("Anthropic API error", res.status, data.error?.message);
      if (res.status === 401) return fail("API key was rejected. Check ANTHROPIC_API_KEY.", 502);
      if (res.status === 429) return fail("Rate limit reached. Wait a moment and retry.", 429);
      if (res.status === 529) return fail("Claude is busy. Try again.", 503);
      return fail(data.error?.message ?? `Claude API error (${res.status}).`, 502);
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
    console.error("Solve request failed", err);
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return fail(timedOut ? "Claude took too long. Try again." : "Could not reach Claude.", 502);
  }
}
