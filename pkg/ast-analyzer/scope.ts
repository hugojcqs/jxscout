import { walk } from "oxc-walker";

// The parser's node types name every shape; this code reads a tree by property name.
export type N = any;

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

export const isFunction = (node: N): boolean =>
  !!node && FUNCTIONS.has(node.type);

const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "ChainExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

/** Parentheses, `?.` and casts say nothing about the value; `(0, f)` is `f`. */
export const unwrap = (node: N): N => {
  while (node) {
    if (WRAPPERS.has(node.type)) {
      node = node.expression;
    } else if (node.type === "SequenceExpression") {
      node = node.expressions[node.expressions.length - 1];
    } else {
      break;
    }
  }
  return node;
};

/** A string the code holds as it is: a literal, or a template without holes. */
export const stringOf = (node: N): string | undefined => {
  node = unwrap(node);
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
};

/** Nothing a page's visitor can choose: a literal, or nothing at all. */
export const isConstant = (node: N): boolean => {
  node = unwrap(node);
  if (!node) {
    return true;
  }
  if (node.type === "Literal") {
    return true;
  }
  if (node.type === "TemplateLiteral") {
    return node.expressions.every(isConstant);
  }
  if (node.type === "BinaryExpression") {
    return isConstant(node.left) && isConstant(node.right);
  }
  return node.type === "Identifier" && node.name === "undefined";
};

/** The name a property is read or written by, when the code says it. */
export const propertyName = (node: N): string | undefined => {
  if (!node) {
    return undefined;
  }
  if (node.computed) {
    return stringOf(node.property ?? node.key);
  }
  const key = node.property ?? node.key;
  return key?.name ?? stringOf(key);
};

/**
 * The dotted name of what is read or called: `window.location.href`,
 * `$().html`, `this.router.query`. Null when a part of it is computed.
 */
export const chain = (node: N): string | null => {
  node = unwrap(node);
  if (!node) {
    return null;
  }
  switch (node.type) {
    case "Identifier":
      return node.name;
    case "ThisExpression":
      return "this";
    case "MetaProperty":
      return "import.meta";
    case "CallExpression": {
      const callee = chain(node.callee);
      return callee && `${callee}()`;
    }
    case "MemberExpression": {
      const object = chain(node.object);
      const property = propertyName(node);
      return object && property !== undefined ? `${object}.${property}` : null;
    }
  }
  return null;
};

const GLOBALS =
  /^(?:(?:window|self|globalThis|top|parent|frames|document\.defaultView)\.)+/;

/** `window.location.href` and `location.href` are one thing. */
export const bare = (name: string): string => name.replace(GLOBALS, "");

/** The names a declaration or a parameter binds. */
export const names = (pattern: N, out: string[] = []): string[] => {
  switch (pattern?.type) {
    case "Identifier":
      out.push(pattern.name);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        names(property.value ?? property.argument, out);
      }
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        names(element, out);
      }
      break;
    case "AssignmentPattern":
      names(pattern.left, out);
      break;
    case "RestElement":
      names(pattern.argument, out);
      break;
    case "TSParameterProperty":
      names(pattern.parameter, out);
      break;
  }
  return out;
};

export interface Binding {
  /** What the name is given, in the order written. */
  values: N[];
  /** Given once, by a plain declaration or assignment: its value is `values[0]`. */
  constant: boolean;
  /** Declared here, not only assigned: the name is not the global of that name. */
  declared: boolean;
}

const scopes = new WeakMap<object, Map<string, Binding>>();

/**
 * The names a function gives a value to, without the functions inside it.
 * A minifier reuses `e` and `t` in every function, so a name means something
 * only in the function that binds it.
 * shortcut: a name written again from a nested function still reads as constant, follow closures when that shows up as a wrong path.
 */
