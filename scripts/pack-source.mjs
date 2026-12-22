// Builds the human-readable source archive Mozilla Add-ons asks for alongside a bundled
// extension: every file git tracks (or would track), minus local agent state.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(repoRoot, "web-ext-artifacts");
const outFile = path.join(outDir, "meadow-source.tar.gz");
const EXCLUDED_PREFIXES = [".claude/", ".agents/", "web-ext-artifacts/"];

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
  cwd: repoRoot,
  maxBuffer: 64 * 1024 * 1024
})
  .toString("utf8")
  .split("\0")
  .filter((file) => file && !EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix)))
  .filter((file) => fs.existsSync(path.join(repoRoot, file)))
  .sort();

if (files.length === 0) {
  console.error("No source files found. Run this inside the Meadow git checkout.");
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
execFileSync("tar", ["-czf", outFile, "--null", "-T", "-"], {
  cwd: repoRoot,
  input: files.join("\0")
});
console.log(`Packed ${files.length} source files into ${path.relative(repoRoot, outFile)}`);
