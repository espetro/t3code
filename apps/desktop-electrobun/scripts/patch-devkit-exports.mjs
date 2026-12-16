// The devkit's exports map hides the ffi request surface
// (api/sdks/main/proc/native.ts) that preview geometry, visibility and
// navigation history need. The devkit is regenerated per machine, so the
// patch lives here and runs before every electrobun build rather than being
// edited into the cache by hand.
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";

const root = path.resolve(url.fileURLToPath(new URL("..", import.meta.url)));
const pkgPath = path.join(root, ".hutch", "devkit", "package.json");

if (!fs.existsSync(pkgPath)) {
  console.error("devkit not yet extracted — run an electrobun build once first");
  process.exit(0);
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const subpath = "./main/proc-native";
const target = "./api/sdks/main/proc/native.ts";
if (pkg.exports[subpath] !== target) {
  pkg.exports[subpath] = target;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  console.log("devkit exports patched: ./main/proc-native");
} else {
  console.log("devkit exports already patched");
}