export const scopeOf = (fn: N): Map<string, Binding> => {
  let scope = scopes.get(fn);
  if (scope) {
    return scope;
  }
  scope = new Map();
  scopes.set(fn, scope);

  const writes = new Map<string, number>();
  const write = (name: string, value: N, plain: boolean, declares = true) => {
    let binding = scope!.get(name);
    if (!binding) {
      binding = { values: [], constant: false, declared: false };
      scope!.set(name, binding);
    }
    binding.declared ||= declares;
    if (value) {
      binding.values.push(value);
    }
    // A declaration without a value is not a write: `var a; a = "/api"` has one.
    writes.set(name, (writes.get(name) ?? 0) + (plain && !value ? 0 : plain ? 1 : 2));
  };

  for (const param of fn.params ?? []) {
    for (const name of names(param)) {
      write(name, null, false);
    }
  }

  walk(fn, {
    enter(node: N) {
      if (node !== fn && isFunction(node)) {
        if (node.type === "FunctionDeclaration" && node.id) {
          write(node.id.name, node, true);
        }
        this.skip();
        return;
      }
      switch (node.type) {
        case "VariableDeclarator": {
          const plain = node.id.type === "Identifier";
          for (const name of names(node.id)) {
            write(name, node.init, plain);
          }
          break;
        }
        case "AssignmentExpression": {
          const plain =
            node.left.type === "Identifier" && node.operator === "=";
          for (const name of names(node.left)) {
            write(name, node.right, plain, false);
          }
          break;
        }
        case "UpdateExpression":
          if (node.argument.type === "Identifier") {
            write(node.argument.name, null, false, false);
          }
          break;
        // for (const x of xs): x is given values the declaration does not show.
        case "ForInStatement":
        case "ForOfStatement":
          for (const name of names(node.left?.declarations?.[0]?.id ?? node.left)) {
            write(name, null, false, node.left?.type === "VariableDeclaration");
          }
          break;
        case "CatchClause":
          for (const name of names(node.param)) {
            write(name, null, false);
          }
          break;
      }
    },
  });

  for (const [name, binding] of scope) {
    binding.constant = writes.get(name) === 1 && binding.values.length === 1;
  }
  return scope;
};

/**
 * What a name is bound to where it is used: the nearest function around it
 * that binds it. `around` is the path from the program down to the use.
 */
export const lookup = (
  name: string,
  around: N[]
): { binding: Binding; around: N[] } | undefined => {
  for (let i = around.length - 1; i >= 0; i--) {
    const node = around[i];
    if (!isFunction(node) && node.type !== "Program") {
      continue;
    }
    const binding = scopeOf(node).get(name);
    if (binding) {
      return { binding, around: around.slice(0, i + 1) };
    }
  }
  return undefined;
};

/** Whether a function around the use declares the name, so it is not the global. */
export const declared = (name: string, around: N[]): boolean =>
  around.some(
    (node) =>
      (isFunction(node) || node.type === "Program") &&
      scopeOf(node).get(name)?.declared
  );

/** The value a name always has, or nothing. */
export const constantOf = (
  node: N,
  around: N[]
): { value: N; around: N[] } | undefined => {
  node = unwrap(node);
  if (node?.type !== "Identifier") {
    return undefined;
  }
  const found = lookup(node.name, around);
  return found?.binding.constant
    ? { value: unwrap(found.binding.values[0]), around: found.around }
    : undefined;
};

/** The value of a key in an object literal. */
export const field = (object: N, ...keys: string[]): N | undefined => {
  object = unwrap(object);
  if (object?.type !== "ObjectExpression") {
    return undefined;
  }
  for (const property of object.properties) {
    if (property.type === "Property" && keys.includes(propertyName(property) ?? "")) {
      return property.value;
    }
  }
  return undefined;
};

/** The keys of an object literal, `...` for what it spreads in. */
export const keysOf = (object: N): string[] | undefined => {
  object = unwrap(object);
  if (object?.type !== "ObjectExpression") {
    return undefined;
  }
  return object.properties.map((property: N) =>
    property.type === "Property" ? propertyName(property) ?? "[]" : "..."
  );
};

