const FALLBACK_MODELS = [
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-helium",
  "gemini-3.1-flash-lite",
  "gemini-4-hydrogen",
];

export default {
  async fetch(request) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    };

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method === "GET") return new Response("Gemini Vercel Proxy OK", { status: 200, headers: cors });
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: cors });

    try {
      const apiKey = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      if (!apiKey) {
        return new Response(JSON.stringify({ error: { message: "Missing API Key" } }), {
          status: 401,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }

      const body = await request.json();
      const primaryModel = (body.model || "gemini-3.6-flash").trim();
      const modelsToTry = [primaryModel, ...FALLBACK_MODELS.filter((m) => m !== primaryModel)];
      const isStream = Boolean(body.stream);

      const systemParts = [];
      const contents = [];
      for (const msg of body.messages || []) {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content.map((p) => p.text || "").join("")
              : "";
        if (!text) continue;
        if (msg.role === "system") {
          systemParts.push({ text });
        } else {
          const role = msg.role === "assistant" ? "model" : "user";
          if (contents.length && contents[contents.length - 1].role === role) {
            contents[contents.length - 1].parts[0].text += "\n\n" + text;
          } else {
            contents.push({ role, parts: [{ text }] });
          }
        }
      }
      if (!contents.length) contents.push({ role: "user", parts: [{ text: "Hello" }] });
      if (contents[contents.length - 1].role === "model") {
        contents.push({ role: "user", parts: [{ text: "(Tiếp tục)" }] });
      }

      const action = isStream ? "streamGenerateContent?alt=sse" : "generateContent";
      let gRes = null;
      let usedModel = primaryModel;

      for (const m of modelsToTry) {
        const payload = {
          contents,
          safetySettings: [
            { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
          ],
          generationConfig: {},
        };
        if (systemParts.length) payload.systemInstruction = { parts: systemParts };
        if (typeof body.max_tokens === "number" && body.max_tokens > 0) {
          payload.generationConfig.maxOutputTokens = body.max_tokens;
        }
        if (!m.includes("2.5")) {
          payload.generationConfig.thinkingConfig = { thinkingLevel: "low" };
        }
        if (!Object.keys(payload.generationConfig).length) delete payload.generationConfig;

        gRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:${action}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify(payload),
          }
        );
        usedModel = m;
        if (gRes.ok || gRes.status !== 503) break;
      }

      if (!gRes.ok) {
        const errText = await gRes.text();
        return new Response(JSON.stringify({ error: { message: `Google (${gRes.status}): ${errText}` } }), {
          status: gRes.status,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }

      if (!isStream) {
        const gData = await gRes.json();
        const text =
          gData?.candidates?.[0]?.content?.parts
            ?.filter((p) => !p.thought && p.text)
            ?.map((p) => p.text)
            ?.join("") || "";
        return new Response(
          JSON.stringify({
            id: "chatcmpl-gemini",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: usedModel,
            choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { ...cors, "Content-Type": "application/json" } }
        );
      }

      const stream = new ReadableStream({
        async start(controller) {
          const reader = gRes.body.getReader();
          const encoder = new TextEncoder();
          const decoder = new TextDecoder();
          let buffer = "";
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";
              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;
                const jsonStr = trimmed.slice(5).trim();
                if (!jsonStr || jsonStr === "[DONE]") continue;
                try {
                  const parsed = JSON.parse(jsonStr);
                  const text =
                    parsed?.candidates?.[0]?.content?.parts
                      ?.filter((p) => !p.thought && p.text)
                      ?.map((p) => p.text)
                      ?.join("") || "";
                  if (text) {
                    const chunk = {
                      id: "chatcmpl-gemini",
                      object: "chat.completion.chunk",
                      created: Math.floor(Date.now() / 1000),
                      model: usedModel,
                      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
                    };
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                  }
                } catch {}
              }
            }
            const endChunk = {
              id: "chatcmpl-gemini",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: usedModel,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(endChunk)}\n\n`));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          } catch {} finally {
            try { controller.close(); } catch {}
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: { message: err.message || "Proxy Error" } }), {
        status: 500,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }
  },
};
