import { BaseTestCase, createBaseTest, loadExpectedResults } from "../base";
import { createLineTest } from "../lines";

// How a handler the listener does not name in place checks its sender: `unknown` when the file does not say which function it is.
createLineTest("message-listener", "factories.js", "message-listener", (match) => `origin-${match.extra!.origin}`);

const testCases: BaseTestCase[] = [
  {
    jsFileName: "1.js",
    expectedResults: loadExpectedResults("message-listener", 1),
  },
];

for (let i = 1; i <= testCases.length; i++) {
  createBaseTest("message-listener", testCases[i - 1], "message-listener", i);
}