export interface Resolved {
  text: string;
  /** Some of the text was written in the code, not all of it stands for a value. */
  literal: boolean;
  /** A name was replaced by the value it always has. */
  resolved: boolean;
}

const PASS_THROUGH =
  /^(encodeURIComponent|encodeURI|String|decodeURIComponent|decodeURI|escape)$/;

/**
 * The string an expression builds, as far as the file says: literals,
 * templates, `+`, `concat`, `join`, and names that always hold one value.
 * What is not known becomes `hole(name)`. `given` says what a name stands for
 * when the file does not: what one call hands to a parameter.
 */
export const resolve = (
  node: N,
  around: N[],
  hole: (name: string) => string = (name) => `{${name}}`,
  depth = 0,
  given?: (identifier: N, around: N[]) => { node: N; around: N[] } | undefined
): Resolved => {
  node = unwrap(node);
  const unknown = (name: string): Resolved => ({
    text: hole(name),
    literal: false,
    resolved: false,
  });
  const join = (parts: Resolved[], separator = ""): Resolved => ({
    text: parts.map((part) => part.text).join(separator),
    literal: parts.some((part) => part.literal) || (separator !== "" && parts.length > 1),
    resolved: parts.some((part) => part.resolved),
  });
  const inner = (child: N, from = around) => resolve(child, from, hole, depth + 1, given);

  if (!node || depth > 8) {
    return unknown("");
  }

  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" || typeof node.value === "number"
        ? { text: String(node.value), literal: node.value !== "", resolved: false }
        : unknown("");
    case "TemplateLiteral": {
      const parts: Resolved[] = [];
      node.quasis.forEach((quasi: N, i: number) => {
        const text = quasi.value.cooked ?? quasi.value.raw;
        parts.push({ text, literal: text !== "", resolved: false });
        if (i < node.expressions.length) {
          parts.push(inner(node.expressions[i]));
        }
      });
      return join(parts);
    }
    case "BinaryExpression":
      if (node.operator === "+") {
        return join([inner(node.left), inner(node.right)]);
      }
      break;
    case "Identifier": {
      const handed = given?.(node, around);
      if (handed) {
        return resolve(handed.node, handed.around, hole, depth + 1);
      }
      const constant = constantOf(node, around);
      if (constant && !isFunction(constant.value)) {
        const value = inner(constant.value, constant.around);
        if (value.literal) {
          return { ...value, resolved: true };
        }
      }
      return unknown(node.name);
    }
    case "MemberExpression": {
      const property = propertyName(node);
      // const api = { base: "/api" }; api.base
      const object = constantOf(node.object, around);
      const value = property && object && field(object.value, property);
      if (value) {
        const resolved = inner(value, object!.around);
        if (resolved.literal) {
          return { ...resolved, resolved: true };
        }
      }
      return unknown(property ?? "");
    }
    case "ConditionalExpression": {
      const first = inner(node.consequent);
      return first.literal ? first : inner(node.alternate);
    }
    case "LogicalExpression": {
      const left = inner(node.left);
      return left.literal ? left : inner(node.right);
    }
    case "CallExpression": {
      const callee = unwrap(node.callee);
      const method = callee.type === "MemberExpression" && propertyName(callee);
      if (method === "concat") {
        return join([inner(callee.object), ...node.arguments.map((a: N) => inner(a))]);
      }
      const object = method && unwrap(callee.object);
      if (method === "join" && object.type === "ArrayExpression") {
        return join(
          object.elements.map((element: N) => inner(element)),
          stringOf(node.arguments[0]) ?? ","
        );
      }
      if (method === "toString" || method === "trim") {
        return inner(callee.object);
      }
      if (callee.type === "Identifier" && PASS_THROUGH.test(callee.name)) {
        return inner(node.arguments[0]);
      }
      return unknown(method || callee.name || "");
    }
  }
  return unknown("");
};

