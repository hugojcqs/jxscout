const api = axios.create({ baseURL: "/api/v3", headers: { "X-Tenant": "t" } }); // none
api.get("/users/" + id); // GET /api/v3/users/{id} X-Tenant
api.post("/users", { name, role }); // POST /api/v3/users X-Tenant
function call(path, options) { return fetch("/svc" + path, options); } // none
call("/orders/" + id, { method: "PUT", body: JSON.stringify({ qty }) }); // PUT /svc/orders/{id}
call("/health"); // GET /svc/health
function plain(url) { return fetch(url); } // none
plain(userInput); // none
function alone(path) { return fetch("/never-called" + path); } // GET /never-called{path}
useSWR("/api/swr/profile", fetcher); // GET /api/swr/profile
htmx.ajax("POST", "/api/htmx/x"); // POST /api/htmx/x
fetch(routes.session, { method: "DELETE", headers: { "X-Csrf": t } }); // DELETE {routes.session} X-Csrf
fetch(routes.session, { credentials: "include" }); // none
fetch(routes.session, { method: verb }); // none
function send(url, data) { return fetch(url, { method: "POST", body: JSON.stringify(data) }); } // POST {url}
send(a.b, {}); // none
function put(url) { return fetch(url, { method: "PUT" }); } // none
put("/api/known"); // PUT /api/known
track({ url: here, method: "click" }); // none
xhr.open("PATCH", target); // PATCH {target}
