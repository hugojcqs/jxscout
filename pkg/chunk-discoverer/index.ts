import * as fs from "fs";
import { discoverBundleChunks, parseBundle } from "./discoverer/discoverer";
import { discoverReferences } from "./discoverer/references";

function parseArgs(): {
  path: string;
  bruteForceLimit: number;
  googleLazyChunks: boolean;
} {
  const [path, bruteForceLimitArg, googleLazyChunksArg] =
    process.argv.slice(2);

  if (!path || !bruteForceLimitArg) {
    throw new Error("Both path and brute force limit arguments are required.");
  }

  const bruteForceLimit = parseInt(bruteForceLimitArg, 10);
  if (isNaN(bruteForceLimit)) {
    throw new Error("Brute force limit must be a valid number.");
  }

  return {
    path,
    bruteForceLimit,
    googleLazyChunks: googleLazyChunksArg === "true",
  };
}

function readFile(path: string): string {
  return fs.readFileSync(path, "utf-8");
}

try {
  const { path, bruteForceLimit, googleLazyChunks } = parseArgs();

  const code = readFile(path);
  // Control bytes are no source text, as in a body saved still compressed: the
  // tolerant parser spends a quarter of a minute on three megabytes of it.
  if (/[\x00-\x08\x0e-\x1f]/.test(code.slice(0, 1024))) {
    process.exit(0);
  }

  const bundle = parseBundle(code);

  discoverBundleChunks(bundle, bruteForceLimit, googleLazyChunks).forEach(
    (chunk) => console.log(chunk)
  );
  // Marked, since the caller resolves a reference and guesses where a chunk is.
  discoverReferences(code, bundle.ast).forEach((reference) =>
    console.log(`ref:${reference}`)
  );

  process.exit(0);
} catch (error) {
  // Log the error and exit with error code
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