// A node's parent is kept on the node, under a key no walk of its fields
// meets: a WeakMap of every node was a tenth of a large bundle's memory.
const PARENT = Symbol("parent");

interface Tree {
  /** Functions held under a property name: methods, and functions in object literals. */
  methods: Map<string, N[]>;
  /** Every call and assignment, in the order written: the lookups below read this list and not the file again. */
  sites: N[];
}

const trees = new WeakMap<object, Tree>();

/** Parents and methods of a whole file, built the first time one is asked for. */
const treeOf = (ast: N): Tree => {
  let tree = trees.get(ast);
  if (tree) {
    return tree;
  }
  tree = { methods: new Map(), sites: [] };
  trees.set(ast, tree);

  const method = (name: string | undefined, fn: N) => {
    fn = unwrap(fn);
    if (!name || !isFunction(fn)) {
      return;
    }
    const known = tree!.methods.get(name);
    if (known) {
      known.push(fn);
    } else {
      tree!.methods.set(name, [fn]);
    }
  };

  walk(ast, {
    enter(node: N, parent: N) {
      if (parent) {
        node[PARENT] = parent;
      }
      switch (node.type) {
        case "MethodDefinition":
        case "Property":
        case "PropertyDefinition":
          method(propertyName(node), node.value);
          break;
        case "AssignmentExpression":
          tree!.sites.push(node);
          if (node.left.type === "MemberExpression") {
            method(propertyName(node.left), node.right);
          }
          break;
        case "CallExpression":
          tree!.sites.push(node);
          break;
      }
    },
  });
  return tree;
};

/** Every call and assignment of a file, in the order written. */
export const sitesOf = (ast: N): N[] => treeOf(ast).sites;

/** The path from the program down to a node, the node included. */
export const pathTo = (ast: N, node: N): N[] => {
  treeOf(ast);
  const path = [node];
  for (let parent = node[PARENT]; parent; parent = parent[PARENT]) {
    path.push(parent);
  }
  return path.reverse();
};

/**
 * The function an expression stands for, when the file says which: written in
 * place, a name bound once, `this.handle` when one method has that name, and
 * the same behind `.bind()` or a wrapper as `useCallback(fn)`.
 */
export const functionOf = (ast: N, node: N, around: N[]): N | undefined => {
  node = unwrap(node);
  if (!node) {
    return undefined;
  }
  if (isFunction(node)) {
    return node;
  }
  if (node.type === "Identifier") {
    const constant = constantOf(node, around);
    return constant && isFunction(constant.value) ? constant.value : undefined;
  }
  if (node.type === "MemberExpression") {
    const found = treeOf(ast).methods.get(propertyName(node) ?? "");
    return found?.length === 1 ? found[0] : undefined;
  }
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (callee.type === "MemberExpression" && propertyName(callee) === "bind") {
      return functionOf(ast, callee.object, around);
    }
    return functionOf(ast, node.arguments[0], around);
  }
  return undefined;
};

/** What a function hands back: an arrow's expression, or each `return` of its own body. */
const returnedBy = (fn: N): N[] => {
  if (fn.body.type !== "BlockStatement") {
    return [fn.body];
  }
  const found: N[] = [];
  walk(fn.body, {
    enter(node: N) {
      if (isFunction(node)) {
        this.skip();
      } else if (node.type === "ReturnStatement" && node.argument) {
        found.push(node.argument);
      }
    },
  });
  return found;
};

const givenByName = new WeakMap<object, Map<string, N[]>>();

