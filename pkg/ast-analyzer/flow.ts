import {
  N,
  bare,
  callsOf,
  chain,
  constantOf,
  declared,
  names as boundNames,
  storedIn,
  functionOf,
  isFunction,
  isRead,
  lookup,
  pathTo,
  propertyName,
  stringOf,
  unwrap,
  walkPath,
} from "./scope";
import { readsLocation, sourceOf } from "./tree-analyzers/sources";

/** The names a message handler knows its event by. */
export interface EventNames {
  /** The event itself: `e` in `e => …`. */
  event: Set<string>;
  /** What the sender chose: `data` in `({ data }) => …`. */
  data: Set<string>;
  origin: Set<string>;
}

export interface Listener {
  /** The call or assignment that registers the handler. */
  node: N;
  path: N[];
  /** What it listens on, as written; empty for a bare `addEventListener`. */
  receiver: string;
  /** A window's messages come from any page that holds a reference to it. */
  target: "window" | "unknown";
  /** The handler, and the functions it hands the event to. Empty when the file does not say which function it is. */
  handlers: { fn: N; names: EventNames; path: N[] }[];
}

const WINDOW = /^(window|self|globalThis|top|parent)?$/;
// One sender, and no origin to check.
const ONE_SENDER = /(^|\.)[\w$]*(port\d?|ws|socket|worker|channel|eventSource|sse)$/i;
const ONE_SENDER_CLASS =
  /^(Worker|SharedWorker|MessageChannel|BroadcastChannel|WebSocket|EventSource|RTCPeerConnection)$/;

// What takes the markup or the scheme out of a value. A number is neither.
const SANITIZER =
  /(^|\.)(sanitize[A-Za-z]*|escapeHtml|escapeHTML|escape|encodeURIComponent|encodeURI|filterXSS|xss|parseInt|parseFloat|Number)$|^(he|entities)\.(encode|escape)$/;

/** The sanitiser a value goes through as a whole, in place or under a name bound once. */
export const sanitizerOf = (value: N, around: N[]): string | null => {
  let node = unwrap(value);
  node = constantOf(node, around)?.value ?? node;
  const name = node?.type === "CallExpression" ? chain(node.callee) : null;
  return name && SANITIZER.test(name) ? name : null;
};

const namesOf = (pattern: N, out: string[] = []): string[] => {
  pattern = pattern?.type === "AssignmentPattern" ? pattern.left : pattern;
  if (pattern?.type === "Identifier") {
    out.push(pattern.name);
  }
  return out;
};

/** What a parameter, or a destructuring of the event, binds. */
const bind = (pattern: N, names: EventNames, as: "event" | "data") => {
  pattern = pattern?.type === "AssignmentPattern" ? pattern.left : pattern;
  if (pattern?.type === "Identifier") {
    names[as].add(pattern.name);
    return;
  }
  if (pattern?.type !== "ObjectPattern") {
    return;
  }
  for (const property of pattern.properties) {
    if (as === "data") {
      // const { html } = e.data
      namesOf(property.value ?? property.argument).forEach((n) => names.data.add(n));
      continue;
    }
    const key = propertyName(property);
    if (key === "data") {
      bind(property.value, names, "data");
    } else if (key === "origin") {
      namesOf(property.value).forEach((n) => names.origin.add(n));
    }
  }
};

const emptyNames = (): EventNames => ({
  event: new Set(),
  data: new Set(),
  origin: new Set(),
});

/** Whether an expression is the event, or what the event carries. */
const carries = (node: N, names: EventNames): "event" | "data" | null => {
  node = unwrap(node);
  if (node?.type === "Identifier") {
    return names.event.has(node.name)
      ? "event"
      : names.data.has(node.name)
        ? "data"
        : null;
  }
  if (node?.type === "MemberExpression") {
    const inner = carries(node.object, names);
    const property = propertyName(node);
    if (inner === "event") {
      // jQuery wraps the browser's event.
      return property === "originalEvent" ? "event" : property === "data" ? "data" : null;
    }
    return inner;
  }
  return null;
};

