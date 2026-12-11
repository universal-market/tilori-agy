import { chmodSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const BIN = join(ROOT, "bin");

const targets: Array<{ entry: string; out: string }> = [
  { entry: join(ROOT, "src", "mcp.ts"), out: "tilori-mcp.js" },
  { entry: join(ROOT, "src", "hooks.ts"), out: "tilori-hooks.js" },
  { entry: join(ROOT, "src", "cli.ts"), out: "tilori-agy.js" },
];

for (const { entry, out } of targets) {
  const result = await Bun.build({
    entrypoints: [entry],
    outdir: BIN,
    naming: out,
    target: "node",
    format: "esm",
    minify: false,
  });
  if (!result.success) {
    for (const msg of result.logs) console.error(msg);
    process.exit(1);
  }
}

chmodSync(join(BIN, "run.sh"), 0o755);
console.log(`Built ${targets.map((t) => `bin/${t.out}`).join(", ")}`);
