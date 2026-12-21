# jxscout

The JavaScript of the hosts in scope, saved, unpacked and analysed, served to
an agent over the Model Context Protocol.

This branch is jxscout cut down to that one use. It has no proxy plugin, no
terminal interface, no VS Code extension and no listening port: an MCP client
starts `jxscout mcp`, and the agent drives it with seven tools.

## What it does

`ingest` fetches a page or a script, and a pipeline follows what it finds:

1. the scripts the page loads and its inline scripts are saved, with the code
   in its attributes (`onclick=`, `href="javascript:"`) and its
   Content-Security-Policy,
2. each file is beautified with oxfmt, one statement to a line, since the
   tools give lines and a bundle as served is one line of megabytes,
3. each script is searched for the scripts it can load and for its source map;
   those go back to step 2, and a source map is reversed into its original
   files,
4. every script and every original file is analysed (requests, paths, hosts,
   secrets, sources, sinks, message handlers and more), one row per match with
   its file and line.

The steps run in the background, from a queue kept in SQLite, so they survive a
restart and `overview` can say how much is left. A file of a megabyte or more
is formatted, searched for chunks or analysed alone, never beside another such
file: one takes up to 250 times its size in memory, about 1.8 GB for a 7.6 MB
bundle.

### Where scripts are found

| Where | What |
|---|---|
| a page | `<script src>`, module preloads, script prefetches, an import map, Astro islands, inline scripts, and the state a framework hands the page as JSON (`__NEXT_DATA__`), whose build id places Next.js's `_buildManifest.js` |
| a bundler's chunk table | webpack, Vite, Next.js, Turbopack; Closure with `--google-lazy-chunks` |
| a script's own code | `import()`, static `import` and `export from`, `new Worker`, `importScripts`, `serviceWorker.register`, a Workbox precache list, a `<script>` the code creates, `$.getScript`, Next.js flight data, a Remix manifest, `System.import` and `System.register`, RequireJS `require`, `define` and `require.config`, a module federation remote |
| a build manifest | `asset-manifest.json`, `ngsw.json` and `.vite/manifest.json`, tried beside each page and at the root |
| a source map | the `sourceMappingURL` comment, the `SourceMap` response header, `<script>.map`; a source the map names without its content is asked for beside the map, 200 per map at most |

Every URL found is written to one table with what became of it, and requested
once. `fetches` reads that table: a chunk answered `http_403` needs a session,
one answered `not_javascript` was a single-page app's index page, and so on.

A query string after `.js` is taken for a cache buster and dropped, so a new
build replaces the old file. Anywhere else it chooses the content
(`load-scripts.php?load=a`) and each value is a file of its own.

A file the parser could not read whole has a `parse-error` match on the line
where it stopped: its other matches are incomplete. It is tagged `binary` when
the body is no text at all, as a response saved still compressed: decode it and
`ingest` it again. An analyzer that failed on a file has an `analyzer-error`
match naming it: that file has no more matches of that analyzer, and all of the
others'. A file whose names and
strings are hidden has an `obfuscation` match on its first line: few matches
there say little.

