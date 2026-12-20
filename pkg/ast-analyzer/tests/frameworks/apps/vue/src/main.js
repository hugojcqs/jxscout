import { createApp, h } from "vue";
import { createRouter, createWebHistory, RouterView } from "vue-router";
import Note from "./Note.vue";

const Admin = { render: () => h("section", { innerHTML: localStorage.getItem("banner") }) };

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/notes/:id", component: Note },
    { path: "/admin", component: Admin, meta: { requiresAuth: true }, children: [{ path: "audit", component: Admin }] },
    { path: "/login", component: Note, beforeEnter: () => true },
  ],
});

createApp({ render: () => h(RouterView) }).use(router).mount("#app");
