import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, "dist");
const UNPACKED_DIR = path.join(DIST_DIR, "unpacked");

const RUNTIME_FILES = [
  "manifest.json",
  "background.js",
  "content.js",
  "offscreen.html",
  "offscreen.js",
  "subtitle_segment.js",
  "tokenizer.js",
  "icons/icon16.png",
  "icons/icon48.png",
  "icons/icon128.png",
  "vendor/md5-lite.min.js",
  "vendor/ort.wasm.min.js",
  "vendor/ort-wasm-simd-threaded.mjs",
  "vendor/ort-wasm-simd-threaded.wasm",
  "model_assets/inference_config.json",
  "model_assets/sponsor_tagger_int8.onnx",
  "model_assets/tokenizer/tokenizer.json",
];

function verifyPngDimensions(filePath, expectedSize) {
  const buf = fs.readFileSync(filePath);
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(pngSig)) {
    throw new Error(`Invalid PNG signature: ${filePath}`);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width !== expectedSize || height !== expectedSize) {
    throw new Error(
      `Icon dimension mismatch for ${filePath}: expected ${expectedSize}x${expectedSize}, got ${width}x${height}`,
    );
  }
}

function validateManifestAndSources() {
  const manifestPath = path.join(ROOT, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  if (manifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}`);
  }
  if (!manifest.icons || !manifest.icons["128"]) {
    throw new Error("manifest.json missing required 128x128 icon");
  }
  if ((manifest.permissions || []).includes("storage")) {
    throw new Error('manifest.json contains unused "storage" permission');
  }

  for (const [sizeStr, relIconPath] of Object.entries(manifest.icons)) {
    const absIcon = path.join(ROOT, relIconPath);
    if (!fs.existsSync(absIcon)) {
      throw new Error(`Missing icon file referenced in manifest.json: ${relIconPath}`);
    }
    verifyPngDimensions(absIcon, Number(sizeStr));
  }

  for (const rel of RUNTIME_FILES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required runtime file: ${rel}`);
    }
  }

  // Verify self-authored JS files contain no eval / new Function
  const ownJsFiles = [
    "background.js",
    "content.js",
    "offscreen.js",
    "subtitle_segment.js",
    "tokenizer.js",
  ];
  for (const rel of ownJsFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    if (/\beval\s*\(/.test(src) || /\bnew\s+Function\s*\(/.test(src)) {
      throw new Error(`Forbidden dynamic code evaluation detected in ${rel}`);
    }
  }

  return manifest;
}

const manifest = validateManifestAndSources();

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(UNPACKED_DIR, { recursive: true });

let totalBytes = 0;
for (const rel of RUNTIME_FILES) {
  const src = path.join(ROOT, rel);
  const dst = path.join(UNPACKED_DIR, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  totalBytes += fs.statSync(dst).size;
}

const archiveBaseName = (manifest.short_name || manifest.name).replace(/[^A-Za-z0-9._-]+/g, "-");
const zipName = `${archiveBaseName}-v${manifest.version}.zip`;
const zipPath = path.join(DIST_DIR, zipName);

execFileSync("zip", ["-r", "-q", "-X", zipPath, "."], {
  cwd: UNPACKED_DIR,
  stdio: "inherit",
});

const zipSizeMb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(2);
const unpackedSizeMb = (totalBytes / (1024 * 1024)).toFixed(2);

console.log(`Staged ${RUNTIME_FILES.length} runtime files -> ${UNPACKED_DIR} (${unpackedSizeMb} MB)`);
console.log(`Created CWS release archive -> ${zipPath} (${zipSizeMb} MB)`);
