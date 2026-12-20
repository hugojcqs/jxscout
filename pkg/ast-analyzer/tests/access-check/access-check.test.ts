import { createLineTest } from "../lines";

createLineTest("access-check", "1.js", "access-check", (match) => match.value);
