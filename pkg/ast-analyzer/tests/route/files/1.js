const vue = [{ path: "/notes/:id", component: Note }, { path: "/login", component: Login, beforeEnter: guard }]; // /notes/:id dynamic,/login guarded
const nested = [{ path: "/admin", component: A, meta: { requiresAuth: true }, children: [{ path: "audit", component: B }, { path: "/abs", component: C }] }]; // /admin guarded,/admin/audit,/abs
const angular = [{ path: "billing", loadChildren: () => import("./billing.module").then((m) => m.BillingModule), canActivate: [AuthGuard] }]; // /billing guarded lazy=./billing.module
const react = [{ path: "/", element: jsx(Home, {}) }, { path: "*", element: jsx(NotFound, {}) }]; // /,/* dynamic
const svg = { path: "M0 0h24v24H0z", fill: "none" }; // none
const file = { path: "/etc/passwd", mode: 420 }; // none
self.__BUILD_MANIFEST = { sortedPages: ["/", "/_app", "/_error", "/blog/[slug]", "/admin/users"] }; // /,/blog/[slug] dynamic,/admin/users
