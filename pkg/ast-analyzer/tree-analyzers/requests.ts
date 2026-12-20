import { AnalyzerMatch, AnalyzerParams } from "../types";
import { Visitor } from "../walker";
import {
  N,
  bare,
  chain,
  constantOf,
  field,
  isFunction,
  keysOf,
  declared,
  propertyName,
  resolve,
  stringOf,
  unwrap,
  walkPath,
} from "../scope";

export const REQUEST_ANALYZER_NAME = "request";

const HTTP_METHOD = /^(get|post|put|patch|delete|head|options)$/i;
const WITH_BODY = /^(post|put|patch)$/i;
const MIME = /^(application|text|image|audio|video|font|multipart|model|message)\//;
// A path, a URL, or a base the file does not give followed by a path.
const PATH = /^(?:[a-z][a-z0-9+.-]*:)?\/\/|^\.{0,2}\/|^\{[^}]*\}\/|^[\w-]+\/[\w{-]/i;

interface Parts {
  body?: N;
  headers?: N;
  query?: N;
}

/** An object the code writes out, in place or under a name bound once. */
const objectOf = (node: N, around: N[]): N | undefined => {
  node = unwrap(node);
  if (node?.type === "ObjectExpression") {
    return node;
  }
  const constant = constantOf(node, around);
  return constant?.value?.type === "ObjectExpression" ? constant.value : undefined;
};

/** The keys a body, a header set or a query is built with. */
const keys = (node: N, around: N[], depth = 0): string[] | undefined => {
  node = unwrap(node);
  if (!node || depth > 3) {
    return undefined;
  }
  if (
    (node.type === "CallExpression" && chain(node.callee) === "JSON.stringify") ||
    (node.type === "NewExpression" &&
      /^(URLSearchParams|FormData|Headers)$/.test(chain(node.callee) ?? ""))
  ) {
    return keys(node.arguments[0], around, depth + 1);
  }
  if (node.type === "Identifier") {
    const constant = constantOf(node, around);
    return constant && keys(constant.value, constant.around, depth + 1);
  }
  return keysOf(node);
};

const requestAnalyzerBuilder = (
  args: AnalyzerParams,
  matchesReturn: AnalyzerMatch[]
): Visitor => {
  const push = (
    node: N,
    around: N[],
    api: string,
    method: string,
    target: N,
    parts: Parts = {}
  ): boolean => {
    const url = resolve(target, around);
    // A wrapper that passes its argument on names no endpoint.
    if (!url.literal || !PATH.test(url.text) || MIME.test(url.text)) {
      return false;
    }
    const [path, search] = url.text.split(/\?(.*)/s);
    const query = [
      ...(search ?? "").split("&").map((pair) => pair.split("=")[0]),
      ...(keys(parts.query, around) ?? []),
    ].filter((key) => key && !key.startsWith("{"));
    const body = keys(parts.body, around);
    const headers = keys(parts.headers, around);
    const sent = objectOf(
      unwrap(parts.body)?.type === "CallExpression"
        ? unwrap(parts.body).arguments[0]
        : parts.body,
      around
    );
    const operation = stringOf(field(sent, "operationName"));
    method = method.toUpperCase();

    matchesReturn.push({
      filePath: args.filePath,
      analyzerName: REQUEST_ANALYZER_NAME,
      value: `${method} ${url.text}`,
      start: node.loc.start,
      end: node.loc.end,
      tags: {
        [`method-${method.toLowerCase()}`]: true,
        [`api-${api}`]: true,
        ...(url.resolved && { resolved: true }),
      },
      extra: {
        method,
        url: url.text,
        path,
        host: url.text.match(/^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]+)/i)?.[1],
        ...(query.length > 0 && { query: [...new Set(query)] }),
        ...(body && { body }),
        ...(headers && { headers }),
        ...(operation && { operation }),
      },
    });
    return true;
  };

  /** fetch(url, { method, body, headers }) and what is shaped like it. */
  const withOptions = (node: N, around: N[], api: string, target: N, options: N) => {
    const init = objectOf(options, around);
    const method = field(init, "method", "type");
    push(node, around, api, stringOf(method) ?? (method ? "?" : "GET"), target, {
      body: field(init, "body", "data"),
      headers: field(init, "headers"),
      query: field(init, "params"),
    });
  };

  return {
    NewExpression(node: N, around: N[]) {
      const name = chain(node.callee);
      if (name === "Request") {
        withOptions(node, around, "fetch", node.arguments[0], node.arguments[1]);
      } else if (name === "WebSocket" || name === "EventSource") {
        push(node, around, name.toLowerCase(), name === "WebSocket" ? "WS" : "GET", node.arguments[0]);
      }
    },
    CallExpression(node: N, around: N[]) {
      const callee = unwrap(node.callee);
      const list: N[] = node.arguments;
      const written = chain(callee);
      const name = written === null ? "" : bare(written);
      const method = callee.type === "MemberExpression" ? propertyName(callee) ?? "" : "";

      if (name === "fetch") {
        if (!declared("fetch", around) && unwrap(list[0])?.type !== "NewExpression") {
          withOptions(node, around, "fetch", list[0], list[1]);
        }
        return;
      }
      if (name === "navigator.sendBeacon") {
        push(node, around, "beacon", "POST", list[0], { body: list[1] });
        return;
      }
      const jquery = name.match(/^(?:\$|jQuery)\.(ajax|get|post|getJSON|getScript)$/)?.[1];
      if (jquery === "ajax") {
        const settings = objectOf(list[0], around) ?? objectOf(list[1], around);
        withOptions(node, around, "jquery", field(settings, "url") ?? list[0], settings);
        return;
      }
      if (jquery) {
        push(node, around, "jquery", jquery === "post" ? "POST" : "GET", list[0], {
          [jquery === "post" ? "body" : "query"]: list[1],
        });
        return;
      }
      // xhr.open("POST", url): its headers and its body are set by the calls that follow, in the same function.
      if (method === "open" && HTTP_METHOD.test(stringOf(list[0]) ?? "") && list[1]) {
        const headers: string[] = [];
        let body: N;
        const within = [...around].reverse().find((n) => isFunction(n)) ?? around[0];
        walkPath(within, [], (inner) => {
          if (inner.type !== "CallExpression" || unwrap(inner.callee).type !== "MemberExpression") {
            return;
          }
          const called = propertyName(unwrap(inner.callee));
          const header = called === "setRequestHeader" && stringOf(inner.arguments[0]);
          if (header) {
            headers.push(header);
          } else if (called === "send") {
            body ??= inner.arguments[0];
          }
        });
        if (push(node, around, "xhr", stringOf(list[0])!, list[1], { body }) && headers.length > 0) {
          matchesReturn[matchesReturn.length - 1].extra!.headers = headers;
        }
        return;
      }
      // axios({ url, method, data }), and any client configured the same way.
      const settings = objectOf(list[0], around);
      if (field(settings, "url")) {
        withOptions(node, around, "config", field(settings, "url"), settings);
        return;
      }
      // axios.post(url, data, config), http.get(url, { params }): a path is what tells them from map.get(key).
      if (HTTP_METHOD.test(method) && list[0]) {
        const config = objectOf(list[WITH_BODY.test(method) ? 2 : 1], around);
        push(node, around, "client", method, list[0], {
          body: WITH_BODY.test(method) ? list[1] : field(config, "data", "body"),
          headers: field(config, "headers"),
          query: field(config, "params"),
        });
      }
    },
  } as Visitor;
};

export { requestAnalyzerBuilder };
