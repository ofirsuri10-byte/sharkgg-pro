-- Sprint 24: hand history (append-only; only the retention sweep deletes).
-- CreateEnum
CREATE TYPE "HandStreet" AS ENUM ('PREFLOP', 'FLOP', 'TURN', 'RIVER', 'SHOWDOWN');

-- CreateEnum
CREATE TYPE "HandActionType" AS ENUM ('POST_SB', 'POST_BB', 'POST_STRADDLE', 'FOLD', 'CHECK', 'CALL', 'BET', 'RAISE', 'ALL_IN');

-- CreateTable
CREATE TABLE "hands" (
    "id" TEXT NOT NULL,
    "tableId" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "handNumber" INTEGER NOT NULL,
    "gameType" "GameType" NOT NULL,
    "tableName" TEXT NOT NULL,
    "smallBlindCents" BIGINT NOT NULL,
    "bigBlindCents" BIGINT NOT NULL,
    "dealerSeat" INTEGER NOT NULL,
    "board" TEXT[],
    "potCents" BIGINT NOT NULL,
    "rakeCents" BIGINT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hand_players" (
    "id" TEXT NOT NULL,
    "handId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "nickname" TEXT NOT NULL,
    "isMock" BOOLEAN NOT NULL DEFAULT false,
    "seatIndex" INTEGER NOT NULL,
    "startStackCents" BIGINT NOT NULL,
    "endStackCents" BIGINT NOT NULL,
    "netCents" BIGINT NOT NULL,
    "wonCents" BIGINT NOT NULL DEFAULT 0,
    "holeCards" TEXT[],
    "showedDown" BOOLEAN NOT NULL DEFAULT false,
    "vpip" BOOLEAN NOT NULL DEFAULT false,
    "pfr" BOOLEAN NOT NULL DEFAULT false,
    "threeBet" BOOLEAN NOT NULL DEFAULT false,
    "threeBetOpp" BOOLEAN NOT NULL DEFAULT false,
    "sawFlop" BOOLEAN NOT NULL DEFAULT false,
    "wonAtShowdown" BOOLEAN NOT NULL DEFAULT false,
    "clubId" TEXT NOT NULL,
    "tableId" TEXT NOT NULL,
    "endedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hand_players_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hand_actions" (
    "id" TEXT NOT NULL,
    "handId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "street" "HandStreet" NOT NULL,
    "userId" TEXT,
    "seatIndex" INTEGER,
    "type" "HandActionType" NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "totalBetCents" BIGINT NOT NULL,
    "potAfterCents" BIGINT NOT NULL,

    CONSTRAINT "hand_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hand_pots" (
    "id" TEXT NOT NULL,
    "handId" TEXT NOT NULL,
    "potIndex" INTEGER NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "rakeCents" BIGINT NOT NULL,
    "eligibleUserIds" TEXT[],
    "winners" JSONB NOT NULL,

    CONSTRAINT "hand_pots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "hands_tableId_endedAt_id_idx" ON "hands"("tableId", "endedAt", "id");

-- CreateIndex
CREATE INDEX "hands_clubId_endedAt_idx" ON "hands"("clubId", "endedAt");

-- CreateIndex
CREATE INDEX "hands_endedAt_idx" ON "hands"("endedAt");

-- CreateIndex
CREATE UNIQUE INDEX "hands_tableId_handNumber_key" ON "hands"("tableId", "handNumber");

-- CreateIndex
CREATE INDEX "hand_players_userId_endedAt_handId_idx" ON "hand_players"("userId", "endedAt", "handId");

-- CreateIndex
CREATE INDEX "hand_players_clubId_userId_idx" ON "hand_players"("clubId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "hand_players_handId_userId_key" ON "hand_players"("handId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "hand_players_handId_seatIndex_key" ON "hand_players"("handId", "seatIndex");

-- CreateIndex
CREATE UNIQUE INDEX "hand_actions_handId_seq_key" ON "hand_actions"("handId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "hand_pots_handId_potIndex_key" ON "hand_pots"("handId", "potIndex");

-- AddForeignKey
ALTER TABLE "hands" ADD CONSTRAINT "hands_tableId_fkey" FOREIGN KEY ("tableId") REFERENCES "poker_tables"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hands" ADD CONSTRAINT "hands_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "Club"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hand_players" ADD CONSTRAINT "hand_players_handId_fkey" FOREIGN KEY ("handId") REFERENCES "hands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hand_actions" ADD CONSTRAINT "hand_actions_handId_fkey" FOREIGN KEY ("handId") REFERENCES "hands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hand_pots" ADD CONSTRAINT "hand_pots_handId_fkey" FOREIGN KEY ("handId") REFERENCES "hands"("id") ON DELETE CASCADE ON UPDATE CASCADE;
