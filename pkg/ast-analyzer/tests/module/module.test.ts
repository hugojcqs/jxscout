import fs from "fs";
import os from "os";
import path from "path";
import { expect, it } from "vitest";
import { analyzeFile } from "../../analyzer";
import { createLineTest } from "../lines";

createLineTest(
  "module",
  "1.js",
  "module",
  (match) =>
    `${match.value} ${Object.keys(match.tags)[0].replace("bundler-", "")} requires=${match.extra!.requires.join("+")} exports=${match.extra!.exports.join("+")}`
);

it("says which module a match sits in, the innermost, and takes its category from the module's path", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "jx-")), "0abcd1234.js");
  fs.writeFileSync(
    file,
    `(self.webpackChunkapp = self.webpackChunkapp || []).push([[1], {
  10: (e, t, n) => {
    var inner = { 1: (e) => { a.innerHTML = location.hash; }, 2: (e) => {} };
    b.innerHTML = location.search;
  },
}]);
c.innerHTML = location.hash;
var lib = wrap({ "node_modules/lib/index.js"(e, t) { d.innerHTML = location.hash; } });
var own = wrap({ "src/pages/home.tsx"(e, t) { f.innerHTML = location.hash; } });
`
  );
  const matches = analyzeFile(file, ["module", "sink"]);
  const sinks = matches
    .filter((match) => match.analyzerName === "sink")
    .map((match) => [match.start.line, match.extra?.module, Object.keys(match.tags).find((tag) => tag.startsWith("file-category-"))]);
  expect(sinks).toEqual([
    [3, "1", "file-category-unknown"],
    [4, "10", "file-category-unknown"],
    [7, undefined, "file-category-unknown"],
    [8, "node_modules/lib/index.js", "file-category-vendor"],
    [9, "src/pages/home.tsx", "file-category-app"],
  ]);
  const module = matches.find((match) => match.value === "10")!;
  expect([module.start.line, module.extra!.end_line]).toEqual([2, 5]);
});
