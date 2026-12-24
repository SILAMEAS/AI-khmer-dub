// Before "npm run dev" and "npm start": installs the Node packages again when package-lock.json changed (e.g. after
// git pull). An old msedge-tts, for one, is refused by Microsoft's voice service (error 403).
// The mark is the one setup writes (scripts/setup.mjs), so nothing is installed twice.
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const mark = path.join(root, "node_modules", ".installed-lock");
const lock = createHash("sha256").update(fs.readFileSync(path.join(root, "package-lock.json"), "utf8").replace(/\r/g, "")).digest("hex");
if (!fs.existsSync(mark) || fs.readFileSync(mark, "utf8") !== lock) {
  console.log("The Node packages changed - updating them...");
  execSync("npm install --no-save --no-audit --no-fund", { cwd: root, stdio: "inherit" });
  fs.writeFileSync(mark, lock);
}

// "npm start" runs the last build: made again when the code is newer (start.cmd does the same), or changes never show
if (process.env.npm_lifecycle_event === "prestart") {
  const newest = (p) => {
    const s = fs.statSync(p);
    return s.isDirectory() ? Math.max(0, ...fs.readdirSync(p).map((n) => newest(path.join(p, n)))) : s.mtimeMs;
  };
  const code = ["app", "lib", "proxy.ts", "instrumentation.ts", "next.config.ts", "package.json", "tsconfig.json"];
  const build = path.join(root, ".next", "BUILD_ID");
  if (!fs.existsSync(build) || Math.max(...code.map((p) => newest(path.join(root, p)))) > fs.statSync(build).mtimeMs) {
    console.log("The app changed - building it...");
    execSync("npm run build", { cwd: root, stdio: "inherit" });
  }
}
