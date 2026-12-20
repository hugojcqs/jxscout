import path from "path";
import { describe, expect, it } from "vitest";
import { analyzeFile } from "../../analyzer";
import { AnalyzerMatch } from "../../types";

/**
 * Three small applications, built by their frameworks' own toolchains
 * (apps/, rebuilt with apps/build.sh), each with flaws written in on purpose.
 * `found` is what the analyzers must say of the bundle; `missed` is what they
 * are known not to say, so that the day one of them is found this test fails
 * and the line moves up.
 */
type Finding = [analyzer: string, value: RegExp, ...tags: string[]];

const BUNDLES: Record<string, { found: Finding[]; missed: Finding[] }> = {
  "react.js": {
    found: [
      ["route", /^\/$/],
      ["route", /^\/preview$/],
      ["route", /^\/admin\/users\/:id$/, "route-dynamic"],
      ["route", /^\/bridge$/],
      ["request", /^GET \/api\/v2\/users\/\{\w+\}$/, "resolved"],
      ["request", /^DELETE \/api\/v2\/users\/\{\w+\}$/, "resolved"],
      ["request", /^PUT \/internal\/v1\/users\/\{\w+\}\/role$/, "via-wrapper"],
      ["message-listener", /^window\.addEventListener/, "origin-none", "handler-sink"],
      ["sink", /innerHTML=\w+\.data\.html$/, "tainted"],
      ["sink", /^window\.location\.href=/, "tainted"],
      ["sink", /^dangerouslySetInnerHTML/],
    ],
    missed: [
      // React Router's hooks are bundled under a minifier's names: what they return is not known to come from the URL.
      ["sink", /^dangerouslySetInnerHTML/, "tainted"],
      ["sink", /URLSearchParams\(window\.location\.search\)\.get\("next"\)/, "sink-navigation"],
    ],
  },
  "vue.js": {
    found: [
      ["route", /^\/notes\/:id$/, "route-dynamic"],
      ["route", /^\/admin$/, "guarded"],
      ["route", /^\/admin\/audit$/],
      ["route", /^\/login$/, "guarded"],
      ["request", /^POST \/api\/v1\/notes\/\{id\}$/, "resolved"],
      ["message-listener", /^window\.addEventListener/, "origin-weak", "handler-sink"],
      ["sink", /^window\.open\(this\.\$route\.query\.url\)$/, "tainted"],
      ["sink", /^innerHTML:\w+\.\$route\.query\.note$/, "tainted"],
      ["sink", /^innerHTML:localStorage\.getItem\("banner"\)$/, "tainted"],
      ["sink", /innerHTML=\w+\.data$/, "tainted"],
    ],
    missed: [
      // data() fills this.link from the route's query, and the template reads it in another function.
      ["sink", /href:\w+\.link/, "tainted"],
    ],
  },
  "svelte.js": {
    found: [
      ["request", /^POST \/api\/v3\/feedback$/, "resolved"],
      ["sink", /innerHTML=\w+$/, "tainted"],
      ["sink", /^location\.assign\(/, "tainted"],
      ["sink", /^eval\(/, "tainted"],
    ],
    missed: [
      // Svelte writes an attribute through its own set_attribute(node, "href", value).
      ["sink", /href/, "sink-url-attribute"],
    ],
  },
};

const has = (matches: AnalyzerMatch[], [analyzer, value, ...tags]: Finding) =>
  matches.some(
    (match) =>
      match.analyzerName === analyzer &&
      value.test(match.value) &&
      tags.every((tag) => match.tags[tag])
  );

describe("framework bundles", () => {
  for (const [name, { found, missed }] of Object.entries(BUNDLES)) {
    it(name, () => {
      const matches = analyzeFile(path.join(__dirname, "files", name));
      const say = (finding: Finding) => finding.map(String).join(" ");
      expect(found.filter((f) => !has(matches, f)).map(say)).toEqual([]);
      expect(missed.filter((f) => has(matches, f)).map(say)).toEqual([]);
    });
  }
});
