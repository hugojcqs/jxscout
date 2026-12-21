import { Program } from "acorn";
import { is } from "estree-toolkit";
import { Node } from "estree-toolkit/dist/generated/types";

// Cheap test before the traverse, which costs seconds on a multi-MB bundle.
const MARKERS =
  /\bimport\b|\bexport\b|Worker\s*\(|importScripts|serviceWorker|revision|__next_f|__(remix|reactRouter)Manifest|System\.(import|register)|\b(require|requirejs|define)\s*\(\s*(["'][^"']*["']\s*,\s*)?\[|\brequire(js)?\.config|remoteEntry|getScript|\.src\s*=\s*["'`]|setAttribute\(\s*["']src/;

const SCRIPT = /\.[mc]?js(\?|$)/;

// Next.js names a route's client chunks in the data it streams to the page.
const FLIGHT_CHUNK = /static\/chunks\/[^"'\\\s,\]]+?\.js/g;

// AMD's own names, and plugin ids as text!template.html, are not files.
const NOT_A_MODULE = /^(require|exports|module)$|!/;

// A string the code holds as it is: a literal, or a template without holes.
const text = (node: Node | null | undefined): string | undefined => {
  if (is.literal(node)) {
    return typeof node.value === "string" ? node.value : undefined;
  }
  if (is.templateLiteral(node) && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  // new URL("./worker.js", import.meta.url), as bundlers ask workers to be written.
  if (
    is.newExpression(node) &&
    is.identifier(node.callee) &&
    node.callee.name === "URL"
  ) {
    return text(node.arguments[0]);
  }
  return undefined;
};

/**
 * Every node of a tree in the order written, to the visitor of its type.
 * Not estree-toolkit's traverse: it builds a path object for each node, a
 * gigabyte and three quarters of the time on a large bundle, and the visitors
 * below read the node alone.
 */
const visit = (
  root: Node,
  visitors: Record<string, (path: { node: any }) => void>
) => {
  // A stack and not recursion: a long chain of `+` nests deeper than calls can.
  const stack: any[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    visitors[node.type]?.({ node });
    const from = stack.length;
    for (const key in node) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const element of child) {
          if (typeof element?.type === "string") {
            stack.push(element);
          }
        }
      } else if (typeof child?.type === "string") {
        stack.push(child);
      }
    }
    // The first child is taken first.
    for (let i = from, j = stack.length - 1; i < j; i++, j--) {
      [stack[i], stack[j]] = [stack[j], stack[i]];
    }
  }
};

/**
 * The script URLs a script names in a way no bundler table holds: import()
 * and static imports, workers, importScripts, a service worker and its
 * precache list. They are returned as written, for the caller to resolve
 * against the script's own URL as a browser does.
 */
export const discoverReferences = (code: string, ast: Program): string[] => {
  if (!MARKERS.test(code)) {
    return [];
  }

  const found = new Set<string>();

  // A module specifier is a URL only when it says so: "react" is a package.
  const addSpecifier = (node: Node | null | undefined) => {
    const value = text(node);
    if (value && /^(\.{0,2}\/|https?:\/\/)/.test(value)) {
      found.add(value);
    }
  };
  // These take a URL, relative to the script even with no ./ in front.
  const addURL = (node: Node | null | undefined) => {
    const value = text(node);
    if (value) {
      found.add(value);
    }
  };
  const addScript = (node: Node | null | undefined) => {
    const value = text(node);
    if (value && SCRIPT.test(value)) {
      found.add(value);
    }
  };

  const key = (property: Node): string | undefined =>
    is.property(property) && !property.computed
      ? is.identifier(property.key)
        ? property.key.name
        : text(property.key)
      : undefined;
  const get = (object: Node | null | undefined, name: string) =>
    is.objectExpression(object)
      ? object.properties.find((property) => key(property) === name)
      : undefined;
  const valueOf = (property: Node | undefined) =>
    is.property(property) ? property.value : undefined;

  // RequireJS: an id is a file under baseUrl, named without its .js. A dependency
  // that is already a URL is loaded as written; a configured path always gets its .js.
  // shortcut: baseUrl is read from a config in the same file only, pass it between files when AMD sites show misses.
  let baseUrl: string | undefined;
  const moduleFiles: string[] = [];
  const addModule = (id: string | undefined, configured = false) => {
    if (!id || NOT_A_MODULE.test(id)) {
      return;
    }
    const absolute = /^((https?:)?\/)?\//.test(id);
    if (!configured && (absolute || SCRIPT.test(id))) {
      found.add(id);
      return;
    }
    const file = SCRIPT.test(id) ? id : `${id}.js`;
    if (absolute) {
      found.add(file);
    } else {
      moduleFiles.push(file);
    }
  };

  const flight = code.includes("__next_f");
  const routes = /__(remix|reactRouter)Manifest/.test(code);

  visit(ast as unknown as Node, {
    Literal(path) {
      const value = path.node?.value;
      if (typeof value !== "string") {
        return;
      }
      if (flight && value.includes("static/chunks/")) {
        // shortcut: an assetPrefix on another host or a basePath is not known here, read it from the page's own script URLs when such a site shows 404s.
        for (const chunk of value.match(FLIGHT_CHUNK) ?? []) {
          found.add(`/_next/${chunk}`);
        }
      }
      // Module federation: "shop@https://shop.example/remoteEntry.js".
      if (/remoteEntry\.js(\?|$)/.test(value)) {
        found.add(value.replace(/^[\w$-]+@(?=(https?:)?\/)/, ""));
      }
    },
    AssignmentExpression(path) {
      // script.src = "/late.js"
      // shortcut: resolved against the script, a browser resolves it against the page, the two differ for a relative URL only.
      const left = path.node?.left;
      if (
        is.memberExpression(left) &&
        !left.computed &&
        is.identifier(left.property) &&
        left.property.name === "src"
      ) {
        addScript(path.node?.right);
      }
    },
    ImportExpression(path) {
      addSpecifier(path.node?.source);
    },
    ImportDeclaration(path) {
      addSpecifier(path.node?.source);
    },
    ExportAllDeclaration(path) {
      addSpecifier(path.node?.source);
    },
    ExportNamedDeclaration(path) {
      addSpecifier(path.node?.source);
    },
    NewExpression(path) {
      const callee = path.node?.callee;
      if (
        is.identifier(callee) &&
        (callee.name === "Worker" || callee.name === "SharedWorker")
      ) {
        addURL(path.node?.arguments[0]);
      }
    },
    CallExpression(path) {
      const callee = path.node?.callee;
      const args = path.node?.arguments ?? [];
      if (is.identifier(callee) && callee.name === "importScripts") {
        args.forEach(addURL);
      }
      // require(["app/main"], …), define("name", ["./dep"], …)
      if (
        is.identifier(callee) &&
        /^(require|requirejs|define)$/.test(callee.name)
      ) {
        const list = args.find((arg: Node) => is.arrayExpression(arg));
        if (is.arrayExpression(list) && args.indexOf(list) <= 1) {
          list.elements.forEach((element) => addModule(text(element)));
        }
      }
      if (
        is.memberExpression(callee) &&
        !callee.computed &&
        is.identifier(callee.property)
      ) {
        const object = is.identifier(callee.object) ? callee.object.name : "";
        const method = callee.property.name;
        if (object === "System" && method === "import") {
          addSpecifier(args[0]);
        }
        if (object === "System" && method === "register") {
          const list = args.find((arg: Node) => is.arrayExpression(arg));
          if (is.arrayExpression(list)) {
            list.elements.forEach(addSpecifier);
          }
        }
        if (/^(require|requirejs)$/.test(object) && method === "config") {
          baseUrl = text(valueOf(get(args[0], "baseUrl"))) ?? baseUrl;
          const paths = valueOf(get(args[0], "paths"));
          if (is.objectExpression(paths)) {
            for (const property of paths.properties) {
              // A path may list fallbacks: ["//cdn/lib.min", "lib/local"].
              const value = valueOf(property);
              (is.arrayExpression(value) ? value.elements : [value]).forEach(
                (element) => addModule(text(element), true)
              );
            }
          }
        }
        if (method === "getScript") {
          addURL(args[0]);
        }
        if (method === "setAttribute" && text(args[0]) === "src") {
          addScript(args[1]);
        }
      }
      if (
        is.memberExpression(callee) &&
        is.identifier(callee.property) &&
        callee.property.name === "register" &&
        is.memberExpression(callee.object) &&
        is.identifier(callee.object.property) &&
        callee.object.property.name === "serviceWorker"
      ) {
        addURL(path.node?.arguments[0]);
      }
    },
    ObjectExpression(path) {
      // Workbox's precache list: [{url: "/static/a.js", revision: "…"}, …].
      const url = text(valueOf(get(path.node, "url")));
      if (url && get(path.node, "revision") && SCRIPT.test(url)) {
        found.add(url);
      }
      // Remix and React Router: every route's {module: "/build/routes/x.js", imports: […]}.
      if (routes) {
        addScript(valueOf(get(path.node, "module")));
        const imports = valueOf(get(path.node, "imports"));
        if (is.arrayExpression(imports)) {
          imports.elements.forEach(addScript);
        }
      }
    },
  });

  // Without a baseUrl an id is relative to the page, which is not known here: only ./ ids are safe.
  for (const file of moduleFiles) {
    if (file.startsWith(".")) {
      found.add(file);
    } else if (baseUrl !== undefined) {
      found.add(`${baseUrl.replace(/\/?$/, "/")}${file}`);
    }
  }

  return [...found];
};
