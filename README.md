# SharkGG Pro

ClubGG-style club lobby on the Shark Poker server. The `server/` tree is the real engine (Prisma, poker, cashier, agents, sockets). `web/` is the mobile UI.

## Run

```bash
npm install
npm test          # server unit + integration (needs Postgres)
npm run build
npm start         # migrate, seed SharkGG, serve API + web/dist
```

`DATABASE_URL` is required. In production a missing `JWT_SECRET` is created once and stored in `app_secrets`. Set `CORS_ORIGIN` (or `CLIENT_ORIGIN`) when the UI is hosted separately, and `VITE_API_URL` on the frontend build.

Register, then create a club: that account is the club owner. The owner assigns Master, Super Agent, or Agent from Members. Set `SEED_ON_BOOT=0` to skip the sample SharkGG club.

Blue `C` credit (`ClubMember.creditCents`, unlimited for owner and manager) is separate from red chips. Cashier, counter, buy-in, and rake do not read it.
