import { BaseTestCase, createBaseTest, loadExpectedResults } from "../base";

const testCases: BaseTestCase[] = [
  {
    jsFileName: "1.js",
    expectedResults: loadExpectedResults("message-listener", 1),
  },
];

for (let i = 1; i <= testCases.length; i++) {
  createBaseTest("message-listener", testCases[i - 1], "message-listener", i);
}
