import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const BIN = join(ROOT, "bin");
const checkOnly = process.argv.includes("--check");

const targets: Array<{ entry: string; out: string }> = [
  { entry: join(ROOT, "src", "mcp.ts"), out: "tilori-mcp.js" },
  { entry: join(ROOT, "src", "hooks.ts"), out: "tilori-hooks.js" },
  { entry: join(ROOT, "src", "cli.ts"), out: "tilori-agy.js" },
];

const outdir = checkOnly ? mkdtempSync(join(tmpdir(), "tilori-agy-build-")) : BIN;

try {
  for (const { entry, out } of targets) {
    const result = await Bun.build({
      entrypoints: [entry],
      outdir,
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

  if (checkOnly) {
    const mismatched: string[] = [];
    for (const { out } of targets) {
      const committedPath = join(BIN, out);
      const builtPath = join(outdir, out);
      let committed: Buffer;
      try {
        committed = readFileSync(committedPath);
      } catch {
        mismatched.push(out);
        continue;
      }
      const built = readFileSync(builtPath);
      if (!committed.equals(built)) mismatched.push(out);
    }
    if (mismatched.length > 0) {
      console.error(`Committed bundle(s) in bin/ out of date: ${mismatched.join(", ")}. Run \`bun run build\`.`);
      process.exit(1);
    }
    console.log(`Verified ${targets.map((t) => `bin/${t.out}`).join(", ")}`);
  } else {
    chmodSync(join(BIN, "run.sh"), 0o755);
    console.log(`Built ${targets.map((t) => `bin/${t.out}`).join(", ")}`);
  }
} finally {
  if (checkOnly) {
    rmSync(outdir, { recursive: true, force: true });
  }
}
