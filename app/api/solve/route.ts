export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;


const MODEL = "claude-opus-4-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;


const PROMPT =
  "Look closely at all questions, passages, or problems visible on the paper, board, or screen (Math, English, Reading, Science, History, or Multiple Choice). " +
  "MULTI-QUESTION RULE: If multiple numbered questions are visible (such as 1 through 9), you MUST solve EVERY single numbered question in exact numerical order—do not skip any question, even if one uses a different rule (such as a derivative d/dx mixed in with limits). " +
  "CRITICAL EXPONENT RULE: On screen or paper photos, glare often washes out the flat bottom stroke of a superscript 2 so it looks like a 3. Look closely at whether the bottom has a flat horizontal bar (2) or a curved bottom loop (3), and verify against any multiple-choice options if visible. " +
  "For each question: 1) Briefly state the problem number and equation/question. 2) Show concise step-by-step work. 3) State 'FINAL ANSWER: [answer]'. " +
  "Keep formatting clean for a small 600x600 smart glasses display using plain readable text and standard symbols only (no LaTeX backslashes, no bold, no tables).";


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
        max_tokens: 4000,
        thinking: {
          type: "enabled",
          budget_tokens: 1800,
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
