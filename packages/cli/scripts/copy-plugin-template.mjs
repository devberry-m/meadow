import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.umask(0o022);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, "..");
const repoPluginDir = path.resolve(cliRoot, "..", "..", "plugins", "meadow");
const destDir = path.join(cliRoot, "dist", "plugin-template", "meadow");

if (fs.existsSync(repoPluginDir)) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(repoPluginDir, destDir, { recursive: true });
}
