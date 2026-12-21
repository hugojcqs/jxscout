import { describe, it, expect } from "vitest";
import { analyzeFile } from "./analyzer";
import path from "path";
import fs from "fs";

// Every match from analyzeFile must carry a file-category-<x> tag derived
// from the file name (vendor/app/inline).

function withFixture(name: string, content: string): string {
  const dir = path.join(__dirname, "tests", "file-category", "files");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

describe("analyzeFile tags for the whole file", () => {
  it("tags a bucket and an internal address, and no public host", () => {
    const p = withFixture(
      "hosts.js",
      `const a = "https://my-bucket.s3.eu-west-1.amazonaws.com/uploads/";\nconst b = "http://10.0.3.17:8080/admin";\nconst c = "https://api.example.com/v1";\n`
    );
    const tags = (line: number) =>
      analyzeFile(p, ["robust-paths"]).find((m) => m.start.line === line)!.tags;
    expect(tags(1)["cloud-storage"]).toBe(true);
    expect(tags(2)["internal-host"]).toBe(true);
    expect(tags(3)["cloud-storage"] ?? tags(3)["internal-host"]).toBeUndefined();
  });

  it("says a file is obfuscated, and says nothing of a plain one", () => {
    const names = Array.from({ length: 25 }, (_, i) => `var _0x${(4096 + i).toString(16)}a = ${i};`);
    const hidden = analyzeFile(withFixture("hidden.js", names.join("\n")), ["sink"]);
    expect(hidden.find((m) => m.analyzerName === "obfuscation")?.value).toBe("string-array");
    const plain = analyzeFile(withFixture("plain.js", `el.innerHTML = x;\n`), ["sink"]);
    expect(plain.some((m) => m.analyzerName === "obfuscation")).toBe(false);
  });

  it("takes escaped ASCII for hidden strings, and not a translation's letters", () => {
    const kinds = (text: string) =>
      analyzeFile(withFixture("escapes.js", `var s = "${text.repeat(400)}";\n`), ["sink"])
        .filter((m) => m.analyzerName === "obfuscation")
        .map((m) => m.value);
    expect(kinds("\\x61\\x70\\x69")).toEqual(["escaped-strings"]);
    expect(kinds("f\\xf6r \\xe5r ")).toEqual([]);
  });

  it("says a file was decoded from the line the pipeline leaves above it", () => {
    const decoded = analyzeFile(withFixture("decoded.js", `// jxscout: decoded by webcrack\nel.innerHTML = x;\n`), ["sink"]);
    expect(decoded.find((m) => m.analyzerName === "obfuscation")?.tags.deobfuscated).toBe(true);
  });

  it("cuts a value too long to read in a list", () => {
    // A constant written to a sink is no sink: the value has to be somebody's.
    const p = withFixture("long.js", `el.innerHTML = x + "${"a".repeat(1000)}";\n`);
    expect(analyzeFile(p, ["sink"])[0].value.length).toBe(401);
  });
});

describe("analyzeFile file-category tags", () => {
  it("tags matches from app files with file-category-app", () => {
    const p = withFixture("dashboard.js", `const url = "/api/users";\n`);
    const matches = analyzeFile(p, ["robust-paths"]);
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      expect(m.tags["file-category-app"]).toBe(true);
      expect(m.tags["file-category-vendor"]).toBeUndefined();
    }
  });

  it("tags matches from vendor files with file-category-vendor", () => {
    const p = withFixture("lodash.min.js", `const url = "/api/users";\n`);
    const matches = analyzeFile(p, ["robust-paths"]);
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      expect(m.tags["file-category-vendor"]).toBe(true);
    }
  });

  it("tags matches from inline files with file-category-inline", () => {
    const p = withFixture("inline_1.js", `const url = "/api/users";\n`);
    const matches = analyzeFile(p, ["robust-paths"]);
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      expect(m.tags["file-category-inline"]).toBe(true);
    }
  });
});