/** The one place a file gives a property of this name a value that is no function written there, `void 0` aside. */
const givenOnce = (ast: N, name: string): N | undefined => {
  let all = givenByName.get(ast);
  if (!all) {
    all = new Map();
    givenByName.set(ast, all);
    for (const node of sitesOf(ast)) {
      if (node.type !== "AssignmentExpression" || node.operator !== "=") {
        continue;
      }
      const left = unwrap(node.left);
      const right = unwrap(node.right);
      const key = left.type === "MemberExpression" ? propertyName(left) : undefined;
      // `exports.onMessage = void 0` comes before the real one in what TypeScript compiles.
      if (!key || isFunction(right) || right.type === "UnaryExpression") {
        continue;
      }
      const known = all.get(key);
      if (known) {
        known.push(node);
      } else {
        all.set(key, [node]);
      }
    }
  }
  const found = all.get(name);
  return found?.length === 1 ? found[0] : undefined;
};

/**
 * What `function (e) { return t.apply(this, arguments); }` passes everything
 * to, as a compiler writes an async function: the checks are in `t`, and a
 * wrapper read for itself would be said to make none.
 */
const forwardsTo = (fn: N): N | undefined => {
  const only = fn.body.type === "BlockStatement" && fn.body.body.length === 1 && fn.body.body[0];
  const call = only && only.type === "ReturnStatement" && only.argument && unwrap(only.argument);
  const callee = call && call.type === "CallExpression" && unwrap(call.callee);
  return callee &&
    callee.type === "MemberExpression" &&
    propertyName(callee) === "apply" &&
    unwrap(call.arguments[1])?.name === "arguments"
    ? callee.object
    : undefined;
};

/**
 * The functions an expression stands for: `functionOf`'s, or what the file
 * says less directly. A function a factory returns
 * (`addEventListener("message", makeHandler(origin, done))`), through a second
 * factory too, and what a property was given elsewhere
 * (`this.handler = makeHandler(…)`, `exports.onMessage = onMessage`).
 */
export const functionsOf = (ast: N, node: N, around: N[], depth = 0): N[] => {
  node = unwrap(node);
  if (!node || depth > 3) {
    return [];
  }
  // A factory first: `handlerFor(callback)` returns the function that hears the event, and the callback hears its data.
  const callee = node.type === "CallExpression" && unwrap(node.callee);
  if (callee && !(callee.type === "MemberExpression" && propertyName(callee) === "bind")) {
    const factory = functionOf(ast, callee, around);
    const returned = factory
      ? returnedBy(factory).flatMap((value) => functionsOf(ast, value, pathTo(ast, value), depth + 1))
      : [];
    if (returned.length > 0) {
      return [...new Set(returned)];
    }
  }
  const direct = functionOf(ast, node, around);
  if (direct) {
    const target = forwardsTo(direct);
    return target ? functionsOf(ast, target, pathTo(ast, target), depth + 1) : [direct];
  }
  if (node.type === "Identifier") {
    const constant = constantOf(node, around);
    return constant ? functionsOf(ast, constant.value, constant.around, depth + 1) : [];
  }
  if (node.type === "MemberExpression") {
    const stored = storedIn(ast, node, around);
    const once = stored.length === 0 && givenOnce(ast, propertyName(node) ?? "");
    const given = once ? [{ value: once.right, path: pathTo(ast, once) }] : stored;
    return [...new Set(given.flatMap(({ value, path }) => functionsOf(ast, value, path, depth + 1)))];
  }
  return [];
};

/**
 * Walks a subtree with the path from the program down to each node, the node
 * last. `above` is the path to the root's parent. Returning false skips a
 * node's children.
 */
export const walkPath = (
  root: N,
  above: N[],
  visit: (node: N, path: N[]) => void | false
) => {
  const path = [...above];
  walk(root, {
    enter(node: N) {
      path.push(node);
      if (visit(node, path) === false) {
        path.pop();
        this.skip();
      }
    },
    leave(node: N) {
      if (path[path.length - 1] === node) {
        path.pop();
      }
    },
  });
};

const stores = new WeakMap<object, Map<string, { value: N; node: N; path?: N[] }[]>>();

const classAround = (path: N[]): N | undefined =>
  [...path].reverse().find((n) => n.type === "ClassBody");

