import { UserRole } from '@prisma/client';

import { prisma } from '../lib/prisma';

/**
 * Promote a user to the global ADMIN role (or demote back to PLAYER).
 *
 *   npm --prefix server run promote-admin -- someone@example.com
 *   npm --prefix server run promote-admin -- someone@example.com PLAYER
 *
 * Idempotent. Prints the before/after state.
 */

async function main(): Promise<void> {
  const email = (process.argv[2] ?? process.env.PROMOTE_EMAIL ?? '')
    .trim()
    .toLowerCase();
  const targetRole =
    (process.argv[3] ?? 'ADMIN').toUpperCase() === 'PLAYER'
      ? UserRole.PLAYER
      : UserRole.ADMIN;

  if (!email) {
    throw new Error(
      'usage: promote-admin -- <email> [ADMIN|PLAYER]  (email is required)',
    );
  }

  const before = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, nickname: true, role: true },
  });
  if (!before) {
    throw new Error(`no user with email "${email}"`);
  }

  if (before.role === targetRole) {
    console.log(`\n✔ ${email} is already ${targetRole} — nothing to do\n`);
    return;
  }

  const after = await prisma.user.update({
    where: { email },
    data: { role: targetRole },
    select: { id: true, email: true, nickname: true, role: true },
  });

  console.log('\n🔐  Role updated\n');
  console.log(`  user     : ${after.nickname} <${after.email}>  (id ${after.id})`);
  console.log(`  role     : ${before.role}  →  ${after.role}`);
  console.log(
    '\n  Note: existing JWTs still carry the old role. Sign out / back in ' +
      'on the device to pick up ADMIN.\n',
  );
}

main()
  .catch((err) => {
    console.error('promote-admin failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
