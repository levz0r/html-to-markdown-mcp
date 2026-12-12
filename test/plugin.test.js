import { describe, it } from "node:test";
import assert from "node:assert";
import { readFile } from "node:fs/promises";

const readJson = async (path) =>
  JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf-8"));

describe("Claude Code plugin", () => {
  it("is pinned to the package version", async () => {
    const pkg = await readJson("package.json");
    const plugin = await readJson(".claude-plugin/plugin.json");
    assert.strictEqual(plugin.version, pkg.version);
    assert.deepStrictEqual(plugin.mcpServers["html-to-markdown"], {
      command: "npx",
      args: ["-y", `${pkg.name}@${pkg.version}`],
    });
  });

  it("is listed in the marketplace", async () => {
    const plugin = await readJson(".claude-plugin/plugin.json");
    const marketplace = await readJson(".claude-plugin/marketplace.json");
    assert.ok(marketplace.plugins.some((p) => p.name === plugin.name));
  });
});
