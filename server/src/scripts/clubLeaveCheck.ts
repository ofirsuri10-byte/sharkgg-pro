/**
 * Club leave check — exercises `POST /api/clubs/:clubId/leave` end to end over
 * real HTTP (the actual `clubRouter` + `requireAuth`, on an ephemeral port)
 * against the dev database, plus `leaveClub` directly for the live-seat rules
 * (the engine is in memory, so seats are passed in). Run:
 * `npm run check:club-leave` (exits non-zero on the first failed assertion).
 * Needs every migration applied (`npm run prisma:deploy`).
 *
 * Creates its own throwaway users/club (suffix-tagged) and hard-deletes them
 * at the end — they never get ledger rows, so the FK `Restrict` on the ledgers
 * doesn't block cleanup.
 *
 * Covers:
 *   • no token → 401
 *   • PLAYER with 0 chips → 200 { left: true }; row gone, PENDING request
 *     gone, club + other members untouched, ban profile kept
 *   • leaving again → 200 { left: false } (idempotent); unknown club → same
 *   • AGENT with a downline → downline re-parented to the agent's referrer
 *   • OWNER → 409, membership kept
 *   • member holding chips → 409, balance untouched
 *   • seated with a stack / mid-hand → 409; empty-stack seat → allowed
 *   • there is no DELETE /api/clubs/:clubId (club row survives)
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import express from 'express';
import jwt from 'jsonwebtoken';
import { ClubRole, MembershipRequestStatus, type User } from '@prisma/client';

import { config } from '../lib/config';
import { prisma } from '../lib/prisma';
import { clubRouter } from '../routes/club';
import { generateClubDisplayId } from '../services/ClubService';
import { leaveClub } from '../services/MembershipService';
import { ConflictError } from '../services/errors';

const tag = `clc${Date.now().toString(36)}`;
let passed = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

function tokenFor(user: User): string {
  return jwt.sign(
    { sub: user.id, nickname: user.nickname, role: user.role },
    config.jwtSecret,
    { expiresIn: 600 },
  );
}

async function makeUser(name: string): Promise<User> {
  return prisma.user.create({
    data: {
      email: `${tag}-${name}@example.test`,
      phoneNumber: `${tag}-${name}`,
      nickname: `${tag}-${name}`,
      passwordHash: 'x',
    },
  });
}

async function main(): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/clubs', clubRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/clubs`;

  async function call(method: string, path: string, user?: User) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: user ? { Authorization: `Bearer ${tokenFor(user)}` } : {},
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, body };
  }

  const owner = await makeUser('owner');
  const player = await makeUser('player');
  const rich = await makeUser('rich');
  const agent = await makeUser('agent');
  const downPlayer = await makeUser('down');
  const seated = await makeUser('seated');
  const club = await prisma.club.create({
    data: {
      name: `${tag}-club`,
      displayId: await generateClubDisplayId(),
      ownerId: owner.id,
      members: { create: { userId: owner.id, role: ClubRole.OWNER } },
    },
  });

  try {
    const ownerRow = await prisma.clubMember.findUniqueOrThrow({
      where: { clubId_userId: { clubId: club.id, userId: owner.id } },
    });
    await prisma.clubMember.createMany({
      data: [
        { clubId: club.id, userId: player.id, role: ClubRole.PLAYER },
        { clubId: club.id, userId: rich.id, role: ClubRole.PLAYER, chipsCents: 50_011 },
        { clubId: club.id, userId: seated.id, role: ClubRole.PLAYER },
      ],
    });
    const agentRow = await prisma.clubMember.create({
      data: { clubId: club.id, userId: agent.id, role: ClubRole.AGENT, referrerId: ownerRow.id },
    });
    const downRow = await prisma.clubMember.create({
      data: { clubId: club.id, userId: downPlayer.id, role: ClubRole.PLAYER, referrerId: agentRow.id },
    });
    // A stray open application + a ban profile for the leaving player.
    await prisma.membershipRequest.create({
      data: { clubId: club.id, userId: player.id, status: MembershipRequestStatus.PENDING },
    });
    await prisma.securityProfile.create({
      data: { clubId: club.id, userId: player.id, isBanned: true },
    });

    await check('no token → 401', async () => {
      assert.equal((await call('POST', `/${club.id}/leave`)).status, 401);
    });

    await check('PLAYER leaves → 200, only their membership + open request removed', async () => {
      const r = await call('POST', `/${club.id}/leave`, player);
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { clubId: club.id, userId: player.id, left: true });
      assert.equal(
        await prisma.clubMember.count({ where: { clubId: club.id, userId: player.id } }),
        0,
      );
      assert.equal(
        await prisma.membershipRequest.count({ where: { clubId: club.id, userId: player.id } }),
        0,
      );
      // Ban survives leave (so leave + rejoin can't clear it).
      const profile = await prisma.securityProfile.findUniqueOrThrow({
        where: { userId_clubId: { userId: player.id, clubId: club.id } },
      });
      assert.equal(profile.isBanned, true);
      const row = await prisma.club.findUniqueOrThrow({ where: { id: club.id } });
      assert.equal(row.deletedAt, null);
      assert.equal(await prisma.clubMember.count({ where: { clubId: club.id } }), 5);
    });

    await check('leaving again → 200 { left: false } (idempotent)', async () => {
      const r = await call('POST', `/${club.id}/leave`, player);
      assert.equal(r.status, 200);
      assert.equal(r.body.left, false);
      const unknown = await call('POST', `/no-such-club-${tag}/leave`, player);
      assert.equal(unknown.status, 200);
      assert.equal(unknown.body.left, false);
    });

    await check('AGENT leaves → downline re-parented to the agent\'s referrer', async () => {
      const r = await call('POST', `/${club.id}/leave`, agent);
      assert.equal(r.status, 200);
      assert.equal(r.body.left, true);
      const down = await prisma.clubMember.findUniqueOrThrow({ where: { id: downRow.id } });
      assert.equal(down.referrerId, ownerRow.id);
    });

    await check('OWNER → 409, membership kept', async () => {
      const r = await call('POST', `/${club.id}/leave`, owner);
      assert.equal(r.status, 409);
      assert.equal(r.body.error, 'ConflictError');
      assert.match(r.body.message, /transfer ownership/);
      assert.equal(
        await prisma.clubMember.count({ where: { clubId: club.id, userId: owner.id } }),
        1,
      );
    });

    await check('member holding chips → 409, balance untouched', async () => {
      const r = await call('POST', `/${club.id}/leave`, rich);
      assert.equal(r.status, 409);
      assert.match(r.body.message, /500\.11 chips/);
      const m = await prisma.clubMember.findUniqueOrThrow({
        where: { clubId_userId: { clubId: club.id, userId: rich.id } },
      });
      assert.equal(m.chipsCents, 50_011n);
    });

    await check('seated with a stack / mid-hand → 409; empty-stack seat → allowed', async () => {
      await assert.rejects(
        leaveClub(seated.id, club.id, [{ tableId: 't1', stackCents: 4000, inHand: false }]),
        ConflictError,
      );
      await assert.rejects(
        leaveClub(seated.id, club.id, [{ tableId: 't1', stackCents: 0, inHand: true }]),
        ConflictError,
      );
      assert.equal(
        await prisma.clubMember.count({ where: { clubId: club.id, userId: seated.id } }),
        1,
      );
      const ok = await leaveClub(seated.id, club.id, [
        { tableId: 't1', stackCents: 0, inHand: false },
      ]);
      assert.equal(ok.left, true);
    });

    await check('no hard club delete: DELETE /api/clubs/:clubId is not a route', async () => {
      const r = await call('DELETE', `/${club.id}`, owner);
      assert.equal(r.status, 404);
      const row = await prisma.club.findUniqueOrThrow({ where: { id: club.id } });
      assert.equal(row.deletedAt, null);
    });

    console.log(`\n${passed} checks passed`);
  } finally {
    server.close();
    await prisma.club.deleteMany({ where: { id: club.id } });
    await prisma.user.deleteMany({ where: { email: { startsWith: `${tag}-` } } });
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
