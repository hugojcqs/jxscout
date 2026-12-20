import { BaseTestCase, createBaseTest, loadExpectedResults } from "../base";

const testCases: BaseTestCase[] = [
  {
    jsFileName: "1.js",
    expectedResults: loadExpectedResults("request", 1),
  },
];

for (let i = 1; i <= testCases.length; i++) {
  createBaseTest("request", testCases[i - 1], "request", i);
}
