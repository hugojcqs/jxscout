import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Position, Visitor } from "../walker";
import { N, isFunction, unwrap } from "../scope";

export const MODULE_ANALYZER_NAME = "module";

// Enough to say what a module is and where it leads: an icon library exports thousands of names.
const MAX_LISTED = 100;
// A file a bundler names its module by, where it kept the name.
const SOURCE_FILE = /\.(m?[jt]sx?|cjs|json|vue|svelte|css)$/;

interface Bundled {
  requires: string[];
  exports: string[];
  /** The name the module loads another by: webpack's third parameter, Turbopack's first. */
  loader?: string;
  turbopack: boolean;
}

const idOf = (node: N): string | undefined =>
  node?.type === "Literal" && (typeof node.value === "number" || typeof node.value === "string")
    ? String(node.value)
    : undefined;

// `() => import("./a.js")` under a path is a table of lazy pages, not of modules.
const isFactory = (node: N): boolean =>
  isFunction(node) &&
  node.params.length <= 3 &&
  !(node.params.length === 0 && node.body.type !== "BlockStatement");

const listed = (list: string[], name: string | undefined) => {
  if (name !== undefined && list.length < MAX_LISTED && !list.includes(name)) {
    list.push(name);
  }
};

/**
 * The modules a bundle is made of, one match each: its id, where it starts
 * and ends, the modules it loads and the names it exports. Read from the table
 * a bundler keeps them in: webpack and rspack (`{id: function (module,
 * exports, require) {…}}`, in a chunk or beside the runtime), Turbopack
 * (`[script, id, function, …]`) and esbuild (`{"path/to/file.js"(exports,
 * module) {…}}`). Rollup, Vite and rolldown merge their modules into one
 * scope and leave no table to read.
 */
