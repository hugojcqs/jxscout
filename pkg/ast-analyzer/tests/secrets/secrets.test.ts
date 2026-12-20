import { BaseTestCase, createBaseTest, loadExpectedResults } from "../base";
import { createLineTest } from "../lines";

const testCases: BaseTestCase[] = [
  {
    jsFileName: "1.js",
    expectedResults: loadExpectedResults("secrets", 1),
  },
];

for (let i = 1; i <= testCases.length; i++) {
  createBaseTest("secrets", testCases[i - 1], "secrets", i);
}

createLineTest("secrets", "basic.js", "secrets", (match) => match.value);
