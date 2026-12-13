/**
 * Which git commit this server process is running. Render sets
 * RENDER_GIT_COMMIT (full SHA) on every deploy; locally it is unset.
 * Only a plain hex SHA is reported, so nothing else from the env can leak.
 */
export function runningCommit(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.RENDER_GIT_COMMIT ?? '').trim();
  return /^[0-9a-f]{7,40}$/i.test(raw) ? raw.toLowerCase() : null;
}
