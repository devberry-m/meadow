// Fails when the places that state Meadow's version disagree.
import fs from "node:fs";

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const expected = JSON.parse(read("package.json")).version;
const problems = [];
const check = (where, found) => {
  if (found !== expected) problems.push(`${where} says ${found}, package.json says ${expected}`);
};

for (const name of ["protocol", "daemon", "mcp", "cli", "extension"]) {
  const pkg = JSON.parse(read(`packages/${name}/package.json`));
  check(`packages/${name}`, pkg.version);
  for (const [dep, range] of Object.entries(pkg.dependencies ?? {})) {
    if (dep.startsWith("@meadow-cobrowsing/")) check(`packages/${name} → ${dep}`, range);
  }
}
check("manifest.json", JSON.parse(read("packages/extension/static/manifest.json")).version);
check("MEADOW_VERSION", /MEADOW_VERSION = "([^"]+)"/.exec(read("packages/protocol/src/constants.ts"))?.[1]);

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`Every package, the add-on and MEADOW_VERSION say ${expected}.`);
