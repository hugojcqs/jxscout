# jxscout

The JavaScript of the hosts in scope, saved, unpacked and analysed, served to
an agent over the Model Context Protocol.

This branch is jxscout cut down to that one use. It has no proxy plugin, no
terminal interface, no VS Code extension and no listening port: an MCP client
starts `jxscout mcp`, and the agent drives it with seven tools.

## What it does

`ingest` fetches a page or a script, and a pipeline follows what it finds:

1. the scripts the page loads and its inline scripts are saved,
2. each file is beautified with prettier,
3. each script is searched for the scripts it can load and for its source map;
   those go back to step 2, and a source map is reversed into its original
   files,
4. every script and every original file is analysed (requests, paths, hosts,
   secrets, sources, sinks, message handlers and more), one row per match with
   its file and line.

The steps run in the background, from a queue kept in SQLite, so they survive a
restart and `overview` can say how much is left.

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
where it stopped: its other matches are incomplete.

### What the analyzers say

| Analyzer | A match | Tags to filter on |
|---|---|---|
| `request` | one call that sends a request (`fetch`, `axios`, `$.ajax`, `XMLHttpRequest`, `sendBeacon`, `WebSocket`, `EventSource`), as `POST /api/v2/orders/{id}/refund`; `extra` has the body keys, the header names and the query keys | `method-post`, `api-fetch` |
| `sink` | a place where a value becomes HTML, code, a navigation, a URL attribute or a template, in plain DOM, jQuery, and the code React, Vue, Angular and Svelte compile to; in a `.vue` or `.svelte` file, `v-html` and `{@html}` too | `sink-html`, `sink-code`, `sink-navigation`, `tainted` |
| `source` | a read of what an attacker can set: the URL, `window.name`, the referrer, storage, a cookie, a router's query and parameters | `source-url`, `source-route` |
| `message-listener` | a `message` handler, with how it checks the sender and the sinks its code reaches | `origin-none`, `origin-weak`, `origin-checked`, `handler-sink` |
| `postmessage` | a message sent | `target-origin-wildcard` |
| `robust-paths` | a path or a URL in a string, a template or a concatenation | |
| `secrets` | a key or a token, one match per place, each rule that fired as a tag | `secret-type-…` |

`tainted` on a sink means a source reaches it inside the same function, directly
or through a variable; `extra.from` names the source. A sink without the tag is
not cleared: its value may come from another function or another file.

A constant given once in the same file is put in the paths that use it, so
`` `${API}/orders/${id}` `` reads `/api/v2/orders/{id}`.

## Requirements

- Go 1.24 or later and a C compiler, to build (SQLite is linked in),
- [bun](https://bun.sh) and [prettier](https://prettier.io) on `PATH`, to run.

```sh
go build -o jxscout ./cmd/jxscout
bun install -g prettier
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
| `--concurrency` | `5` | workers of each step |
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
| `ingest` | fetch a URL in scope and what it loads, with optional request headers |
| `fetches` | every URL jxscout was led to and its outcome, by outcome, source or URL |
| `files` | the saved files: kind, host, the URL they came from, number of matches |
| `matches` | what the analyzers found, by analyzer, host, file, value or tag; `unique` for one item per value |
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
bun and prettier are on `PATH`, and skips that one test otherwise.

## Credits and licence

A fork of [francisconeves97/jxscout](https://github.com/francisconeves97/jxscout)
by way of [herraristotle/jxscout](https://github.com/herraristotle/jxscout).
GPL-3.0, see `COPYING`.

Use it only on systems you are allowed to test.
