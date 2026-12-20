import { BaseTestCase, createBaseTest, loadExpectedResults } from "../base";
import { createLineTest } from "../lines";

const testCases: BaseTestCase[] = [
  {
    jsFileName: "1.js",
    expectedResults: loadExpectedResults("request", 1),
  },
];

for (let i = 1; i <= testCases.length; i++) {
  createBaseTest("request", testCases[i - 1], "request", i);
}

// A request made through the file's own wrapper or client is one row per call, with what the call hands in.
createLineTest("request", "wrappers.js", "request", (match) =>
  [match.value, ...((match.extra!.headers as string[]) ?? [])].join(" ")
);
