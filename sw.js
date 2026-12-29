// Keeps a copy of Typefix itself so it works with no connection. Your files are never stored here.
const VERSION = "dc6df98d6676", CORE = ["app.js","convert.js","documents.js","engine.js","fontkit.js","i18n.js","index.html","layout.js","marked.js","ocr.js","office.js","pako.js","pdf.min.mjs","pdf.worker.min.mjs","pictures.js","privacy.js","sample.pdf","stream.js","text.js","ui.css","writer.js","zip.js"];
const NAME = "typefix-"+VERSION;
self.addEventListener("install",event => event.waitUntil((async () => {
  const store = await caches.open(NAME);
  await store.addAll(CORE.map(name => new Request("./"+name,{cache:"no-cache"})));
  await self.skipWaiting();
})()));
self.addEventListener("activate",event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith("typefix-") && name !== NAME) await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener("fetch",event => {
  const url = new URL(event.request.url), root = new URL("./",self.location.href);
  if (event.request.method !== "GET" || url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return;
  const name = url.pathname.slice(root.pathname.length) || "index.html", key = new URL(name,root).href;
  event.respondWith((async () => {
    const store = await caches.open(NAME), kept = await store.match(key);
    // Reading data never changes within a version, so the saved copy is used at once.
    if (kept && /^(ocr|fonts|wasm|cmaps|standard_fonts)\//.test(name)) return kept;
    try {
      const answer = await fetch(event.request);
      if (answer.ok && answer.type === "basic") await store.put(key,answer.clone());
      return answer;
    } catch (error) {
      if (kept) return kept;
      throw error;
    }
  })());
});
