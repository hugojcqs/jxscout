window.addEventListener("message", (e) => { el.innerHTML = e.data.html; });
window.addEventListener("message", (e) => { if (e.origin !== "https://a.example") return; run(e.data.cmd); });
window.addEventListener("message", (e) => { if (e.origin.indexOf("example.com") === -1) return; go(e.data); });
window.addEventListener("message", (e) => { if (!/^https:\/\/.*example\.com$/.test(e.origin)) return; go(e.data); });
window.addEventListener("message", (e) => { if (!ALLOWED.includes(e.origin)) return; go(e.data); });
window.onmessage = function ({ data, origin }) { if (origin === "https://a.example") location.href = data.url; };
class W { constructor() { window.addEventListener("message", this.handle.bind(this)); } handle(ev) { this.apply(ev.data); } apply(msg) { document.write(msg.html); } }
function onMsg(evt) { if (evt.source !== window.parent) return; eval(evt.data.code); }
addEventListener("message", onMsg);
window.addEventListener("message", externalHandler);
ws.addEventListener("message", (e) => { el.innerHTML = e.data; });
worker.onmessage = (e) => { el.innerHTML = e.data; };
x.addEventListener("message", (e) => { e.source.postMessage("ok", e.origin); el.innerHTML = e.data.a.b; });
$(window).on("message", function (e) { $("#o").html(e.originalEvent.data); });