const moduleAnalyzerBuilder = (args: AnalyzerParams, matchesReturn: AnalyzerMatch[]): Visitor => {
  const bundled = new Map<N, Bundled>();
  const loaders = new Set<string>();

  const add = (ids: string[], fn: N, bundler: string) => {
    const turbopack = bundler === "turbopack";
    const loader = fn.params[turbopack ? 0 : 2];
    const found: Bundled = {
      requires: [],
      exports: [],
      loader: loader?.type === "Identifier" ? loader.name : undefined,
      turbopack,
    };
    bundled.set(fn, found);
    if (found.loader) {
      loaders.add(found.loader);
    }
    const end = args.position(fn.end);
    for (const id of ids) {
      matchesReturn.push({
        filePath: args.filePath,
        analyzerName: MODULE_ANALYZER_NAME,
        value: id,
        start: args.position(fn.start),
        end,
        tags: { [`bundler-${bundler}`]: true },
        extra: { end_line: end.line, bytes: fn.end - fn.start, requires: found.requires, exports: found.exports },
      });
    }
  };

  /** The bundler whose chunk this call hands in, when it is one. */
  const pushOf = (call: N): string | undefined => {
    const callee = call?.type === "CallExpression" && call.callee;
    const first = callee && call.arguments.length === 1 && call.arguments[0];
    if (!first || callee.type !== "MemberExpression" || callee.property.name !== "push" || first.type !== "ArrayExpression") {
      return undefined;
    }
    const target = args.source.slice(callee.object.start, Math.min(callee.object.end, callee.object.start + 300));
    if (target.includes("TURBOPACK")) {
      return "turbopack";
    }
    // webpack's chunk starts with the ids of the chunks it holds.
    const chunks = first.elements[0];
    if (chunks?.type !== "ArrayExpression" || !chunks.elements.every(idOf)) {
      return undefined;
    }
    return /rspack/i.test(target) ? "rspack" : "webpack";
  };

  /** The module a call sits in whose loader has this name, unless a function between them took the name. */
  const around = (name: string, ancestors: N[]): Bundled | undefined => {
    for (let i = ancestors.length - 2; i >= 0; i--) {
      const fn = ancestors[i];
      if (!isFunction(fn)) {
        continue;
      }
      const found = bundled.get(fn);
      if (found?.loader === name) {
        return found;
      }
      // shortcut: a `var` of the loader's name inside the module is not seen, read the scope when a wrong id shows up.
      if (fn.params.some((param: N) => param.type === "Identifier" && param.name === name)) {
        return undefined;
      }
    }
    return undefined;
  };

  return {
    // {123: function (e, t, n) {…}}
    ObjectExpression(node: N, ancestors: N[]) {
      const parent = ancestors[ancestors.length - 2];
      const pushed =
        parent?.type === "ArrayExpression" && parent.elements[1] === node
          ? pushOf(ancestors[ancestors.length - 3])
          : undefined;
      const entries: [string, N][] = [];
      for (const property of node.properties) {
        if (property.type !== "Property" || property.computed || !isFactory(property.value)) {
          return;
        }
        // In a chunk any key is an id; elsewhere a number or a path tells a table from an object of handlers.
        const id = idOf(property.key) ?? (pushed ? property.key.name : undefined);
        if (id === undefined || !(pushed || /^\d+$|\//.test(id))) {
          return;
        }
        entries.push([id, property.value]);
      }
      // esbuild wraps each module alone, under its file's path.
      const alone = entries.length === 1 && SOURCE_FILE.test(entries[0][0]);
      if (entries.length === 0 || parent?.type === "Property" || !(pushed || alone || entries.length > 1)) {
        return;
      }
      for (const [id, fn] of entries) {
        add([id], fn, pushed ?? (alone ? "esbuild" : "webpack"));
      }
    },
    // webpack 4: [function (e, t, n) {…}, …], the id is the place in the list
    ArrayExpression(node: N, ancestors: N[]) {
      const parent = ancestors[ancestors.length - 2];
      const pushed =
        parent?.type === "ArrayExpression" && parent.elements[1] === node
          ? pushOf(ancestors[ancestors.length - 3])
          : undefined;
      const handed =
        parent?.type === "CallExpression" && parent.arguments[0] === node && isFunction(unwrap(parent.callee));
      const fns = node.elements.filter(Boolean);
      if (!(pushed || handed) || fns.length < (pushed ? 1 : 2) || !fns.every(isFactory)) {
        return;
      }
      node.elements.forEach((fn: N, id: number) => fn && add([String(id)], fn, pushed ?? "webpack"));
    },
    CallExpression(node: N, ancestors: N[]) {
      // Turbopack: [script, id, function, id, id, function, …], several ids for one function
      if (pushOf(node) === "turbopack") {
        let ids: string[] = [];
        for (const element of node.arguments[0].elements.slice(1)) {
          const id = idOf(element);
          if (id !== undefined) {
            ids.push(id);
            continue;
          }
          if (isFactory(element) && ids.length > 0) {
            add(ids, element, "turbopack");
          }
          ids = [];
        }
        return;
      }

      const callee = unwrap(node.callee);
      const how = callee.type === "MemberExpression" && !callee.computed ? callee.property.name : "";
      const name = (how ? callee.object : callee).name;
      if (!name || !loaders.has(name)) {
        return;
      }
      const found = around(name, ancestors);
      if (!found) {
        return;
      }
      const [first, second] = node.arguments;

      if (found.turbopack) {
        if (/^[irA]$/.test(how)) {
          listed(found.requires, idOf(first));
        }
        // t.s(["name", 0, value, "other", () => getter, …])
        if (how === "s" && first?.type === "ArrayExpression") {
          const elements = first.elements;
          for (let i = 0; i < elements.length; ) {
            const exported = idOf(elements[i++]);
            if (exported === undefined) {
              break;
            }
            listed(found.exports, exported);
            // A number says a value follows; otherwise a getter, and perhaps a setter.
            if (elements[i]?.type === "Literal") {
              i += 2;
            } else if (isFunction(elements[++i])) {
              i++;
            }
          }
        }
        return;
      }

      // n(123), n.t(123, 7), n.bind(n, 123)
      if (how === "" || how === "t") {
        listed(found.requires, idOf(first));
      } else if (how === "bind" && first?.name === name) {
        listed(found.requires, idOf(second));
      } else if (how === "d") {
        // n.d(t, {name: () => value}), and webpack 4's n.d(t, "name", function () {…})
        listed(found.exports, idOf(second));
        for (const property of second?.type === "ObjectExpression" ? second.properties : []) {
          listed(found.exports, property.key?.name ?? idOf(property.key));
        }
      }
    },
  };
};

const notAfter = (a: Position, b: Position) => a.line < b.line || (a.line === b.line && a.column <= b.column);

/** Says on every other match which module of the bundle it sits in, the innermost one. */
export const placeInModules = (matches: AnalyzerMatch[]) => {
  const modules = matches
    .filter((match) => match.analyzerName === MODULE_ANALYZER_NAME)
    .sort((a, b) => a.start.line - b.start.line || a.start.column - b.start.column);
  if (modules.length === 0) {
    return;
  }
  // The module around each module, or -1: a library built with webpack sits whole in one module of the application's.
  const outer: number[] = [];
  const open: number[] = [];
  modules.forEach((module, i) => {
    while (open.length > 0 && !notAfter(module.start, modules[open[open.length - 1]].end)) {
      open.pop();
    }
    outer.push(open.length > 0 ? open[open.length - 1] : -1);
    open.push(i);
  });

  for (const match of matches) {
    if (match.analyzerName === MODULE_ANALYZER_NAME) {
      continue;
    }
    // The last module that starts at or before the match, then outwards until one holds it.
    let low = 0;
    let high = modules.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (notAfter(modules[middle].start, match.start)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    let i = low - 1;
    while (i >= 0 && !notAfter(match.start, modules[i].end)) {
      i = outer[i];
    }
    if (i >= 0) {
      match.extra = { ...match.extra, module: modules[i].value };
    }
  }
};

export { moduleAnalyzerBuilder };
