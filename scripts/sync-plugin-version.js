// Runs from the npm "version" lifecycle script: points the Claude Code plugin
// at the version being released (plugin version and the pinned npx package).
import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const pluginPath = new URL(".claude-plugin/plugin.json", root);
const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf-8"));
const plugin = JSON.parse(await readFile(pluginPath, "utf-8"));

plugin.version = pkg.version;
plugin.mcpServers["html-to-markdown"].args = ["-y", `${pkg.name}@${pkg.version}`];

await writeFile(pluginPath, JSON.stringify(plugin, null, 2) + "\n");
