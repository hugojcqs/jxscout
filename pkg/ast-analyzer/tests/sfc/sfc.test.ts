import path from "path";
import { expect, test } from "vitest";
import { analyzeFile } from "../../analyzer";

const found = (file: string) =>
  analyzeFile(path.join(__dirname, "files", file))
    .filter((m) => ["sink", "request", "parse-error"].includes(m.analyzerName))
    .map((m) => `${m.start.line} ${m.analyzerName} ${m.extra?.sink ?? m.value}`)
    .sort();

test("a Vue component: its TypeScript block and its template, at their own lines", () => {
  expect(found("Admin.vue")).toEqual([
    "13 request DELETE /api/admin/users//",
    "3 sink v-html",
    "4 sink :href",
  ]);
});

test("a Svelte component", () => {
  expect(found("Card.svelte")).toEqual([
    "3 request GET /api/cards/{html}",
    "4 sink innerHTML",
    "8 sink {@html}",
  ]);
});
