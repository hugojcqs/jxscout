el.innerHTML = DOMPurify.sanitize(x); // DOMPurify.sanitize
const clean = sanitizeHtml(x); el.innerHTML = clean; // sanitizeHtml
el.innerHTML = "<b>" + DOMPurify.sanitize(x) + "</b>" + y; // -
location.href = "/search?q=" + encodeURIComponent(x); // -
location.href = encodeURIComponent(x); // encodeURIComponent
el.innerHTML = x; // -
