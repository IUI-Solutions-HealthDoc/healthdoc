import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

test("the build never depends on Google Fonts", () => {
  const offenders = readdirSync(join(root, "src"), { recursive: true })
    .map(String)
    .filter((file) => /\.(tsx?|css)$/.test(file))
    .filter((file) =>
      /from\s+["']next\/font\/google["']|fonts\.(googleapis|gstatic)\.com/.test(
        readFileSync(join(root, "src", file), "utf8"),
      ),
    );
  assert.deepEqual(offenders, []);
});

test("every bundled font stylesheet resolves and covers the rupee sign", () => {
  const source = readFileSync(join(root, "src/styles/fonts.ts"), "utf8");
  const sheets = [...source.matchAll(/^import "([^"]+\.css)";$/gm)].map((m) => m[1]);
  assert.equal(sheets.length, 7);
  for (const sheet of sheets) {
    const path = require.resolve(sheet);
    const css = readFileSync(path, "utf8");
    assert.match(css, /U\+20A0-20/i, `${sheet} has no subset containing U+20B9`);
    for (const [, file] of css.matchAll(/url\(\.\/([^)]+\.woff2)\)/g)) {
      assert.ok(existsSync(join(dirname(path), file)), file);
    }
  }
});
