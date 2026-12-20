import { BaseTestCase, createBaseTest, loadExpectedResults } from "../base";
import { createLineTest } from "../lines";

const testCases: BaseTestCase[] = [
  {
    jsFileName: "1.js",
    expectedResults: loadExpectedResults("robust-paths", 1),
  },
];

for (let i = 1; i <= testCases.length; i++) {
  createBaseTest("robust-paths", testCases[i - 1], "robust-paths", i);
}

createLineTest("robust-paths", "noise.js", "robust-paths", (match) => match.value);
