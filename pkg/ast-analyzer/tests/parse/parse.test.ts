import path from "path";
import { expect, test } from "vitest";
import { analyzeFile, parseFile } from "../../analyzer";

test("a sloppy script parses without an error", () => {
  const file = path.join(__dirname, "sloppy.js");
  expect(parseFile(file).errors).toEqual([]);
  expect(analyzeFile(file).map((m) => m.analyzerName)).not.toContain(
    "parse-error"
  );
});

test("a file that does not parse says so as a match", () => {
  const matches = analyzeFile(path.join(__dirname, "broken.js"));
  const error = matches.find((m) => m.analyzerName === "parse-error");
  expect(error?.start.line).toBe(2);
});
