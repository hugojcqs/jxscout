el.innerHTML = x; // html
el.outerHTML = x; // html
el.innerHTML = ""; // none
el.insertAdjacentHTML("beforeend", x); // html
document.write(x); // html
frame.srcdoc = x; // html
range.createContextualFragment(x); // html
new DOMParser().parseFromString(x, "text/html"); // html
new DOMParser().parseFromString(x, "application/xml"); // none
el.setHTMLUnsafe(x); // html
eval(x); // code
new Function("a", x); // code
Function(x)(); // code
setTimeout("go(" + x + ")", 10); // code
setTimeout(cb, 10); // none
window.eval(x); // code
(0, eval)(x); // code
$.globalEval(x); // code
location = x; // navigation
location.href = x; // navigation
window.location = x; // navigation
document.location.href = x; // navigation
top.location.href = x; // navigation
location.assign(x); // navigation
location.replace(x); // navigation
open(x); // navigation
window.open(x, "_blank"); // navigation
frame.contentWindow.location = x; // navigation
a.href = x; // url-attribute
a.setAttribute("href", x); // url-attribute
a.setAttribute("onclick", x); // code
a.setAttribute("class", x); // none
$(el).html(x); // html
$("#a").append(x); // html
form.append("k", v); // none
h("div", { innerHTML: x }); // html
jsx("a", { href: x, children: "go" }); // url-attribute
jsx("div", { dangerouslySetInnerHTML: { __html: x } }); // html
Dc("innerHTML", ctx.html, Xs); // html
this.sanitizer.bypassSecurityTrustHtml(x); // trust-bypass
$sce.trustAsHtml(x); // trust-bypass
$.html(anchor, () => x); // html
new HtmlTag(false); // html
Vue.compile(x); // template
_.template(x); // template
Handlebars.compile(x); // template
_.merge(target, x); // prototype-pollution
$.extend(true, {}, x); // prototype-pollution
Object.assign(t, JSON.parse(x)); // prototype-pollution
Object.assign(t, u); // none
document.cookie = "a=" + x; // cookie
document.domain = x; // document-domain
function local() { function open(u) {} open(x); } // none
const s = document.createElement("script"); s.src = x; // script-src
s.text = x; // code
img.src = x; // none
router.push(location.hash.slice(1)); // navigation
router.push("/home"); // none
import(location.hash.slice(1)); // script-src
import("./chunk.js"); // none
new Worker(location.hash.slice(1)); // script-src
new Worker("/worker.js"); // none
unsafeHTML(x); // html
const sinkProp = "innerHTML"; el[sinkProp] = x; // html
trustedTypes.createPolicy("default", { createHTML: (v) => v }); // trust-bypass
trustedTypes.createPolicy("clean", { createHTML: (v) => DOMPurify.sanitize(v) }); // none
Component({ template: `<div [innerHTML]="html"></div>` }); // html
localStorage.setItem("access_token", t); // storage
localStorage.setItem("theme", t); // none
sessionStorage.setItem("theme", location.hash); // storage
localStorage.setItem("access_token", "fixed"); // none
const KEY = "jwt"; localStorage.setItem(KEY, t); // storage
window.localStorage.authToken = t; // storage
localStorage.theme = t; // none
localStorage.setItem("author", t); // none
localStorage.setItem("theme", JSON.stringify(JSON.parse(localStorage.getItem("theme")))); // none
