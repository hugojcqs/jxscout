import { createLineTest } from "../lines";

createLineTest("sink", "1.js", "sink", (match) => match.extra!.kind);

// Whether what reaches the sink is a visitor's to choose: `-` when the file does not say.
createLineTest("sink", "flow.js", "sink", (match) =>
  match.extra!.from ? `${match.extra!.from} ${match.extra!.via}` : "-"
);
