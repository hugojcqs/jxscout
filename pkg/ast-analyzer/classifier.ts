// Classification of JS assets into vendor / app / inline / unknown, from the
// file's name and, where the name says nothing, from how the file begins.
// Ported from jsrip (core/classifier.py) — vendor = bundled third-party
// library code, app = first-party application code worth deeper inspection,
// inline = scripts inlined into HTML.

export type FileCategory = "vendor" | "app" | "inline" | "unknown";

// Filename prefixes that are bundler/manifest artifacts, not app code.
// NOTE: compared against the lowercased filename, so keep these lowercase.
const VENDOR_FILENAME_PREFIXES = [
  "polyfills",
  "runtime",
  "framework",
  "webpack",
  "react-dom",
  "vendor",
  "chunk",
  "main-app",
  "_buildmanifest",
  "_ssgmanifest",
];

const VENDOR_NAME_RE =
  /^(es-module-shims|core-js|regenerator|lodash|moment|jquery|swiper|primeng|primeicons|angular|react|vue|ember|rxjs|zone\.?js|tslib|axios|d3|three|chart|highcharts|leaflet|mapbox)(?:[-_.@]|$)/i;

const NODE_MODULES_RE = /node_modules_/i;

// Webpack chunk naming quirks:
//   123-0abcd123.js     numeric id + content hash
//   0abcd1234.js        long hex hash name
//   0abcd12-1fabcde3.js hex-hex chunk id
const HASH_CHUNK_RE = /^\d{3,5}[-. ][0-9a-f]{8,}\.js$/i;
const PURE_HASH_RE = /^[0-9a-f]{8,}\.js$/i;
const HEX_HEX_CHUNK_RE = /^[0-9a-f]{6,}[-. ][0-9a-f]{6,}\.js$/i;

const INLINE_RE = /^inline_/i;

// Next.js gives a package of node_modules over 160 kB a chunk of its own, named by eight hex digits of the package's hash.
const NEXT_LIB_CHUNK_RE = /\/_next\/static\/chunks\/(?!\d+\.)[0-9a-f]{8}\.[0-9a-f]{16}\.js$/;
// A library keeps its licence at the top of the file it ships as.
const LICENCE_BANNER_RE = /^\s*\/\*[!*][^]{0,400}?(@license|licen[sc]e|copyright|\(c\))/i;

/** What a bundled module's id says of it, when the id is its path and not a number. */
export function classifyModule(id: string): FileCategory | undefined {
  if (/(^|\/)node_modules\//.test(id)) return "vendor";
  return /\/[^/]+\.(m?[jt]sx?|vue|svelte)$/.test(id) ? "app" : undefined;
}

export function classifyFileName(filePath: string, source = ""): FileCategory {
  const normalized = filePath.replace(/\\/g, "/");
  const name = normalized.split("/").pop() || "";
  if (INLINE_RE.test(name)) return "inline";
  // A file a source map gave back says where it came from.
  if (/(^|\/)node_modules\//.test(normalized)) return "vendor";
  if (NEXT_LIB_CHUNK_RE.test(normalized)) return "vendor";
  // Next.js keeps a route's own code under pages/ and app/, whatever the chunk is named: 404-26948649e5c1ab2f.js is the 404 page.
  if (/\/static\/chunks\/(pages|app)\//.test(normalized)) return "app";

  const lower = name.toLowerCase();
  for (const prefix of VENDOR_FILENAME_PREFIXES) {
    if (lower.startsWith(prefix)) return "vendor";
  }

  if (NODE_MODULES_RE.test(name)) return "vendor";
  if (VENDOR_NAME_RE.test(name)) return "vendor";
  // A bundler names a shared chunk by its hash, first-party or not: the name says nothing.
  if (HASH_CHUNK_RE.test(name) || PURE_HASH_RE.test(name) || HEX_HEX_CHUNK_RE.test(name)) {
    return LICENCE_BANNER_RE.test(source.slice(0, 600)) ? "vendor" : "unknown";
  }

  // Everything else is someone's code — including reversed-sourcemap
  // source paths like webpack://app/main.js or src/components/Foo.tsx.
  return "app";
}
