import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class PacNotFoundError extends Error {
  constructor() {
    super(
      "`pac` (Power Platform CLI) not found in PATH. Install from https://aka.ms/pacinstall",
    );
    this.name = "PacNotFoundError";
  }
}

export async function pacAvailable(): Promise<boolean> {
  try {
    await execFileAsync("pac", ["help"], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function unpackMsapp(
  msappPath: string,
  destDir: string,
): Promise<void> {
  const ok = await pacAvailable();
  if (!ok) throw new PacNotFoundError();
  await execFileAsync(
    "pac",
    ["canvas", "unpack", "--msapp", msappPath, "--sources", destDir],
    { timeout: 60_000 },
  );
}

export async function packMsapp(
  sourcesDir: string,
  outputPath: string,
): Promise<void> {
  const ok = await pacAvailable();
  if (!ok) throw new PacNotFoundError();
  await execFileAsync(
    "pac",
    ["canvas", "pack", "--sources", sourcesDir, "--msapp", outputPath],
    { timeout: 60_000 },
  );
}
