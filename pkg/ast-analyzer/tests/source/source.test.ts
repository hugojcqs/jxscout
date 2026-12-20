import { createLineTest } from "../lines";

createLineTest("source", "1.js", "source", (match) => match.extra!.kind);
