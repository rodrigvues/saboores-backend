-- Bolão (BOLAO) — migração aditiva. Nenhuma linha existente muda de comportamento:
-- as rodadas atuais continuam nos modos de antes e as tabelas novas nascem vazias.
-- Os CHECKs são o contrato que o service não pode furar.

-- AlterEnum: quarto modo de rodada (enum nativo do PG só aceita adição)
ALTER TYPE "EventKind" ADD VALUE IF NOT EXISTS 'BOLAO';

-- CreateTable: uma linha por bolão; é ela que serializa as escritas
CREATE TABLE "Bolao" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "gameName" TEXT NOT NULL,
    "drawDate" TIMESTAMP(3),
    "entryPriceCents" INTEGER NOT NULL,
    "picksPerPerson" INTEGER NOT NULL DEFAULT 3,
    "numbersToBet" INTEGER NOT NULL DEFAULT 6,
    "prizeSena" DECIMAL(14,2),
    "prizeQuina" DECIMAL(14,2),
    "prizeQuadra" DECIMAL(14,2),
    "finalNumbers" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "receiptUrl" TEXT,
    "betRegisteredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Bolao_pkey" PRIMARY KEY ("id")
);

-- CreateTable: votos de número (uma linha por número escolhido numa participação)
CREATE TABLE "BolaoPick" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BolaoPick_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Bolao_eventId_key" ON "Bolao"("eventId");

-- CreateIndex
CREATE INDEX "BolaoPick_orderId_idx" ON "BolaoPick"("orderId");

-- CreateIndex: o mesmo número não entra duas vezes na mesma participação
CREATE UNIQUE INDEX "BolaoPick_orderId_number_key" ON "BolaoPick"("orderId", "number");

-- AddForeignKey
ALTER TABLE "Bolao" ADD CONSTRAINT "Bolao_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BolaoPick" ADD CONSTRAINT "BolaoPick_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Regras estruturais que o banco garante mesmo se o service errar
ALTER TABLE "Bolao" ADD CONSTRAINT "Bolao_entry_price_positive_chk"
    CHECK ("entryPriceCents" > 0);

ALTER TABLE "Bolao" ADD CONSTRAINT "Bolao_picks_per_person_chk"
    CHECK ("picksPerPerson" BETWEEN 1 AND 6);

ALTER TABLE "Bolao" ADD CONSTRAINT "Bolao_numbers_to_bet_chk"
    CHECK ("numbersToBet" BETWEEN 6 AND 20);

ALTER TABLE "Bolao" ADD CONSTRAINT "Bolao_prizes_positive_chk"
    CHECK (
      ("prizeSena"   IS NULL OR "prizeSena"   > 0) AND
      ("prizeQuina"  IS NULL OR "prizeQuina"  > 0) AND
      ("prizeQuadra" IS NULL OR "prizeQuadra" > 0)
    );

-- Sem aposta não há número final; com aposta, de 6 a 20 números (limite da Mega-Sena).
ALTER TABLE "Bolao" ADD CONSTRAINT "Bolao_final_numbers_chk"
    CHECK (
      ("betRegisteredAt" IS NULL AND cardinality("finalNumbers") = 0)
      OR
      ("betRegisteredAt" IS NOT NULL AND cardinality("finalNumbers") BETWEEN 6 AND 20)
    );

-- Os números finais também ficam no volante (1 a 60); lista vazia passa.
ALTER TABLE "Bolao" ADD CONSTRAINT "Bolao_final_numbers_range_chk"
    CHECK (1 <= ALL ("finalNumbers") AND 60 >= ALL ("finalNumbers"));

ALTER TABLE "BolaoPick" ADD CONSTRAINT "BolaoPick_number_range_chk"
    CHECK ("number" BETWEEN 1 AND 60);