With [webcrack](https://github.com/j4k0xb/webcrack) on `PATH`, a file whose
strings sit in an encoded array (`string-array`, what obfuscator.io writes) is
decoded in place and analysed again: its match is then tagged `deobfuscated`,
the file starts with `// jxscout: decoded by webcrack`, and its names stay as
they were (`_0x3f2a1c`). webcrack runs the file's own decoder to do it, in a V8
isolate with no access to the machine. Without webcrack, when it fails or after
two minutes, the file stays as it came.

### Bundles and their modules

A bundle stays one file, and a `module` match marks each module in it: its id
as the value, the line it starts on, and in `extra` the line it ends on
(`end_line`), its size, the ids it loads (`requires`) and the names it exports
(`exports`). `matches(analyzer=["module"], file=…)` is the bundle's table of
contents, and `read` with `offset` and `limit` opens one module. An id a module
requires is often in another chunk: `matches(analyzer=["module"],
value="95155")` finds it in every saved file. Every other match inside a module
names it in `extra.module`.

The table a bundler keeps is read for webpack and rspack (chunks, the runtime's
own table, webpack 4's lists), Turbopack and esbuild, tagged `bundler-webpack`,
`-rspack`, `-turbopack` and `-esbuild`. Where the bundler left a module's path
as its id (esbuild, a development build), the matches inside take their
category from that path. Rollup, Vite and rolldown merge their modules into one
scope and leave no table: their chunks have no `module` match. The modules are
not written out as files, and their `require` calls are not renamed.

`<script>.map` is a guess. Once three scripts of a directory have no map and
none has one, the rest of that directory is not asked.

### What the analyzers say

| Analyzer | A match | Tags to filter on |
|---|---|---|
| `request` | one call that sends a request (`fetch`, `axios`, `$.ajax`, `XMLHttpRequest`, `sendBeacon`, `WebSocket`, `EventSource`), as `POST /api/v2/orders/{id}/refund`; `extra` has the body keys, the header names and the query keys. A call that writes its method and takes its URL from somewhere the file does not show is a row too, with the URL as the code writes it: `DELETE {routes.session}` | `method-post`, `api-fetch`, `url-unknown` |
| `sink` | a place where a value becomes HTML, code, a navigation, a URL attribute or a template, in plain DOM, jQuery, Lit, a router's `push` and `navigate`, and the code React, Vue, Angular and Svelte compile to; in a `.vue` or `.svelte` file, `v-html` and `{@html}` too; a Trusted Types policy that passes its input through; a write to `localStorage` or `sessionStorage` when the value comes from a source other than storage, or when the key names a credential (`token`, `jwt`, `session`, `auth`) | `sink-html`, `sink-code`, `sink-navigation`, `sink-trust-bypass`, `sink-storage`, `tainted`, `sanitized`, `fixed-origin` |
| `source` | a read of what an attacker can set: the URL, `window.name`, the referrer, storage, a cookie, a router's query and parameters | `source-url`, `source-route` |
| `message-listener` | a `message` handler, with how it checks the sender and the sinks its code reaches; the `origin-` tags are set on a window's handler alone, since a worker's or a port's message has no origin to check. A handler a factory returns (`addEventListener("message", makeHandler(done))`) or a property holds (`this.heard = …`) is followed in the same file; `extra.origin` is `unknown` when the file does not say which function it is | `target-window`, `origin-none`, `origin-weak`, `origin-checked`, `handler-sink` |
| `route` | a page of the application, from a React Router, Vue Router or Angular route table, a `<Route>` or Next.js's build manifest; `extra` has its guards, its `meta` keys and the chunk it loads. Each is a page to `ingest` | `route-dynamic`, `guarded` |
| `access-check` | a role or a permission the code compares against, as `admin` or `orders:refund` | |
| `csp` | a page's Content-Security-Policy and what it leaves open, in the page's inline files | `csp-none`, `csp-report-only`, `csp-unsafe-inline`, `csp-unsafe-eval`, `csp-wildcard` |
| `module` | one module of a bundle, by its id; see above | `bundler-webpack`, `bundler-rspack`, `bundler-turbopack`, `bundler-esbuild` |
| `postmessage` | a message sent | `target-origin-wildcard` |
| `robust-paths` | a path or a URL in a string, a template or a concatenation | |
| `regex` | a regular expression; `url-pattern` on the few that judge a URL, a host or an origin | `url-pattern` |
| `secrets` | a key or a token, one match per place, each rule that fired as a tag | `secret-type-…` |

`tainted` on a sink means a source reaches it: directly, through a variable, or
as the argument of a call to the function the sink is in, within one file;
`extra.from` names the source and `extra.via` the way. `sanitized` means the
value went through `DOMPurify.sanitize` or the like first. A sink without
`tainted` is not cleared: its value may come from another file, or through a
library's own function. `fixed-origin` on a navigation, a URL attribute or a
script URL means the code writes the start of the URL (`extra.starts`), and
that start keeps it on one origin: `"/users/" + id`, `"#" + tab`,
`"https://api.example.com/" + path`. It is no open redirect; the rest of the
URL may still be the visitor's. `"/" + x` is not tagged: it is `//evil.example`
when `x` says so.

A constant given once in the same file is put in the paths that use it, so
`` `${API}/orders/${id}` `` reads `/api/v2/orders/{id}`. A request made through
`axios.create({baseURL})` or through the file's own wrapper around `fetch` has
the client's base and headers, tagged `via-wrapper` for a wrapper.

Every match also says what its file is (`file-category-app`, `-vendor`,
`-inline`, `-unknown`), from the file's name, a `node_modules/` in a source
map's path, or a licence banner. A value that names a bucket is tagged
`cloud-storage`, one that names a private address `internal-host`.

## Requirements

- Go 1.24 or later and a C compiler, to build (SQLite is linked in),
- [bun](https://bun.sh) and [oxfmt](https://oxc.rs/docs/guide/usage/formatter) on `PATH`, to run,
- optionally [webcrack](https://github.com/j4k0xb/webcrack) on `PATH`, to decode
  obfuscated files. It needs Node.js 22 or 24, not bun: its sandbox is a
  native module of V8.

```sh
go build -o jxscout ./cmd/jxscout
bun install -g oxfmt
npm install -g webcrack   # optional
```

## Run

```sh
jxscout mcp --project-name acme --scope 'app.example.com,*.cdn.example.com'
```

`--scope` is required. It lists the hosts jxscout may send a request to, exact
or with `*`. Everything else is refused before any request is sent: a URL given
to `ingest`, a script a page names, a chunk, a source map, and each hop of a
redirect. There is no tool that changes the scope; it is set by whoever starts
the server.

| Flag | Default | |
|---|---|---|
| `--project-name` | `default` | files in `~/jxscout/<project>`, database in `~/.jxscout/<project>` |
| `--scope` | none, required | hosts, comma separated |
| `--rate-limit` | `2` | requests per second to the targets |
| `--concurrency` | `5` | workers of each step; files of a megabyte or more still go one at a time |
| `--chunk-brute-force-limit` | `3000` | chunks tried at most when a bundle names them by number alone |
| `--google-lazy-chunks` | off | also look for the lazy chunks of Closure bundles |
| `--debug` | off | log every step on standard error |

In an MCP client's configuration:

```json
{
  "mcpServers": {
    "jxscout": {
      "command": "jxscout",
      "args": ["mcp", "--project-name", "acme", "--scope", "app.example.com"]
    }
  }
}
```

The server speaks the handshake revisions of the protocol (`2024-11-05` to
`2025-11-25`) and the stateless one (`2026-07-28`).

## Tools

| Tool | |
|---|---|
| `overview` | the scope, the files by kind and host, the matches by analyzer, and what the pipeline still has to do |
| `ingest` | fetch a URL in scope and what it loads, with optional request headers; with `body`, analyse an answer already held and request only what it loads; the body is text, so one recorded compressed is decoded first, and is refused otherwise. An error page is kept: it often loads the whole application |
| `fetches` | every URL jxscout was led to and its outcome, by outcome, source or URL |
| `files` | the saved files: kind, host, the URL they came from, number of matches |
| `matches` | what the analyzers found, by analyzer, host, file, value or tag; `unique` for one item per value; `new_since` for what a host first showed from a date on, which is what a deploy added |
| `read` | lines of a saved file, numbered |
| `search` | a regular expression over the saved files |

Every answer has the same shape:

```json
{"ok": true, "count": 50, "truncated": {"shown": 50, "total": 412, "next_offset": 50}, "note": null, "items": []}
```

`truncated` is `null` when nothing was left out. A failure is
`{"ok": false, "error": "<code>", "note": "<what to do>"}`. An argument a tool
does not have is refused, never dropped.

Headers given to `ingest` (a session's `Cookie`, an `Authorization`) are sent
with that URL and with what it loads from the same host, never to another host.

What a saved file holds is the target's text. An agent must treat it as data.

## Development

The chunk discovery, the source map reversal and the analyzers are TypeScript
in `pkg/`, bundled into the three `.js` files the Go modules embed:

```sh
make install   # bun install
make build     # rebuild the embedded bundles after a change in pkg/
go test ./...
bun run vitest run --pool=threads
```

`go test ./internal/mcp` runs the whole pipeline against a local server when
bun and oxfmt are on `PATH`, and decodes an obfuscated script when webcrack
is too; it skips each of the two tests otherwise.

## Credits and licence

A fork of [francisconeves97/jxscout](https://github.com/francisconeves97/jxscout)
by way of [herraristotle/jxscout](https://github.com/herraristotle/jxscout).
GPL-3.0, see `COPYING`.

Use it only on systems you are allowed to test.
