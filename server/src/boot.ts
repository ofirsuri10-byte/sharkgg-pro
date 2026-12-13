/**
 * Production entry. Sets runtime env (JWT, storage driver) BEFORE `config`
 * is evaluated, then boots the HTTP server. Tests import `src/index` directly
 * and never come through here, so they are not seeded.
 */
async function main(): Promise<void> {
  const { ensureRuntimeEnv } = await import('./lib/runtimeEnv');
  await ensureRuntimeEnv();
  const { runAsEntry } = await import('./index');
  await runAsEntry();
}

void main().catch((err) => {
  console.error('[server] failed to start', err);
  process.exit(1);
});
