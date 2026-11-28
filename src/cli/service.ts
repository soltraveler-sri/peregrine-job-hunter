/**
 * Names shared by the local service installers (scripts/service/) and the
 * doctor's service check. A test keeps the shell scripts in step with these.
 */

/** The launchd label on macOS (~/Library/LaunchAgents/<label>.plist). */
export const LAUNCHD_LABEL = "com.peregrine.app";

/** The systemd --user unit on Linux (~/.config/systemd/user/<unit>). */
export const SYSTEMD_UNIT = "peregrine.service";

/** Where launchd writes the runner's output on macOS. */
export const MACOS_LOG_FILES = ["~/Library/Logs/peregrine.log", "~/Library/Logs/peregrine.err.log"] as const;

/** The local dashboard port: PORT, else 3000. */
export function localPort(env: Record<string, string | undefined> = process.env): number {
  const port = Number(env.PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 3000;
}
