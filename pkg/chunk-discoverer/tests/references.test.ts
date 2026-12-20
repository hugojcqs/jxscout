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

const references = (code: string) =>
  discoverReferences(code, parseBundle(code).ast).sort();

test("Next.js flight data names the route's chunks", () => {
  const code = `self.__next_f.push([1, "5:I[123,[\\"567\\",\\"static/chunks/567-ab12.js\\",\\"931\\",\\"static/chunks/app/admin/page-cd34.js\\"],\\"default\\"]\\n"])`;
  expect(references(code)).toEqual([
    "/_next/static/chunks/567-ab12.js",
    "/_next/static/chunks/app/admin/page-cd34.js",
  ]);
});

test("a Remix manifest names every route's module and imports", () => {
  const code = `window.__remixManifest = {
    entry: { module: "/build/entry.client-AAAA.js", imports: ["/build/_shared/chunk-BBBB.js"] },
    routes: { "routes/admin": { id: "routes/admin", path: "admin", module: "/build/routes/admin-CCCC.js", imports: ["/build/_shared/chunk-BBBB.js"] } },
    url: "/build/manifest-DDDD.js",
  };`;
  expect(references(code)).toEqual([
    "/build/_shared/chunk-BBBB.js",
    "/build/entry.client-AAAA.js",
    "/build/routes/admin-CCCC.js",
  ]);
});

test("SystemJS and module federation", () => {
  const code = `
    System.import("./boot.js");
    System.register(["./dep.js", "lodash"], function () {});
    const remotes = { shop: "shop@https://shop.example.com/remoteEntry.js", cart: "/cart/remoteEntry.js" };
  `;
  expect(references(code)).toEqual([
    "./boot.js",
    "./dep.js",
    "/cart/remoteEntry.js",
    "https://shop.example.com/remoteEntry.js",
  ]);
});

test("RequireJS ids are files under the configured baseUrl", () => {
  const code = `
    requirejs.config({ baseUrl: "/js", paths: { jquery: ["//cdn.example.com/jquery.min", "lib/jquery"], app: "app/main" } });
    require(["app/admin", "./local", "text!tpl.html", "exports"], function () {});
    define("named", ["util/net"], function () {});
    require("commonjs-style");
  `;
  expect(references(code)).toEqual([
    "./local.js",
    "//cdn.example.com/jquery.min.js",
    "/js/app/admin.js",
    "/js/app/main.js",
    "/js/lib/jquery.js",
    "/js/util/net.js",
  ]);
});

test("without a baseUrl only relative AMD ids are asked for", () => {
  expect(references(`define(["./a", "b/c"], function () {});`)).toEqual([
    "./a.js",
  ]);
});

test("scripts a script injects", () => {
  const code = `
    var s = document.createElement("script"); s.src = "/late/widget.js";
    img.src = "/pixel.gif";
    el.setAttribute("src", "https://cdn.example.com/sdk.js");
    $.getScript("/legacy/plugin.js");
  `;
  expect(references(code)).toEqual([
    "/late/widget.js",
    "/legacy/plugin.js",
    "https://cdn.example.com/sdk.js",
  ]);
});
