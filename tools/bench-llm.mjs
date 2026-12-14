const URL = process.env.LLM_URL || "http://127.0.0.1:1234/v1/chat/completions";
const MODEL = process.env.LLM_MODEL || "my models";
async function run(name, messages, max_tokens) {
  const t0 = Date.now(); let ttft = null, n = 0, last = t0;
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 900000);
  const res = await fetch(URL, { method: "POST", signal: ac.signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, stream: true, max_tokens, temperature: 0.5, messages }) });
  if (!res.ok) { console.log(name, "HTTP", res.status, await res.text()); clearTimeout(to); return; }
  const rd = res.body.getReader(), dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const p = line.slice(5).trim(); if (p === "[DONE]") continue;
      let j; try { j = JSON.parse(p); } catch { continue; }
      const d = j.choices?.[0]?.delta;
      if (d?.content || d?.reasoning_content) {
        const now = Date.now(); if (ttft === null) ttft = now - t0; n++; last = now;
      }
    }
  }
  clearTimeout(to);
  const tps = n > 1 ? (n - 1) / ((last - t0 - ttft) / 1000) : 0;
  console.log(`${name}: TTFT=${(ttft/1000).toFixed(1)}s | tokens~${n} | decode~${tps.toFixed(1)} tok/s | total=${((Date.now()-t0)/1000).toFixed(1)}s`);
}
const filler = "Требования: адаптивная сетка, токены OKLCH, доступность, плотный интерфейс. ".repeat(140);
await run("ping",        [{ role: "user", content: "Ответь одним словом: готова?" }], 16);
await run("prefill-8k",  [{ role: "user", content: filler + "\nОтветь одним словом: ок?" }], 16);
await run("decode-1024", [{ role: "user", content: "Напиши HTML-страницу с формой контакта и комментарием к каждому блоку." }], 1024);
await run("sustain-4096",[{ role: "user", content: "Напиши подробный план лендинга из 12 секций с HTML-каркасом и комментариями." }], 4096);
