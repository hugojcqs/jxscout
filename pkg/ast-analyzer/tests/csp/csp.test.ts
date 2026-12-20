import { createLineTest } from "../lines";

// What a page's policy leaves open; a nonce makes a browser ignore 'unsafe-inline'.
createLineTest("csp", "1.js", "csp", (match) =>
  Object.keys(match.tags)
    .filter((tag) => tag.startsWith("csp-"))
    .join(" ") || "strict"
);