/**
 * What the file writes to the property a member expression reads: `o.a = v`
 * for the same `o`, `this.q = v` in the same class. Found once for the file.
 */
export const storedIn = (ast: N, member: N, path: N[]): { value: N; path: N[] }[] => {
  const written = member.type === "MemberExpression" && !member.computed ? chain(member) : null;
  const object = written && unwrap(member.object);
  if (!object || (object.type !== "Identifier" && object.type !== "ThisExpression")) {
    return [];
  }
  let all = stores.get(ast);
  if (!all) {
    all = new Map();
    stores.set(ast, all);
    for (const node of sitesOf(ast)) {
      const left = node.type === "AssignmentExpression" && node.operator === "=" && chain(unwrap(node.left));
      if (!left) {
        continue;
      }
      const known = all.get(left);
      if (known) {
        known.push({ value: node.right, node });
      } else {
        all.set(left, [{ value: node.right, node }]);
      }
    }
  }
  // shortcut: `this` is matched inside a class body only, since a minifier's this.a is on every object; follow prototypes when ES5 bundles matter.
  const own = object.type === "ThisExpression" ? classAround(path) : lookup(object.name, path)?.binding;
  const same =
    object.type === "ThisExpression"
      ? (at: N[]) => classAround(at) === own
      : (at: N[]) => lookup(object.name, at)?.binding === own;
  if (!own) {
    return [];
  }
  // A bundle writes `e.exports` thousands of times: a path is built for a store when one is asked for, and five are enough.
  const found: { value: N; path: N[] }[] = [];
  for (const store of all.get(written!) ?? []) {
    const path = (store.path ??= pathTo(ast, store.node));
    if (same(path) && found.push({ value: store.value, path }) === 5) {
      break;
    }
  }
  return found;
};

// A method of this name is the built-in one far more often than the file's own.
const BUILT_IN_METHOD =
  /^(push|pop|shift|get|set|has|add|delete|then|catch|map|forEach|filter|find|reduce|some|every|call|apply|bind|on|off|emit|replace|test|match|slice|split|join|concat|includes|indexOf|send|open|close|write|append|remove|toString|assign|create|keys|values|entries|log|warn|error|next|resolve|reject|update|render|init|run|start|stop|load)$/;

const callSites = new WeakMap<object, Map<N, { node: N; path: N[] }[]>>();

/** Where the file calls a function it names, found once for the whole file. */
export const callsOf = (ast: N, fn: N): { node: N; path: N[] }[] => {
  let sites = callSites.get(ast);
  if (!sites) {
    sites = new Map();
    callSites.set(ast, sites);
    const { methods } = treeOf(ast);
    for (const node of sitesOf(ast)) {
      if (node.type !== "CallExpression") {
        continue;
      }
      const callee = unwrap(node.callee);
      // Most calls of a bundle are of a method no function of the file is named by: those need no path.
      const byName =
        callee.type === "Identifier" ||
        (callee.type === "MemberExpression" &&
          !BUILT_IN_METHOD.test(propertyName(callee) ?? "") &&
          methods.has(propertyName(callee) ?? ""));
      if (!byName) {
        continue;
      }
      const path = pathTo(ast, node);
      const called = functionOf(ast, callee, path);
      if (!called) {
        continue;
      }
      const known = sites.get(called);
      if (known) {
        known.push({ node, path });
      } else {
        sites.set(called, [{ node, path }]);
      }
    }
  }
  return sites.get(fn) ?? [];
};

/** An identifier that reads a value: not a property's name, not a key. */
export const isRead = (node: N, parent: N): boolean => {
  if (node.type !== "Identifier") {
    return false;
  }
  switch (parent?.type) {
    case "MemberExpression":
      return parent.object === node || parent.computed;
    case "Property":
    case "PropertyDefinition":
    case "MethodDefinition":
      return parent.value === node || (parent.computed && parent.key === node);
  }
  return true;
};