/** The handler and the functions it hands its event to, two calls deep. */
const reach = (
  ast: N,
  fn: N,
  names: EventNames,
  depth: number,
  out: Listener["handlers"]
) => {
  if (out.some((reached) => reached.fn === fn)) {
    return;
  }
  const path = pathTo(ast, fn);
  out.push({ fn, names, path });

  walkPath(fn, path.slice(0, -1), (node, at) => {
    // const { data, origin } = e;  const d = e.data;
    if (node.type === "VariableDeclarator" && node.init) {
      const what = carries(node.init, names);
      if (what) {
        bind(node.id, names, what);
      }
      return;
    }
    if (node.type !== "CallExpression" || depth >= 2) {
      return;
    }
    node.arguments.forEach((argument: N, i: number) => {
      const what = carries(argument, names);
      if (!what) {
        return;
      }
      const callee = functionOf(ast, node.callee, at);
      if (!callee || callee === fn || !callee.params?.[i]) {
        return;
      }
      const passed = emptyNames();
      bind(callee.params[i], passed, what);
      reach(ast, callee, passed, depth + 1, out);
    });
  });
};

const listeners = new WeakMap<object, Listener[]>();

/** Every place a file starts listening for messages. */
export const findListeners = (ast: N): Listener[] => {
  let found = listeners.get(ast);
  if (found) {
    return found;
  }
  found = [];
  listeners.set(ast, found);

  const add = (node: N, path: N[], receiver: N | undefined, handler: N) => {
    const name = receiver ? chain(receiver) : "";
    const written = name === null ? "?" : name;
    // A minifier's `n.onmessage` says nothing: what n was given does.
    const held = receiver && constantOf(receiver, path)?.value;
    const given = (held && held.type !== "NewExpression" && chain(held)) || written;
    if (
      ONE_SENDER.test(written) ||
      ONE_SENDER.test(given.replace(/\(\)$/, "")) ||
      (held?.type === "NewExpression" && ONE_SENDER_CLASS.test(chain(held.callee) ?? ""))
    ) {
      return;
    }
    const fn = functionOf(ast, handler, path);
    const handlers: Listener["handlers"] = [];
    if (fn) {
      const names = emptyNames();
      bind(fn.params?.[0], names, "event");
      reach(ast, fn, names, 0, handlers);
    }
    found!.push({
      node,
      path: [...path],
      receiver: written,
      target:
        WINDOW.test(bare(given)) || WINDOW.test(given) || /(^|\.)contentWindow$/.test(given)
          ? "window"
          : "unknown",
      handlers,
    });
  };

  walkPath(ast, [], (node, path) => {
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      const method =
        callee.type === "MemberExpression" ? propertyName(callee) : callee.name;
      const on =
        method === "addEventListener" ||
        // $(window).on("message", …)
        (method === "on" && /^(\$|jQuery)\(\)/.test(chain(callee) ?? ""));
      if (on && stringOf(node.arguments[0]) === "message" && node.arguments[1]) {
        const receiver =
          callee.type === "MemberExpression" ? callee.object : undefined;
        add(
          node,
          path,
          method === "on" ? unwrap(receiver).arguments?.[0] : receiver,
          node.arguments[1]
        );
      }
    } else if (node.type === "AssignmentExpression" && node.operator === "=") {
      const left = unwrap(node.left);
      if (left.type === "MemberExpression" && propertyName(left) === "onmessage") {
        add(node, path, left.object, node.right);
      } else if (left.type === "Identifier" && left.name === "onmessage") {
        add(node, path, undefined, node.right);
      }
    }
  });
  return found;
};

const handlerNames = new WeakMap<object, WeakMap<object, EventNames>>();

/** The event names of every function a message reaches. */
const handlersOf = (ast: N): WeakMap<object, EventNames> => {
  let map = handlerNames.get(ast);
  if (!map) {
    map = new WeakMap();
    handlerNames.set(ast, map);
    for (const listener of findListeners(ast)) {
      for (const { fn, names } of listener.handlers) {
        map.set(fn, names);
      }
    }
  }
  return map;
};

// Read off the event, these say who sent it, not what was sent.
const NOT_PAYLOAD =
  /^(origin|source|type|target|currentTarget|ports|lastEventId|preventDefault|stopPropagation|stopImmediatePropagation|timeStamp|isTrusted)$/;

