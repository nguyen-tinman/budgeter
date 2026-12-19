// Build a clean, zero-prerequisite, portable Windows x64 BudgetKit package
// plus a distributable .zip archive.
//
// Usage:
//   node scripts/package-win64.mjs [--skip-build] [--out <dir>] [--no-zip] [--force]
//
// Safety guarantees:
//   - NEVER copies personal data (data/, statements/, budget.xlsx, reference/, .claude/).
//   - NEVER overwrites an output folder containing data/budgetkit.db unless --force is passed.
//   - Dereferences all pnpm symlinks into a self-contained app/api/node_modules tree.
//   - Bundles the current Node 24+ executable (node/node.exe) so end users install nothing.

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const TEMPLATE_DIR = join(REPO_ROOT, "packaging", "win64");

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const noZip = args.includes("--no-zip");
const force = args.includes("--force");
const outIdx = args.indexOf("--out");
const OUT_DIR =
  outIdx >= 0 && args[outIdx + 1]
    ? resolve(args[outIdx + 1])
    : resolve(REPO_ROOT, "..", "releases", "BudgetKit-win64-portable");
const ZIP_PATH = `${OUT_DIR}.zip`;

const nodeMajor = Number.parseInt(process.version.replace(/^v/, ""), 10) || 0;
if (nodeMajor < 24) {
  throw new Error(`Packaging requires Node 24+ (found ${process.version}) because node/node.exe is bundled.`);
}
if (process.platform !== "win32") {
  throw new Error(`package-win64.mjs must run on Windows so it bundles a win64 node.exe and native addons.`);
}

// Guard against wiping a user's live DB.
const existingDb = join(OUT_DIR, "data", "budgetkit.db");
if (existsSync(existingDb) && !force) {
  throw new Error(
    `Refusing to overwrite ${OUT_DIR} because ${existingDb} exists. Pass --out <other> or --force.`,
  );
}

if (!skipBuild) {
  console.log("[package-win64] Building core, db, api, web...");
  for (const pkg of ["@budgetkit/core", "@budgetkit/db", "@budgetkit/api", "@budgetkit/web"]) {
    execFileSync("pnpm", ["--filter", pkg, "build"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      shell: true,
    });
  }
}

console.log(`[package-win64] Assembling clean bundle at ${OUT_DIR}`);
if (existsSync(OUT_DIR)) rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

// 1. Launcher templates + workspace marker
for (const name of [
  "server.mjs",
  "Start BudgetKit.bat",
  "Diagnose BudgetKit.bat",
  "Create Desktop Shortcut.bat",
  "README.txt",
]) {
  cpSync(join(TEMPLATE_DIR, name), join(OUT_DIR, name));
}
cpSync(join(REPO_ROOT, "pnpm-workspace.yaml"), join(OUT_DIR, "pnpm-workspace.yaml"));

// 2. Clean user-facing folders (NO personal data, NO placeholder files inside
//    statements/ because list_statements enumerates every file it finds there).
mkdirSync(join(OUT_DIR, "data", "logs"), { recursive: true });
mkdirSync(join(OUT_DIR, "statements"), { recursive: true });

// 3. Bundled Node.js runtime
mkdirSync(join(OUT_DIR, "node"), { recursive: true });
cpSync(process.execPath, join(OUT_DIR, "node", "node.exe"));

// 4. Static web build + compiled API
cpSync(join(REPO_ROOT, "apps", "web", "build"), join(OUT_DIR, "app", "web"), { recursive: true });
mkdirSync(join(OUT_DIR, "app", "api"), { recursive: true });
cpSync(join(REPO_ROOT, "apps", "api", "dist"), join(OUT_DIR, "app", "api", "dist"), { recursive: true });
cpSync(join(REPO_ROOT, "apps", "api", "package.json"), join(OUT_DIR, "app", "api", "package.json"));

// 5. Dereferenced runtime node_modules (zero broken pnpm symlinks!)
const nmDest = join(OUT_DIR, "app", "api", "node_modules");
mkdirSync(join(nmDest, "@budgetkit", "core"), { recursive: true });
mkdirSync(join(nmDest, "@budgetkit", "db"), { recursive: true });

cpSync(join(REPO_ROOT, "packages", "core", "package.json"), join(nmDest, "@budgetkit", "core", "package.json"));
cpSync(join(REPO_ROOT, "packages", "core", "dist"), join(nmDest, "@budgetkit", "core", "dist"), { recursive: true });

cpSync(join(REPO_ROOT, "packages", "db", "package.json"), join(nmDest, "@budgetkit", "db", "package.json"));
cpSync(join(REPO_ROOT, "packages", "db", "dist"), join(nmDest, "@budgetkit", "db", "dist"), { recursive: true });
cpSync(
  join(REPO_ROOT, "packages", "db", "src", "migrations"),
  join(nmDest, "@budgetkit", "db", "src", "migrations"),
  { recursive: true },
);

