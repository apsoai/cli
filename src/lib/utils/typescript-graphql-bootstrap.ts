import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

// Fingerprints of the stock REST bootstrap in service-template-ts v2.0.0
// through v2.1.3. Restrict the diagnostic to known sources.
const LEGACY_BOOTSTRAP = {
  "main.ts": [
    "630a9c2871ea20f3f2294a2ec0b4b7bb1be23d6dc9ed7a31de59bf10fd168229",
    "3c8a7a9d6d6849fdb83322fa37e376da284e22b562a13f3841199dc635d62274",
  ],
  "app.module.rest.ts": [
    "e66efe03a7a341fca858a68aed92040d0dcaa034c9dd45f755f77eee180d6cb7",
  ],
};

const LEGACY_OPTIONAL_FILES = {
  "lambda.ts": [
    "4abba072f628b1d4086f552a726de1232cfa7acec7050363625c24de69052e7a",
    "e616c8b7cf80764ed58c1c22e46c16f67a3cc83a9eec203d8433dac4fe127488",
  ],
  "config/nest-app.config.ts": [
    "6695aa1489cfe01ea1be735d79ec8462f04cc2a68fb0f1335ec8bc1a33a7f8e1",
    "5509ae98b4779aa23fb31c73132aef2de4bce2248d2501011a4f9da6029dc4f6",
    "88e7224ec314b0d48ed5bc8d3ff7a072db89ca5df157f863e0ca12f2bda0f721",
  ],
};

const LEGACY_START_SCRIPTS = {
  build: "nest build",
  dev: "nest start --watch",
  start: "nest start",
  "start:prod": "node dist/main",
};

function matchesSource(filename: string, fingerprints: string[]): boolean {
  const source = fs.readFileSync(filename, "utf8").replace(/\r\n/g, "\n").trim();
  return fingerprints.includes(createHash("sha256").update(source).digest("hex"));
}

export function hasLegacyRestBootstrap(projectDir: string, rootFolder: string): boolean {
  const source = path.join(projectDir, rootFolder);
  if (fs.existsSync(path.join(source, "app-module.loader.ts"))) return false;
  try {
    const nestCli = path.join(projectDir, "nest-cli.json");
    if (fs.existsSync(nestCli)) {
      const config = JSON.parse(fs.readFileSync(nestCli).toString());
      if ((config.sourceRoot ?? "src") !== rootFolder || (config.entryFile ?? "main") !== "main" || config.projects)
        return false;
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json")).toString());
    if ((pkg.main && !["dist/main", "dist/main.js"].includes(pkg.main)) ||
        !Object.entries(LEGACY_START_SCRIPTS).every(([key, value]) => pkg.scripts?.[key] === value))
      return false;
    return Object.entries(LEGACY_BOOTSTRAP).every(([file, fingerprints]) => matchesSource(path.join(source, file), fingerprints)) &&
      Object.entries(LEGACY_OPTIONAL_FILES).every(([file, fingerprints]) => {
        const absolute = path.join(source, file);
        return !fs.existsSync(absolute) || matchesSource(absolute, fingerprints);
      });
  } catch {
    // A project with an unfamiliar bootstrap can supply its own entry point.
    return false;
  }
}
