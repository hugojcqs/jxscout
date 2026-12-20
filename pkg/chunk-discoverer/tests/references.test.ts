import { expect, test } from "vitest";
import { parseBundle } from "../discoverer/discoverer";
import { discoverReferences } from "../discoverer/references";

test("script URLs named outside a bundler's table", () => {
  const code = `
    import React from "react";
    import { a } from "./static.js";
    export * from "/abs/reexport.js";
    const lazy = () => import("./lazy.js");
    const dynamic = (name) => import("./pages/" + name);
    new Worker(new URL("./worker.js", import.meta.url));
    new SharedWorker("shared.js");
    importScripts("one.js", "https://cdn.example.com/two.js");
    navigator.serviceWorker.register(\`/sw.js\`);
    precache([{ url: "/static/pre.js", revision: "1" }, { url: "/index.html", revision: "2" }]);
    const unrelated = { url: "/api/users.js" };
  `;

  expect(discoverReferences(code, parseBundle(code).ast).sort()).toEqual([
    "./lazy.js",
    "./static.js",
    "./worker.js",
    "/abs/reexport.js",
    "/static/pre.js",
    "/sw.js",
    "https://cdn.example.com/two.js",
    "one.js",
    "shared.js",
  ]);
});
