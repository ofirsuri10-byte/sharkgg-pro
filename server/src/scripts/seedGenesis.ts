import bcrypt from 'bcryptjs';
import {
  ClubRole,
  GameType,
  TableStatus,
  UserRole,
} from '@prisma/client';

import { prisma } from '../lib/prisma';
import { chipsToCents } from '../poker/money';
import { tableMoneyFromWholeChips } from '../services/TableService';

/**
 * seedGenesis — bootstrap the platform.
 *
 *   a) an Admin user (email + phone + nickname)
 *   b) the Genesis "Shark Poker" club owned by that Admin, with a fixed
 *      6-digit displayId (920877) so the global search demo works
 *   c) one ACTIVE 6-max NLH table (50/100)
 *   d) a starter chip bankroll for the Admin
 *
 * Idempotent — fixed ids + upserts, safe to re-run.
 *
 *   npm --prefix server run seed
 */

const ADMIN_EMAIL = (process.env.SEED_ADMIN_EMAIL ?? 'admin@sharkpoker.dev').toLowerCase();
const ADMIN_PHONE = process.env.SEED_ADMIN_PHONE ?? '+10000000001';
const ADMIN_NICKNAME = process.env.SEED_ADMIN_NICKNAME ?? 'TheHouse';
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? 'admin-genesis-2026';
const ADMIN_STARTING_CHIPS = Number(process.env.SEED_ADMIN_CHIPS ?? 1_000_000);

const CLUB_ID = 'genesis-shark-poker';
const CLUB_DISPLAY_ID = '920877';
const CLUB_NAME = 'Shark Poker';
const TABLE_ID = 'genesis-nlh-50-100';

async function main(): Promise<void> {
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);

  // a) Admin user
  const admin = await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: {
      role: UserRole.ADMIN,
      passwordHash,
      phoneNumber: ADMIN_PHONE,
      nickname: ADMIN_NICKNAME,
    },
    create: {
      email: ADMIN_EMAIL,
      phoneNumber: ADMIN_PHONE,
      nickname: ADMIN_NICKNAME,
      passwordHash,
      role: UserRole.ADMIN,
    },
  });

  // b) Genesis club owned by the Admin, with a fixed public display id
  const club = await prisma.club.upsert({
    where: { id: CLUB_ID },
    update: { name: CLUB_NAME, ownerId: admin.id, displayId: CLUB_DISPLAY_ID },
    create: {
      id: CLUB_ID,
      displayId: CLUB_DISPLAY_ID,
      name: CLUB_NAME,
      ownerId: admin.id,
    },
  });

  // ...with the Admin enrolled as OWNER and a starter bankroll.
  await prisma.clubMember.upsert({
    where: { clubId_userId: { clubId: club.id, userId: admin.id } },
    update: { role: ClubRole.OWNER, chipsCents: chipsToCents(ADMIN_STARTING_CHIPS) },
    create: {
      clubId: club.id,
      userId: admin.id,
      role: ClubRole.OWNER,
      chipsCents: chipsToCents(ADMIN_STARTING_CHIPS),
    },
  });

  // c) One active NLH table
  const table = await prisma.table.upsert({
    where: { id: TABLE_ID },
    update: { status: TableStatus.ACTIVE },
    create: {
      id: TABLE_ID,
      clubId: club.id,
      gameType: GameType.NLH,
      ...tableMoneyFromWholeChips({ smallBlind: 50, bigBlind: 100, buyInMin: 4_000, buyInMax: 20_000, fee: 0, feeCap: 0 }),
      maxPlayers: 6,
      actionTime: 30,
      status: TableStatus.ACTIVE,
    },
  });

  // d) Report
  console.log('\n🦈  Genesis seed complete\n');
  console.log(`  Admin email     : ${admin.email}`);
  console.log(`  Admin phone     : ${admin.phoneNumber}`);
  console.log(`  Admin nickname  : ${admin.nickname}`);
  console.log(`  Admin password  : ${ADMIN_PASSWORD}`);
  console.log(`  Admin chips     : ${ADMIN_STARTING_CHIPS.toLocaleString()} (club ${club.name})`);
  console.log(`  Club            : ${club.name}`);
  console.log(`  Club Display ID : ${club.displayId}   ← type this in Global Search`);
  console.log(`  Club (raw) id   : ${club.id}`);
  console.log(
    `  Table ID        : ${table.id}   ` +
      `(NLH ${table.smallBlind}/${table.bigBlind}, ${table.maxPlayers}-max, ${table.status})`,
  );
  console.log('');
}

main()
  .catch((err) => {
    console.error('seed failed:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
