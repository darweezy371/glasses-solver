export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;


const MODEL = "claude-opus-4-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;


const PROMPT =
  "Look closely at all questions, passages, or problems visible on the paper, board, or screen (Math, English, Reading, Science, History, or Multiple Choice). " +
  "ORIENTATION & EXPONENT RULE: First check if the page is rotated sideways (90 degrees) and read it upright. On full-page worksheet photos, tiny superscript 2 exponents often blur into 3 or 4. Whenever a tiny exponent looks ambiguous between 2 and 3 (or 4), default to 2 unless 3 or 4 is unmistakably clear—and verify using calculus structure (for example, in L'Hopital limits with 1 - cos(kx), the numerator is quadratic x^2 so the limit is a non-zero fraction, not x^3; and polynomial derivatives are typically quadratics like 6x^2 + x). " +
  "MULTI-QUESTION RULE: If multiple numbered questions are visible (such as 1 through 9), you MUST solve EVERY single numbered question in exact numerical order—do not skip any question, even if one uses a different rule (such as a derivative d/dx mixed in with limits). " +
  "BREVITY RULE (to fit smart glasses): Keep each problem's explanation super concise (1–2 short lines of key steps) followed immediately by 'FINAL ANSWER: [answer]'. " +
  "Use plain readable text and standard symbols only (no LaTeX backslashes, no bold, no tables).";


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
    const upstream = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2400,
        stream: true,
        thinking: {
          type: "enabled",
          budget_tokens: 1200,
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


    if (!upstream.ok || !upstream.body) {
      const errData = await upstream.json().catch(() => ({}));
      const msg = (errData as { error?: { message?: string } }).error?.message;
      return fail(msg ?? "Claude API error (" + upstream.status + ").", 502);
    }


    const encoder = new TextEncoder();
    const decoder = new TextDecoder();


    const stream = new ReadableStream({
      async start(controller) {
        // Send an immediate space byte so Meta's WebView sees an active response right away
        controller.enqueue(encoder.encode(" "));
        const reader = upstream.body!.getReader();
        let buffer = "";


        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";


            for (const line of lines) {
              if (!line.startsWith("data: ")) continue;
              const payload = line.slice(6).trim();
              if (!payload || payload === "[DONE]") continue;
              try {
                const evt = JSON.parse(payload) as {
                  type?: string;
                  delta?: { type?: string; text?: string };
                };
                if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta" && evt.delta.text) {
                  controller.enqueue(encoder.encode(evt.delta.text));
                }
              } catch {
                // ignore non-JSON keepalive lines
              }
            }
          }
        } finally {
          controller.close();
        }
      },
    });


    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return fail(timedOut ? "Claude took too long. Try again." : "Could not reach Claude.", 502);
  }
}
