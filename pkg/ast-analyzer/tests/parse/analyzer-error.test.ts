import path from "path";
import { expect, test } from "vitest";
import { parseFile, together } from "../../analyzer";
import { AnalyzerMatch } from "../../types";
import { ancestors as traverse } from "../../walker";

test("an analyzer that throws costs the file its own matches alone, and says so once", () => {
  const args = parseFile(path.join(__dirname, "sloppy.js"));
  const results: AnalyzerMatch[] = [];
  let before = 0;
  let after = 0;

  traverse(
    args.ast,
    together(
      {
        first: { Identifier: () => void before++ },
        broken: {
          Identifier() {
            throw new Error("boom");
          },
        },
        last: { Identifier: () => void after++ },
      },
      args,
      results
    )
  );

  expect(results.map((m) => [m.analyzerName, m.value, m.extra])).toEqual([
    ["analyzer-error", "broken: boom", { analyzer: "broken" }],
  ]);
  expect(before).toBeGreaterThan(1);
  expect(after).toBe(before);
});
