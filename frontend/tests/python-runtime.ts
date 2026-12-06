import { spawnSync } from "node:child_process";
import path from "node:path";

/** Python (with Pillow) used only to inspect exported archives.
 *  E2E_PYTHON overrides the default backend virtualenv so CI runners and
 *  checkouts that keep their virtualenv elsewhere run the same assertions. */
export function pythonExecutable(): string {
  const configured = process.env.E2E_PYTHON?.trim();
  if (configured) return configured;
  return path.resolve(process.platform === "win32" ? "../backend/.venv/Scripts/python.exe" : "../backend/.venv/bin/python");
}

/** Runs an inspection script over an archive and returns its stdout.
 *  A missing interpreter or a failing script is an explicit test failure. */
export function inspectArchive(script: string, archive: Buffer): string {
  const python = pythonExecutable();
  const inspected = spawnSync(python, ["-c", script], { input: archive });
  if (inspected.error) {
    throw new Error(`Cannot start Python for archive inspection (${python}): ${inspected.error.message}. Set E2E_PYTHON to a Python with Pillow installed.`);
  }
  if (inspected.status !== 0) {
    throw new Error(`Archive inspection exited with ${inspected.status}: ${inspected.stderr.toString().slice(0, 800)}`);
  }
  return inspected.stdout.toString();
}
