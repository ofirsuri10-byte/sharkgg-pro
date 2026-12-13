import crypto from 'node:crypto';

import bcrypt from 'bcryptjs';
import { ClubRole, EntitlementFeature, GameType, TableStatus } from '@prisma/client';

import { prisma } from '../lib/prisma';
import { chipsToCents } from '../poker/money';
import { tableMoneyFromWholeChips } from '../services/TableService';
import {
  DEMO_ACCOUNTS,
  SHARKGG_CLUB_ID,
  SHARKGG_DISPLAY_ID,
  SHARKGG_JACKPOT_CENTS,
  SHARKGG_NOTICE,
} from '../seed/demoClub';

/**
 * Idempotent SharkGG club: owner, agent, player, Hebrew notice, starter tables.
 * Safe to run on every boot. Does not touch any other club.
 */
export async function seedSharkGGClub(): Promise<void> {
  const password = process.env.SEED_DEMO_PASSWORD?.trim() || crypto.randomBytes(18).toString('base64url');
  const freshHash = process.env.SEED_DEMO_PASSWORD?.trim()
    ? await bcrypt.hash(password, 12)
    : null;

  async function upsertUser(
    email: string,
    phone: string,
    nickname: string,
  ) {
    const existing = await prisma.user.findUnique({ where: { email } });
    const passwordHash =
      existing && !freshHash ? existing.passwordHash : (freshHash ?? (await bcrypt.hash(password, 12)));
    return prisma.user.upsert({
      where: { email },
      update: { phoneNumber: phone, nickname, passwordHash },
      create: { email, phoneNumber: phone, nickname, passwordHash, role: 'PLAYER' },
    });
  }

  const owner = await upsertUser(
    DEMO_ACCOUNTS.owner.email,
    DEMO_ACCOUNTS.owner.phone,
    DEMO_ACCOUNTS.owner.nickname,
  );
  const agent = await upsertUser(
    DEMO_ACCOUNTS.agent.email,
    DEMO_ACCOUNTS.agent.phone,
    DEMO_ACCOUNTS.agent.nickname,
  );
  const player = await upsertUser(
    DEMO_ACCOUNTS.player.email,
    DEMO_ACCOUNTS.player.phone,
    DEMO_ACCOUNTS.player.nickname,
  );

  for (const user of [owner, agent, player]) {
    await prisma.userEntitlement.upsert({
      where: { userId_feature: { userId: user.id, feature: EntitlementFeature.PLAYER_STATS } },
      update: { expiresAt: null, source: 'MANUAL' },
      create: {
        userId: user.id,
        feature: EntitlementFeature.PLAYER_STATS,
        source: 'MANUAL',
        note: 'SharkGG demo',
      },
    });
  }

  const club = await prisma.club.upsert({
    where: { id: SHARKGG_CLUB_ID },
    update: {
      name: 'SharkGG',
      displayId: SHARKGG_DISPLAY_ID,
      ownerId: owner.id,
      level: 3,
      notice: SHARKGG_NOTICE,
      badBeatJackpotCents: SHARKGG_JACKPOT_CENTS,
      deletedAt: null,
    },
    create: {
      id: SHARKGG_CLUB_ID,
      displayId: SHARKGG_DISPLAY_ID,
      name: 'SharkGG',
      ownerId: owner.id,
      level: 3,
      notice: SHARKGG_NOTICE,
      badBeatJackpotCents: SHARKGG_JACKPOT_CENTS,
    },
  });

  const ownerMember = await prisma.clubMember.upsert({
    where: { clubId_userId: { clubId: club.id, userId: owner.id } },
    update: { role: ClubRole.OWNER, creditUnlimited: true },
    create: {
      clubId: club.id,
      userId: owner.id,
      role: ClubRole.OWNER,
      creditUnlimited: true,
      chipsCents: 0,
    },
  });

  const agentMember = await prisma.clubMember.upsert({
    where: { clubId_userId: { clubId: club.id, userId: agent.id } },
    update: {
      role: ClubRole.AGENT,
      creditUnlimited: false,
      creditCents: 5_108_565,
      chipsCents: chipsToCents(2_500),
      revenueShare: 40,
      referrerId: ownerMember.id,
      referredByAgentId: owner.id,
    },
    create: {
      clubId: club.id,
      userId: agent.id,
      role: ClubRole.AGENT,
      creditUnlimited: false,
      creditCents: 5_108_565,
      chipsCents: chipsToCents(2_500),
      revenueShare: 40,
      referrerId: ownerMember.id,
      referredByAgentId: owner.id,
    },
  });

  await prisma.clubMember.upsert({
    where: { clubId_userId: { clubId: club.id, userId: player.id } },
    update: {
      role: ClubRole.PLAYER,
      creditUnlimited: false,
      creditCents: 0,
      chipsCents: chipsToCents(1_000),
      referrerId: agentMember.id,
      referredByAgentId: agent.id,
    },
    create: {
      clubId: club.id,
      userId: player.id,
      role: ClubRole.PLAYER,
      creditUnlimited: false,
      creditCents: 0,
      chipsCents: chipsToCents(1_000),
      referrerId: agentMember.id,
      referredByAgentId: agent.id,
    },
  });

  const sessionEnd = new Date(Date.now() + (23 * 3600 + 17 * 60 + 50) * 1000);
  const tables: Array<{
    id: string;
    gameType: GameType;
    smallBlind: number;
    bigBlind: number;
    maxPlayers: number;
    buyInMin: number;
    buyInMax: number;
    pinned: boolean;
    minVpip: number | null;
    variant: string;
    isBadBeat: boolean;
    timeBank: boolean;
    bombPot: boolean;
    sessionEndsAt: Date | null;
  }> = [
    {
      id: 'sharkgg-nlh-1-2',
      gameType: GameType.NLH,
      smallBlind: 1,
      bigBlind: 2,
      maxPlayers: 6,
      buyInMin: 50,
      buyInMax: 200,
      pinned: true,
      minVpip: 25,
      variant: '',
      isBadBeat: true,
      timeBank: true,
      bombPot: false,
      sessionEndsAt: null,
    },
    {
      id: 'sharkgg-plo-10-20',
      gameType: GameType.PLO4,
      smallBlind: 10,
      bigBlind: 20,
      maxPlayers: 6,
      buyInMin: 1000,
      buyInMax: 4000,
      pinned: true,
      minVpip: 25,
      variant: '',
      isBadBeat: false,
      timeBank: true,
      bombPot: false,
      sessionEndsAt: sessionEnd,
    },
    {
      id: 'sharkgg-nlh-25-50',
      gameType: GameType.NLH,
      smallBlind: 25,
      bigBlind: 50,
      maxPlayers: 6,
      buyInMin: 2500,
      buyInMax: 10000,
      pinned: false,
      minVpip: 25,
      variant: '',
      isBadBeat: true,
      timeBank: true,
      bombPot: false,
      sessionEndsAt: null,
    },
    {
      id: 'sharkgg-aof-1-2',
      gameType: GameType.NLH,
      smallBlind: 1,
      bigBlind: 2,
      maxPlayers: 6,
      buyInMin: 8,
      buyInMax: 8,
      pinned: false,
      minVpip: null,
      variant: 'AOF',
      isBadBeat: false,
      timeBank: false,
      bombPot: false,
      sessionEndsAt: null,
    },
    {
      id: 'sharkgg-short-2-4',
      gameType: GameType.NLH,
      smallBlind: 2,
      bigBlind: 4,
      maxPlayers: 6,
      buyInMin: 100,
      buyInMax: 400,
      pinned: false,
      minVpip: null,
      variant: 'SHORT',
      isBadBeat: false,
      timeBank: true,
      bombPot: false,
      sessionEndsAt: null,
    },
    {
      id: 'sharkgg-sng-10-20',
      gameType: GameType.NLH,
      smallBlind: 10,
      bigBlind: 20,
      maxPlayers: 6,
      buyInMin: 500,
      buyInMax: 500,
      pinned: false,
      minVpip: null,
      variant: 'SNG',
      isBadBeat: false,
      timeBank: true,
      bombPot: false,
      sessionEndsAt: sessionEnd,
    },
    {
      id: 'sharkgg-mtt-25-50',
      gameType: GameType.NLH,
      smallBlind: 25,
      bigBlind: 50,
      maxPlayers: 9,
      buyInMin: 2500,
      buyInMax: 2500,
      pinned: false,
      minVpip: null,
      variant: 'MTT',
      isBadBeat: false,
      timeBank: true,
      bombPot: false,
      sessionEndsAt: sessionEnd,
    },
    {
      id: 'sharkgg-plo5-5-10',
      gameType: GameType.PLO5,
      smallBlind: 5,
      bigBlind: 10,
      maxPlayers: 6,
      buyInMin: 400,
      buyInMax: 2000,
      pinned: false,
      minVpip: 30,
      variant: '',
      isBadBeat: true,
      timeBank: true,
      bombPot: true,
      sessionEndsAt: null,
    },
  ];

  for (const t of tables) {
    await prisma.table.upsert({
      where: { id: t.id },
      update: {
        status: TableStatus.WAITING,
        deletedAt: null,
        pinned: t.pinned,
        minVpip: t.minVpip,
        variant: t.variant,
        isBadBeat: t.isBadBeat,
        timeBank: t.timeBank,
        bombPot: t.bombPot,
        sessionEndsAt: t.sessionEndsAt,
        ...tableMoneyFromWholeChips({ smallBlind: t.smallBlind, bigBlind: t.bigBlind, buyInMin: t.buyInMin, buyInMax: t.buyInMax }),
        maxPlayers: t.maxPlayers,
        gameType: t.gameType,
      },
      create: {
        id: t.id,
        clubId: club.id,
        gameType: t.gameType,
        ...tableMoneyFromWholeChips({ smallBlind: t.smallBlind, bigBlind: t.bigBlind, buyInMin: t.buyInMin, buyInMax: t.buyInMax, fee: 5, feeCap: 3 }),
        maxPlayers: t.maxPlayers,
        actionTime: 15,
        status: TableStatus.WAITING,
        pinned: t.pinned,
        minVpip: t.minVpip,
        variant: t.variant,
        isBadBeat: t.isBadBeat,
        timeBank: t.timeBank,
        bombPot: t.bombPot,
        sessionEndsAt: t.sessionEndsAt,
      },
    });
  }

  console.log(`[seed] SharkGG club ${club.displayId} ready (${club.id})`);
}

if (require.main === module) {
  seedSharkGGClub()
    .catch((err) => {
      console.error('[seed] SharkGG failed', err);
      process.exitCode = 1;
    })
    .finally(() => {
      void prisma.$disconnect();
    });
}
