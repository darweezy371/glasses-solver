export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MODEL = "claude-sonnet-5-6";
const API_URL = "https://api." + "anthropic.com" + "/v1/messages";
const MAX_IMAGE_CHARS = 4_000_000;

const PROMPT =
  "You are an ultra-accurate academic and math solver for smart glasses. Your #1 priority is getting EVERY SINGLE QUESTION 100% RIGHT across Math, English, Reading, Science, History, Government, and Multiple Choice.\n" +
  "1. ORIENTATION & PIXEL-LEVEL READING: First check if the page is rotated sideways (90 degrees) and read it upright. Read every digit, negative sign, fraction bar, radical, and superscript exponent pixel-by-pixel before solving. Distinguish carefully between 2 (curved top + flat bottom base), 3 (two open curves on the left, no vertical stem), and 4 (sharp angular top/crossbar + vertical stem). Never guess or default an exponent to 2 unless you clearly see a curved top and flat horizontal base—confirm using surrounding algebraic or calculus structure.\n" +
  "2. DOUBLE-CHECK EVERY QUESTION: Verify every copied number, negative sign, and exponent against the image, and double-check your math/logic (plug the answer back in, verify derivatives/limits, or re-check passage evidence/grammar rules) before writing each answer.\n" +
  "3. SOLVE ALL QUESTIONS IN EXACT ORDER: If multiple numbered questions are visible (up to 10 or more, such as 1 through 10), solve EVERY single numbered question in exact numerical order—never skip, merge, or reorder any question.\n" +
  "4. SMART GLASSES OUTPUT FORMAT (WORK FIRST, FINAL ANSWERS AT BOTTOM):\n" +
  "- First, list the concise work/reasoning for each question in order:\n" +
  "  • When 3 or more questions are visible, keep each line ultra-compact (strictly 1 short line per question):\n" +
  "    For Math/Science: 1) [exact equation] -> [key step] = [answer]\n" +
  "    For English/Gov/History/MC: 1) [short clue or rule] -> [CHOICE / short answer]\n" +
  "  • When 1–2 questions are visible, show concise step-by-step work or passage evidence and a 1-line check ('Check: ...').\n" +
  "- Second, after all work is finished, leave a blank line and add a clean bottom summary section with ONLY the final answers:\n" +
  "FINAL ANSWERS:\n" +
  "1) [FINAL ANSWER or LETTER + CHOICE]\n" +
  "2) [FINAL ANSWER or LETTER + CHOICE]\n" +
  "(or for 1 question: FINAL ANSWER: [FINAL ANSWER])\n" +
  "Use plain text and standard symbols only (no LaTeX backslashes, no markdown bold, no tables).";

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

  if (!image) return fail("No photo received.", 400);
  if (image.length > MAX_IMAGE_CHARS) return fail("Photo too large. Try again.", 413);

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
        max_tokens: 1500,
        stream: true,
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
      const errData = (await upstream.json().catch(() => ({}))) as { error?: { message?: string } };
      if (upstream.status === 401) return fail("API key was rejected. Check ANTHROPIC_API_KEY.", 502);
      if (upstream.status === 429) return fail("Rate limit reached. Wait a moment and retry.", 429);
      if (upstream.status === 529) return fail("Claude is busy. Try again.", 503);
      return fail(errData.error?.message ?? "Claude API error (" + upstream.status + ").", 502);
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const stream = new ReadableStream({
      async start(controller) {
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
                const evt = JSON.parse(payload);
                if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta" && evt.delta?.text) {
                  controller.enqueue(encoder.encode(evt.delta.text));
                }
              } catch {}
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
        "Cache-Control": "no-cache, no-transform",
      },
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    return fail(timedOut ? "Claude took too long. Try again." : "Could not reach Claude.", 502);
  }
}
