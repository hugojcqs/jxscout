import fs from "fs";
import path from "path";
import { expect, it } from "vitest";
import { analyzeFile, AnalyzerType } from "../analyzer";
import { AnalyzerMatch } from "../types";

/**
 * A fixture says, at the end of each line, what the analyzer must report
 * for that line: `none`, or what `describe` makes of each match, joined by commas.
 */
export function createLineTest(
  testType: string,
  jsFileName: string,
  analyzerType: AnalyzerType,
  describe: (match: AnalyzerMatch) => string
) {
  it(`${testType} - ${jsFileName}`, () => {
    const filePath = path.join(__dirname, testType, "files", jsFileName);
    const lines = fs.readFileSync(filePath, "utf-8").trimEnd().split("\n");

    const got: string[][] = lines.map(() => []);
    for (const match of analyzeFile(filePath, [analyzerType])) {
      got[match.start.line - 1].push(describe(match));
    }

    expect(
      lines.map((line, i) => `${i + 1}: ${got[i].join(",") || "none"}`)
    ).toEqual(lines.map((line, i) => `${i + 1}: ${line.split(" // ").pop()}`));
  });
}
