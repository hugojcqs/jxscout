import { createLineTest } from "../lines";

createLineTest("sink", "1.js", "sink", (match) => match.extra!.kind);

// Whether what reaches the sink is a visitor's to choose: `-` when the file does not say.
createLineTest("sink", "flow.js", "sink", (match) =>
  match.extra!.from ? `${match.extra!.from} ${match.extra!.via}` : "-"
);

// The sanitiser the whole value goes through: `-` when a part of it does not.
createLineTest("sink", "sanitized.js", "sink", (match) =>
  match.tags.sanitized ? String(match.extra!.sanitizer) : "-"
);