export interface Flow {
  /** The source the value comes from, `message` for a message handler's event. */
  from: string;
  /** `direct`: read in the sink's own expression. `variable`: through names of the same file. `call`: handed to the sink's function by a caller. */
  via: "direct" | "variable" | "call";
  /** The call that hands the value in. */
  call?: N;
}

/**
 * Whether a value comes from something a visitor or another page chooses,
 * as far as one file's names say. A parameter is followed to the calls of its
 * function, two calls up; a value a function returns is not known.
 */
export const flowInto = (ast: N, value: N, around: N[]): Flow | null => {
  const handlers = handlersOf(ast);
  const seen = new Set<N>();

  const tainted = (node: N, parent: N, scope: N[]): string | null => {
    const source = sourceOf(node);
    if (source) {
      return source.name;
    }
    if (readsLocation(node, parent)) {
      return "location";
    }
    if (!isRead(node, parent)) {
      return null;
    }
    const found = lookup(node.name, scope);
    const names = found && handlers.get(found.around[found.around.length - 1]);
    if (!names) {
      return null;
    }
    if (names.data.has(node.name)) {
      return "message";
    }
    const who =
      parent?.type === "MemberExpression" &&
      parent.object === node &&
      NOT_PAYLOAD.test(propertyName(parent) ?? "");
    return names.event.has(node.name) && !who ? "message" : null;
  };

  const visit = (
    expression: N,
    scope: N[],
    depth: number,
    calls: number
  ): { from: string; call?: N } | null => {
    // const { hash } = location: the name is given the whole of it.
    const whole = unwrap(expression);
    if (
      whole?.type === "Identifier" &&
      whole.name === "location" &&
      !declared("location", scope)
    ) {
      return { from: "location" };
    }
    let from: string | null = null;
    const read: N[] = [];
    const members: N[] = [];
    walkPath(expression, [], (node, path) => {
      if (from) {
        return false;
      }
      if (node.type === "CallExpression" && SANITIZER.test(chain(node.callee) ?? "")) {
        return false;
      }
      const parent = path[path.length - 2];
      from = tainted(node, parent, scope);
      if (!from && isRead(node, parent)) {
        read.push(node);
      }
      if (!from && node.type === "MemberExpression") {
        members.push(node);
      }
    });
    if (from) {
      return { from };
    }
    if (depth >= 3) {
      return null;
    }
    // o.a = location.hash, then o.a read: the property holds what was put in it.
    for (const member of members) {
      for (const store of storedIn(ast, member, scope)) {
        if (seen.has(store.value)) {
          continue;
        }
        seen.add(store.value);
        const through = visit(store.value, store.path, depth + 1, calls);
        if (through) {
          return through;
        }
      }
    }
    for (const identifier of read) {
      const found = lookup(identifier.name, scope);
      if (!found) {
        continue;
      }
      for (const value of found.binding.values) {
        if (seen.has(value) || isFunction(unwrap(value))) {
          continue;
        }
        seen.add(value);
        const through = visit(value, found.around, depth + 1, calls);
        if (through) {
          return through;
        }
      }
      // A parameter holds what each caller hands in.
      const fn = found.around[found.around.length - 1];
      const param =
        calls < 2 && isFunction(fn)
          ? fn.params.find((p: N) => boundNames(p).includes(identifier.name))
          : undefined;
      if (!param || seen.has(param)) {
        continue;
      }
      seen.add(param);
      const at = fn.params.indexOf(param);
      for (const call of callsOf(ast, fn)) {
        const argument = call.node.arguments[at];
        if (!argument || argument.type === "SpreadElement") {
          continue;
        }
        const handed = visit(argument, call.path, 1, calls + 1);
        if (handed) {
          return { from: handed.from, call: handed.call ?? call.node };
        }
      }
    }
    return null;
  };

  const direct = visit(value, around, 3, 2);
  if (direct) {
    return { from: direct.from, via: "direct" };
  }
  const through = visit(value, around, 0, 0);
  return through
    ? { from: through.from, via: through.call ? "call" : "variable", ...(through.call && { call: through.call }) }
    : null;
};
