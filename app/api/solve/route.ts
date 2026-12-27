export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;


const MODEL = "claude-opus-4-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;


const PROMPT =
  "Look closely at the question, passage, or problem on the paper, board, or screen (this could be Math, English, Reading Comprehension, Grammar, Science, History, or Multiple Choice). " +
  "1) Transcribe the exact question, key passage lines, or equation you see so nothing is misread—pay close attention to exponents (2 vs 3), signs, and answer choices (A, B, C, D). " +
  "2) Solve or analyze it carefully step by step: for Math/Science, verify all calculations; for English/Reading/History, cite the specific evidence or grammar rule from the text. " +
  "3) End with 'FINAL ANSWER: [letter and/or exact answer]' clearly labeled. " +
  "Format for a small 600x600 smart glasses display: use plain readable text and standard symbols only, " +
  "with zero LaTeX backslashes or markdown tables. Do not use markdown bold or headings. " +
  "If the image is too blurry or cut off to read, say so on the first line and do not guess.";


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
        max_tokens: 6000,
        thinking: {
          type: "enabled",
          budget_tokens: 4096,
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
