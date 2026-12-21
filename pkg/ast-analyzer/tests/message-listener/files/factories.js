function strict(done) { return function (e) { if (e.origin !== "https://a.example") return; done(e.data); }; } // none
function loose(done) { return (e) => done(e.data); } // none
const arrow = (done) => (e) => { if (e.origin === "https://a.example") done(e.data); }; // none
function named(kind, a, b) { return strict(b); } // none
function wrap(fn) { return fn; } // none
window.addEventListener("message", strict(function (data) { go(data); })); // origin-checked
window.addEventListener("message", loose(go)); // origin-none
window.addEventListener("message", arrow(go)); // origin-checked
window.addEventListener("message", named("ready", 1, go)); // origin-checked
window.addEventListener("message", wrap((e) => { go(e.data); })); // origin-none
window.addEventListener("message", useCallback((e) => { if (e.origin === "https://a.example") go(e.data); })); // origin-checked
window.addEventListener("message", imported(go)); // origin-unknown
class A { start() { this.heard = strict(go); window.addEventListener("message", this.heard); } } // origin-checked
class B { start() { this.heard = loose(go); window.addEventListener("message", this.heard); } } // origin-none
function onMessage(e) { if (e.origin !== "https://a.example") return; go(e.data); } // none
exports.onMessage = void 0; exports.onMessage = onMessage; // none
window.addEventListener("message", lib.onMessage); // origin-checked
exports.twice = strict(go); exports.twice = loose(go); // none
window.addEventListener("message", lib.twice); // origin-unknown
const held = strict(go); window.addEventListener("message", held); // origin-checked
window.onmessage = function (e) { go(e.data); }; // origin-none
window.addEventListener("message", function () { var t = asyncOf(mark(function t(n) { return step(function (s) { if (n.origin !== "https://a.example") return; go(n.data); }, t); })); return function (e) { return t.apply(this, arguments); }; }()); // origin-checked
window.addEventListener("message", function () { var t = asyncOf(mark(function t(n) { return step(function (s) { go(n.data); }, t); })); return function (e) { return t.apply(this, arguments); }; }()); // origin-none
window.addEventListener("message", function () { var t = imported; return function (e) { return t.apply(this, arguments); }; }()); // origin-unknown
