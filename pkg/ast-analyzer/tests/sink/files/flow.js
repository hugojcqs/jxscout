el.innerHTML = decodeURIComponent(location.hash.slice(1)); // location.hash direct
function a() { const q = new URLSearchParams(location.search).get("next"); location.href = q; } // location.search variable
function b(v) { el.innerHTML = v; } // -
$(location.hash); // location.hash direct
$("#fixed"); // none
window.addEventListener("message", (e) => { el.innerHTML = e.data.html; }); // message direct
window.addEventListener("message", function (e) { const d = e.data; if (e.origin !== "https://a.example") return; document.write(d.body); }); // message direct
window.name && eval(window.name); // window.name direct
function p1(el) { const { hash } = location; el.innerHTML = hash; } // location variable
function p2(el) { const o = {}; o.a = location.hash; el.innerHTML = o.a; } // location.hash variable
function p3(el, h) { el.innerHTML = h; } p3(document.body, location.hash); // location.hash call
function p4(el, h) { el.innerHTML = h; } p4(document.body, "<b>fixed</b>"); // -
class P5 { m() { this.q = location.search; } n(el) { el.innerHTML = this.q; } } // location.search variable
class P6 { m() { this.q = location.search; } } class P7 { n(el) { el.innerHTML = this.q; } } // -
function p8(el) { el.innerHTML = DOMPurify.sanitize(location.hash); } // -
function p9(el) { const clean = encodeURIComponent(location.hash); el.innerHTML = clean; } // -
function p10(el, a) { p11(el, a); } function p11(el, b) { el.innerHTML = b; } p10(document.body, document.referrer); // document.referrer call
