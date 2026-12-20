el.innerHTML = decodeURIComponent(location.hash.slice(1)); // location.hash direct
function a() { const q = new URLSearchParams(location.search).get("next"); location.href = q; } // location.search variable
function b(v) { el.innerHTML = v; } // -
$(location.hash); // location.hash direct
$("#fixed"); // none
window.addEventListener("message", (e) => { el.innerHTML = e.data.html; }); // message direct
window.addEventListener("message", function (e) { const d = e.data; if (e.origin !== "https://a.example") return; document.write(d.body); }); // message direct
window.name && eval(window.name); // window.name direct
