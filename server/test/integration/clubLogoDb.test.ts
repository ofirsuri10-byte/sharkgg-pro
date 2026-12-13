/**
 * Club logos are stored in Postgres (not Render's wiped disk):
 * POST /api/clubs/:clubId/logo saves the bytes, GET /api/clubs/:clubId/logo
 * (public) serves them back. Bytes are sniffed, size is capped, and only the
 * OWNER (or a platform ADMIN) may upload.
 */
import { ClubRole } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { config } from '../../src/lib/config';
import { prisma } from '../../src/lib/prisma';
import { clubRouter } from '../../src/routes/club';
import { clubLogoRouter } from '../../src/routes/clubLogo';
import { sniffImageType } from '../../src/services/ClubLogoService';
import { addMember, type HttpHarness, makeClub, makeUser, newTag, startApi, tokenFor } from './helpers';

let api: HttpHarness;
let base = '';
const tag = newTag('logo');

// Smallest valid 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

beforeAll(async () => {
  api = await startApi([['/api/clubs', clubLogoRouter], ['/api/clubs', clubRouter]], '/api/clubs');
  base = api.base;
});
afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
});

async function upload(clubId: string, user: Parameters<typeof tokenFor>[0], bytes: Buffer, type = 'image/png') {
  const form = new FormData();
  form.append('logo', new Blob([new Uint8Array(bytes)], { type }), 'logo.png');
  const res = await fetch(`${base}/${clubId}/logo`, { method: 'POST', headers: { Authorization: `Bearer ${tokenFor(user)}` }, body: form });
  return { status: res.status, body: (await res.json()) as any };
}

describe('club logo stored in the database', () => {
  it('OWNER upload saves the bytes and the public GET serves them back', async () => {
    const owner = await makeUser(tag, 'own1');
    const club = await makeClub(tag, owner);
    const r = await upload(club.id, owner, PNG);
    expect(r.status).toBe(200);
    expect(r.body.provider).toBe('database');
    expect(r.body.logoUri).toMatch(new RegExp(`/api/clubs/${club.id}/logo\\?v=\\d+$`));

    const row = await prisma.club.findUniqueOrThrow({ where: { id: club.id } });
    expect(row.logoUri).toBe(r.body.logoUri);

    // No auth header: <img> tags must be able to load it.
    const img = await fetch(`${base}/${club.id}/logo`);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it('a new upload replaces the image and changes the URL version', async () => {
    const owner = await makeUser(tag, 'own2');
    const club = await makeClub(tag, owner);
    const first = await upload(club.id, owner, PNG);
    await new Promise((res) => setTimeout(res, 5));
    const second = await upload(club.id, owner, JPEG, 'image/jpeg');
    expect(second.status).toBe(200);
    expect(second.body.logoUri).not.toBe(first.body.logoUri);
    expect(await prisma.clubLogoImage.count({ where: { clubId: club.id } })).toBe(1);
    const img = await fetch(`${base}/${club.id}/logo`);
    expect(img.headers.get('content-type')).toBe('image/jpeg');
  });

  it('uses the sniffed type, and rejects bytes that are not an image', async () => {
    const owner = await makeUser(tag, 'own3');
    const club = await makeClub(tag, owner);
    const fake = await upload(club.id, owner, Buffer.from('<html><script>alert(1)</script></html>'), 'image/png');
    expect(fake.status).toBe(400);
    expect(await prisma.clubLogoImage.count({ where: { clubId: club.id } })).toBe(0);

    const mislabeled = await upload(club.id, owner, JPEG, 'image/png');
    expect(mislabeled.status).toBe(200);
    const img = await fetch(`${base}/${club.id}/logo`);
    expect(img.headers.get('content-type')).toBe('image/jpeg');
  });

  it('rejects a file over the size limit', async () => {
    const owner = await makeUser(tag, 'own4');
    const club = await makeClub(tag, owner);
    const big = Buffer.concat([PNG, Buffer.alloc(config.storage.maxUploadBytes + 1)]);
    const r = await upload(club.id, owner, big);
    expect(r.status).toBe(400);
    expect(await prisma.clubLogoImage.count({ where: { clubId: club.id } })).toBe(0);
  });

  it.each([ClubRole.MASTER, ClubRole.PLAYER])('%s gets 403 and nothing is stored', async (role) => {
    const owner = await makeUser(tag, `own-${role}`);
    const club = await makeClub(tag, owner);
    const member = await makeUser(tag, `m-${role}`);
    await addMember(club.id, member, { role });
    const r = await upload(club.id, member, PNG);
    expect(r.status).toBe(403);
    expect(await prisma.clubLogoImage.count({ where: { clubId: club.id } })).toBe(0);
  });

  it('GET for a club without a stored logo is 404', async () => {
    const owner = await makeUser(tag, 'own5');
    const club = await makeClub(tag, owner);
    const img = await fetch(`${base}/${club.id}/logo`);
    expect(img.status).toBe(404);
  });

  it('sniffImageType recognises PNG/JPEG/GIF/WebP and nothing else', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'))).toBe('image/gif');
    expect(sniffImageType(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'))).toBe('image/webp');
    expect(sniffImageType(Buffer.from('%PDF-1.7 hello'))).toBeNull();
  });
});
