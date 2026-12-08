const GEMINI = ["gemini-3.8-flash","gemini-3.6-flash","gemini-3.5-flash-lite","gemini-3.1-flash-lite","gemini-2.5-flash","gemini-3.5-flash","gemini-3.7-flash","gemini-2.5-pro","gemini-2.5-flash-lite","gemini-3.1-flash"];
const OPENROUTER = ["google/gemma-4-31b-it:free","google/gemma-4-26b-a4b-it:free","qwen/qwen3.8-27b:free","nvidia/nemotron-nano-12b-v2-vl:free","openrouter/free"];
const KEYS = { history: "jimmy_memory", note: "jimmy_extra_memory", prompt: "jimmy_system_prompt", gemini: "jimmy_models", openrouter: "jimmy_openrouter_models" };
const cooldown = new Map();

async function redis(env, ...cmd) {
  const r = await fetch(env.UPSTASH_URL, { method: "POST", headers: { Authorization: `Bearer ${env.UPSTASH_TOKEN}` }, body: JSON.stringify(cmd) });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error("Memory database error");
  return d.result;
}
const parse = (s, f) => { try { return JSON.parse(s) ?? f; } catch { return f; } };
const list = (s, f) => {
  if (!s) return f;
  const p = parse(s, s.split(/[,\n]+/));
  const out = [].concat(p).map(m => String(m).trim().replace(/^models\//, "")).filter(Boolean);
  return out.length ? out : f;
};

async function post(url, headers, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error?.message || `HTTP ${r.status}`);
  return d;
}

async function ask(env, system, contents) {
  const tries = [];
  const gm = list(await redis(env, "GET", KEYS.gemini), GEMINI);
  [env.GEMINI_API_KEY_1, env.GEMINI_API_KEY_2].filter(Boolean).forEach((key, i) => gm.forEach(model => tries.push({
    tag: `${model} (Gemini key ${i + 1})`,
    run: async () => {
      const d = await post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { "x-goog-api-key": key },
        { contents, systemInstruction: { parts: [{ text: system }] }, generationConfig: { maxOutputTokens: 2048, temperature: 0.7 } });
      return (d.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("");
    }
  })));
  if (env.OPENROUTER_API_KEY) list(await redis(env, "GET", KEYS.openrouter), OPENROUTER).forEach(model => tries.push({
    tag: `${model} (OpenRouter)`,
    run: async () => {
      const messages = [{ role: "system", content: system }, ...contents.map(c => {
        const text = c.parts.map(p => p.text || "").join("");
        const imgs = c.parts.filter(p => p.inlineData).map(p => ({ type: "image_url", image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` } }));
        return { role: c.role === "model" ? "assistant" : "user", content: imgs.length ? [{ type: "text", text }, ...imgs] : text };
      })];
      const d = await post("https://openrouter.ai/api/v1/chat/completions", { Authorization: `Bearer ${env.OPENROUTER_API_KEY}` }, { model, messages, max_tokens: 2048, temperature: 0.7 });
      return d.choices?.[0]?.message?.content || "";
    }
  }));
  let usable = tries.filter(t => !(cooldown.get(t.tag) > Date.now()));
  if (!usable.length) usable = tries;
  for (const t of usable) {
    try {
      const text = (await t.run()).trim();
      if (text) return { reply: text, model: t.tag };
    } catch (e) { console.log(t.tag, e.message); }
    cooldown.set(t.tag, Date.now() + 300000);
  }
  throw new Error("All AI models failed. Try again in a few minutes.");
}

export default {
  async fetch(req, env) {
    const cors = { "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN, "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, POST" };
    const json = (data, status = 200) => Response.json(data, { status, headers: cors });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    try {
      if (!env.SITE_PASSWORD) return json({ error: "SITE_PASSWORD is not set on the Worker." }, 500);
      const ip = req.headers.get("CF-Connecting-IP") || "?";
      const failKey = `jimmy_web_fail:${ip}`;
      if (Number(await redis(env, "GET", failKey)) >= 5) return json({ error: "Too many wrong passwords. Wait 15 minutes." }, 429);
      if (req.headers.get("Authorization") !== `Bearer ${encodeURIComponent(env.SITE_PASSWORD)}`) {
        await redis(env, "INCR", failKey);
        await redis(env, "EXPIRE", failKey, 900);
        return json({ error: "Wrong password." }, 401);
      }
      const path = new URL(req.url).pathname;
      const history = parse(await redis(env, "GET", KEYS.history), []);
      if (req.method === "GET" && path === "/state") {
        const [note, prompt, gemini, openrouter] = await redis(env, "MGET", KEYS.note, KEYS.prompt, KEYS.gemini, KEYS.openrouter);
        return json({ history, note: note || "", prompt: prompt || "", gemini: list(gemini, GEMINI).join("\n"), openrouter: list(openrouter, OPENROUTER).join("\n") });
      }
      if (req.method !== "POST") return json({ error: "Not found" }, 404);
      const body = await req.json();
      if (path === "/save" && Object.hasOwn(KEYS, body.field) && body.field !== "history") {
        await redis(env, "SET", KEYS[body.field], String(body.value).slice(0, 100000));
        return json({ ok: true });
      }
      if (path === "/wipe") { await redis(env, "DEL", KEYS.history); return json({ ok: true }); }
      if (path === "/chat") {
        const rate = `jimmy_web_rate:${ip}`;
        const n = await redis(env, "INCR", rate);
        if (n === 1) await redis(env, "EXPIRE", rate, 60);
        if (n > 8) return json({ error: "Slow down: 8 messages per minute." }, 429);
        const text = String(body.text || "").trim();
        const images = (body.images || []).slice(0, 3);
        if (!text && !images.length) return json({ error: "Type a message first." }, 400);
        const system = await redis(env, "GET", KEYS.prompt);
        if (!system) return json({ error: "Add your system prompt in Settings first." }, 400);
        const note = await redis(env, "GET", KEYS.note);
        const contents = note ? [{ role: "user", parts: [{ text: `[Context/Memory Note]: ${note}` }] }, { role: "model", parts: [{ text: "Understood. I will use this as context." }] }] : [];
        history.forEach(m => contents.push({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
        contents.push({ role: "user", parts: [{ text: text || "(The user sent an image with no text.)" }, ...images.map(i => ({ inlineData: { mimeType: i.mimeType, data: i.data } }))] });
        const out = await ask(env, system, contents);
        history.push({ role: "user", content: images.length ? `${text} [attached ${images.length} image(s)]`.trim() : text }, { role: "assistant", content: out.reply });
        await redis(env, "SET", KEYS.history, JSON.stringify(history.slice(-40)));
        return json(out);
      }
      return json({ error: "Not found" }, 404);
    } catch (e) { return json({ error: e.message }, 500); }
  }
};