const copied = new Set();
function resolvePkgDir(name, fromDir) {
  const req = createRequire(join(fromDir, "package.json"));
  try {
    const pkgJsonPath = req.resolve(`${name}/package.json`);
    return realpathSync(dirname(pkgJsonPath));
  } catch {
    // Fallback: locate via node_modules path directly (some packages hide package.json from exports).
    const direct = join(fromDir, "node_modules", ...name.split("/"));
    if (existsSync(direct)) return realpathSync(direct);
    // Check sibling pnpm node_modules bucket (parent of the real package dir).
    const pnpmSibling = resolve(fromDir, "..", "..", ...name.split("/"));
    if (existsSync(pnpmSibling)) return realpathSync(pnpmSibling);
    throw new Error(`Could not resolve runtime dependency "${name}" from ${fromDir}`);
  }
}

function copyRuntimeDep(name, fromDir) {
  if (copied.has(name) || name.startsWith("@budgetkit/")) return;
  const srcDir = resolvePkgDir(name, fromDir);
  const destDir = join(nmDest, ...name.split("/"));
  mkdirSync(dirname(destDir), { recursive: true });
  cpSync(srcDir, destDir, { recursive: true, dereference: true });
  copied.add(name);

  const pkg = JSON.parse(readFileSync(join(srcDir, "package.json"), "utf8"));
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    copyRuntimeDep(dep, srcDir);
  }
  // Note: intentionally omit pdfjs-dist's optional `@napi-rs/canvas` (~14.2 MB
  // compressed). BudgetKit only calls `page.getTextContent()` (pure JS text
  // extraction) and never renders PDFs to bitmap canvases.
}

const apiDir = join(REPO_ROOT, "apps", "api");
const coreDir = join(REPO_ROOT, "packages", "core");
const apiPkg = JSON.parse(readFileSync(join(apiDir, "package.json"), "utf8"));
const corePkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));

for (const dep of Object.keys(apiPkg.dependencies ?? {})) copyRuntimeDep(dep, apiDir);
for (const dep of Object.keys(corePkg.dependencies ?? {})) copyRuntimeDep(dep, coreDir);

console.log(`[package-win64] Copied ${copied.size} external runtime packages: ${[...copied].sort().join(", ")}`);

// 5b. Prune non-runtime bloat (source maps, TS declarations, browser/UMD
//     bundles, and unused pdfjs-dist viewer/sandbox/non-legacy builds) to keep
//     the portable zip compact (< 50 MB) with zero runtime feature loss.
function rmIfExists(p) {
  if (existsSync(p)) rmSync(p, { recursive: true, force: true });
}
const pdfjsDir = join(nmDest, "pdfjs-dist");
for (const rel of [
  "build",
  "web",
  "types",
  "image_decoders",
  "webpack.mjs",
  join("legacy", "web"),
  join("legacy", "image_decoders"),
  join("legacy", "build", "pdf.min.mjs"),
  join("legacy", "build", "pdf.worker.min.mjs"),
  join("legacy", "build", "pdf.sandbox.mjs"),
  join("legacy", "build", "pdf.sandbox.min.mjs"),
]) {
  rmIfExists(join(pdfjsDir, rel));
}
const xlsxDir = join(nmDest, "xlsx");
for (const rel of ["dist", "types", "bin", "xlsxworker.js", "xlsx.js"]) {
  rmIfExists(join(xlsxDir, rel));
}
function stripDevArtifacts(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      stripDevArtifacts(full);
    } else if (
      entry.name.endsWith(".map") ||
      entry.name.endsWith(".d.ts") ||
      entry.name.endsWith(".d.mts") ||
      entry.name.endsWith(".d.cts")
    ) {
      rmSync(full, { force: true });
    }
  }
}
stripDevArtifacts(join(OUT_DIR, "app", "api"));

// 6. Strict leak audit: assert zero personal files slipped into the package.
const forbidden = [];
function audit(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const lower = entry.name.toLowerCase();
    if (
      lower === "budgetkit.db" ||
      lower.endsWith(".db-wal") ||
      lower.endsWith(".db-shm") ||
      lower.endsWith(".gguf") ||
      lower === "budget.xlsx" ||
      lower === ".claude" ||
      (full.startsWith(join(OUT_DIR, "statements")) &&
        (lower.endsWith(".pdf") || lower.endsWith(".xlsx") || lower.endsWith(".csv")))
    ) {
      forbidden.push(full);
    }
    if (entry.isDirectory()) audit(full);
  }
}
audit(OUT_DIR);
if (forbidden.length > 0) {
  throw new Error(`Personal/forbidden files detected in package:\n  ${forbidden.join("\n  ")}`);
}

// 7. Create distributable zip using built-in Windows tar.exe (-a infers zip format).
if (!noZip) {
  console.log(`[package-win64] Creating archive ${ZIP_PATH}`);
  if (existsSync(ZIP_PATH)) rmSync(ZIP_PATH, { force: true });
  execFileSync("tar.exe", ["-a", "-c", "-f", ZIP_PATH, "-C", dirname(OUT_DIR), basename(OUT_DIR)], {
    stdio: "inherit",
  });
  const zipBytes = statSync(ZIP_PATH).size;
  console.log(`[package-win64] Archive ready: ${ZIP_PATH} (${(zipBytes / (1024 * 1024)).toFixed(1)} MB)`);
}

console.log(`[package-win64] Done! Output folder: ${OUT_DIR}`);
