import { build, context } from "esbuild";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, "src");
const outDir = join(here, "dist");
const watch = process.argv.includes("--watch");

const entryPoints = {
  background: join(srcDir, "background.ts"),
  content: join(srcDir, "content.ts"),
  popup: join(srcDir, "popup.ts"),
};

const common = {
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "browser",
  sourcemap: true,
  logLevel: "info",
};

async function copyStatics() {
  await mkdir(outDir, { recursive: true });
  await cp(join(here, "manifest.json"), join(outDir, "manifest.json"));
  await cp(join(here, "popup.html"), join(outDir, "popup.html"));
  // Placeholder icons: emit minimal 1x1 PNGs so the manifest is valid.
  // Replace with real icons later.
  const iconsDir = join(outDir, "icons");
  await mkdir(iconsDir, { recursive: true });
  const onePixelPng = Buffer.from(
    "89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D49444154789C6300010000000500010D0A2DB40000000049454E44AE426082",
    "hex",
  );
  for (const size of [16, 32, 48, 128]) {
    await writeFile(join(iconsDir, `icon-${size}.png`), onePixelPng);
  }
}

async function buildOnce() {
  await copyStatics();
  await Promise.all(
    Object.entries(entryPoints).map(([name, entry]) =>
      build({
        ...common,
        entryPoints: [entry],
        outfile: join(outDir, `${name}.js`),
      }),
    ),
  );
}

async function watchAll() {
  await copyStatics();
  for (const [name, entry] of Object.entries(entryPoints)) {
    const ctx = await context({
      ...common,
      entryPoints: [entry],
      outfile: join(outDir, `${name}.js`),
    });
    await ctx.watch();
  }
  // also watch statics
  // (simple polling by re-copying on SIGHUP would be overkill for MVP)
  process.stdout.write("watching... (Ctrl+C to stop)\n");
}

if (watch) await watchAll();
else await buildOnce();
