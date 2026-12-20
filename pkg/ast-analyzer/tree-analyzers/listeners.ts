import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import { EventNames, Listener, findListeners, flowInto } from "../flow";
import { N, chain, propertyName, unwrap, walkPath } from "../scope";
import { openSinkOf } from "./sinks";

export const MESSAGE_LISTENER_ANALYZER_NAME = "message-listener";

type OriginCheck = "strict" | "regex" | "substring" | "other";

const SUBSTRING = /^(indexOf|includes|startsWith|endsWith|search|lastIndexOf)$/;
const REGEX = /^(test|match|exec)$/;
const MEMBERSHIP = /^(includes|indexOf|has)$/;
// The origin handed on, not looked at.
const NOT_A_CHECK = /(^|\.)(postMessage|log|warn|error|info|debug|push|stringify)$/;

/** Whether a node is the sender's origin: `e.origin`, or a name bound to it. */
const isOrigin = (node: N, names: EventNames): boolean => {
  node = unwrap(node);
  if (node?.type === "Identifier") {
    return names.origin.has(node.name);
  }
  if (node?.type !== "MemberExpression" || propertyName(node) !== "origin") {
    return false;
  }
  let object = unwrap(node.object);
  // jQuery: e.originalEvent.origin
  if (object.type === "MemberExpression" && propertyName(object) === "originalEvent") {
    object = unwrap(object.object);
  }
  return object.type === "Identifier" && names.event.has(object.name);
};

/** How the code looks at an origin, from what is around the read. */
const checkOf = (path: N[]): { kind: OriginCheck; node: N } | null => {
  for (let i = path.length - 2; i >= 0 && i >= path.length - 5; i--) {
    const node = path[i];
    const child = path[i + 1];
    switch (node.type) {
      case "BinaryExpression":
        if (/^[!=]==?$/.test(node.operator)) {
          return { kind: "strict", node };
        }
        break;
      case "SwitchStatement":
        return node.discriminant === child ? { kind: "strict", node } : null;
      case "CallExpression": {
        const callee = unwrap(node.callee);
        const method = callee.type === "MemberExpression" ? propertyName(callee) ?? "" : "";
        if (node.callee === child) {
          // e.origin.endsWith(".example.com") is called on the origin.
          return SUBSTRING.test(method)
            ? { kind: "substring", node }
            : REGEX.test(method)
              ? { kind: "regex", node }
              : null;
        }
        if (NOT_A_CHECK.test(chain(callee) ?? "")) {
          return null;
        }
        return {
          kind: REGEX.test(method) ? "regex" : MEMBERSHIP.test(method) ? "strict" : "other",
          node,
        };
      }
      case "MemberExpression":
        // allowed[e.origin]
        if (node.computed && node.property === child) {
          return { kind: "strict", node };
        }
        break;
      case "ExpressionStatement":
      case "VariableDeclarator":
      case "ReturnStatement":
        return null;
    }
  }
  return null;
};

const describe = (args: AnalyzerParams, listener: Listener): AnalyzerMatch => {
  const checks: { kind: OriginCheck; text: string }[] = [];
  const sinks: Record<string, unknown>[] = [];
  const reads = new Set<string>();
  let sourceChecked = false as boolean;

  // A function the handler declares in itself is reached twice: as its body, and as a function it calls.
  const seen = new Set<N>();

  for (const { fn, names, path } of listener.handlers) {
    walkPath(fn, path.slice(0, -1), (node, at) => {
      if (isOrigin(node, names)) {
        if (seen.has(node)) {
          return false;
        }
        seen.add(node);
        const check = checkOf(at);
        if (check) {
          checks.push({
            kind: check.kind,
            text: args.source.slice(check.node.start, check.node.end).slice(0, 200),
          });
        }
        return false;
      }
      if (node.type === "MemberExpression") {
        const name = chain(node);
        // e.source === window.parent says which window sent it.
        if (name && /\.source$/.test(name) && names.event.has(name.split(".")[0])) {
          sourceChecked ||= at[at.length - 2]?.type === "BinaryExpression";
        }
        // What the handler reads off the message is what a sender has to put in it.
        const read = name?.match(/^([\w$]+)(?:\.originalEvent)?\.data\.(.+)$/);
        if (read && names.event.has(read[1])) {
          reads.add(read[2]);
        } else if (name && names.data.has(name.split(".")[0]) && name.includes(".")) {
          reads.add(name.slice(name.indexOf(".") + 1));
        }
      }
      const sink = seen.has(node) ? null : openSinkOf(node, at);
      if (sink) {
        seen.add(node);
        const flow = sink.value ? flowInto(args.ast, sink.value, at) : null;
        if (sink.quiet && !flow) {
          return;
        }
        sinks.push({
          sink: sink.name,
          kind: sink.kind,
          line: args.position(node.start).line,
          ...(flow && { from: flow.from }),
        });
      }
    });
  }

  const resolved = listener.handlers.length > 0;
  // One strict comparison is a check; a substring test alone is one an attacker's host name passes.
  const origin = !resolved
    ? "unknown"
    : checks.length === 0
      ? "none"
      : checks.every((check) => check.kind === "substring")
        ? "weak"
        : "checked";
  const fromMessage = sinks.some((sink) => sink.from === "message");
  // Only the longest read of each property says what the handler wants: data.user.id, not data.user.
  const fields = [...reads].filter(
    (read) => ![...reads].some((other) => other.startsWith(`${read}.`))
  );

  return {
    filePath: args.filePath,
    analyzerName: MESSAGE_LISTENER_ANALYZER_NAME,
    value: args.source.slice(listener.node.start, listener.node.end),
    start: args.position(listener.node.start),
    end: args.position(listener.node.end),
    tags: {
      // Only a window hears from any page: a port or a worker has no origin to check.
      ...(listener.target === "window" && { [`origin-${origin}`]: true }),
      [`target-${listener.target}`]: true,
      ...(sinks.length > 0 && { "handler-sink": true }),
      ...(fromMessage && { tainted: true }),
    },
    extra: {
      receiver: listener.receiver,
      target: listener.target,
      handler: resolved ? "resolved" : "unresolved",
      origin,
      ...(checks.length > 0 && { origin_checks: checks.slice(0, 5) }),
      ...(sourceChecked && { source_checked: true }),
      ...(fields.length > 0 && { reads: fields.sort().slice(0, 30) }),
      ...(sinks.length > 0 && { sinks: sinks.slice(0, 20) }),
    },
  };
};

/** Every message listener, with what its handler checks and what it writes to. */
const messageListenerAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  // Read from the whole tree before the walk: a handler is often declared after it is registered.
  for (const listener of findListeners(args.ast)) {
    matchesReturn.push(describe(args, listener));
  }
  return {};
};

export { messageListenerAnalyzerBuilder };
