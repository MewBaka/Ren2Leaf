/**
 * Zip the built plugin for release: .out/<id>-<version>.zip, holding one folder
 * named after the plugin id - the folder Studio's "Install from folder" is
 * pointed at once unzipped, and the shape the NarraLeaf plugin registry expects.
 *
 * Run after `yarn build`:
 *   node scripts/package.mjs [--expect-version <version>]
 *
 * --expect-version fails the run when manifest.json says otherwise; the release
 * workflow passes the version from the tag.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectFiles, createZip } from "./zip.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(root, "dist");
const outDir = path.join(root, ".out");

const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf-8"));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));

const at = process.argv.indexOf("--expect-version");
const expected = at >= 0 ? process.argv[at + 1] : undefined;
if (expected && expected !== manifest.version) {
    console.error(`The tag says ${expected}, manifest.json says ${manifest.version}.`);
    process.exit(1);
}
if (pkg.version !== manifest.version) {
    console.error(`package.json version (${pkg.version}) must equal manifest.json version (${manifest.version}).`);
    process.exit(1);
}
if (!fs.existsSync(path.join(distDir, "manifest.json"))) {
    console.error("dist/manifest.json is missing - run `yarn build` first.");
    process.exit(1);
}

// Everything the manifest points at has to ship, or Studio refuses the package.
const declared = [manifest.entries?.studio, manifest.entries?.runtime, manifest.icon, manifest.contributes?.agentGuide]
    .filter(value => typeof value === "string" && value.trim());
const missing = declared.filter(file => !fs.existsSync(path.join(distDir, ...file.trim().split(/[\\/]+/))));
if (missing.length) {
    console.error(`dist/ is missing declared file(s): ${missing.join(", ")}`);
    process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
const asset = path.join(outDir, `${manifest.id}-${manifest.version}.zip`);
const files = collectFiles(distDir, manifest.id);
fs.writeFileSync(asset, createZip(files));
console.log(`Packaged ${files.length} file(s) -> ${path.relative(root, asset)}`);
