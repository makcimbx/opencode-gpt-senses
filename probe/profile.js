import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const cli = process.env.SENSES_CLI ?? (process.platform === "win32"
  ? join(process.env.APPDATA, "npm/node_modules/@opencode/cli/bin/opencode.exe")
  : "opencode")

export function profile() {
  const cwd = mkdtempSync(join(tmpdir(), "senses-"))
  const env = {
    ...process.env,
    SENSES_FIXTURES: cwd,
    XDG_CONFIG_HOME: join(cwd, "config"),
    XDG_DATA_HOME: join(cwd, "data"),
    XDG_CACHE_HOME: join(cwd, "cache"),
    XDG_STATE_HOME: join(cwd, "state"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [fileURLToPath(new URL("./", import.meta.url))] }),
  }
  for (const key of ["OPENCODE_SESSION_ID", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG", "OPENCODE_DB"]) delete env[key]
  return { cwd, env, cleanup: () => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }) }
}
