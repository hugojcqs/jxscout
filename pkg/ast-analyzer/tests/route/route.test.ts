import { createLineTest } from "../lines";

createLineTest("route", "1.js", "route", (match) =>
  [
    match.value,
    match.tags["route-dynamic"] && "dynamic",
    match.tags.guarded && "guarded",
    match.extra!.lazy && `lazy=${match.extra!.lazy}`,
  ]
    .filter(Boolean)
    .join(" ")
);
