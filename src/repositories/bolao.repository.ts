import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { ACTIVE_PARTICIPATION_STATUSES, VALID_ORDER_STATUSES } from "../constants/order.js";

type Tx = Prisma.TransactionClient;

/** Linha travada do bolão: só o que as escritas precisam para decidir. */
export type BolaoLockRow = {
  id: string;
  eventId: string;
  entryPriceCents: number;
  picksPerPerson: number;
  numbersToBet: number;
  finalNumbers: number[];
  receiptUrl: string | null;
  betRegisteredAt: Date | null;
};

/** Participação do bolão com os números (votos). Lida sempre em ORDEM DE ENTRADA. */
const participantSelect = {
  id: true,
  userId: true,
  status: true,
  paymentStatus: true,
  createdAt: true,
  confirmedAt: true,
  amountDueCents: true,
  user: { select: { id: true, name: true, surname: true, email: true } },
  bolaoPicks: {
    select: { number: true, createdAt: true },
    orderBy: { number: "asc" },
  },
} satisfies Prisma.OrderSelect;

export type BolaoParticipantRow = Prisma.OrderGetPayload<{ select: typeof participantSelect }>;

/** "Confirmado" no bolão (RB-5): pagamento confirmado e pedido válido. */
const confirmedWhere = {
  paymentStatus: "PAID",
  status: { in: VALID_ORDER_STATUSES },
} satisfies Prisma.OrderWhereInput;

/** Campos de configuração que o PATCH /events/:id pode mudar (RB-14). */
export type BolaoConfigUpdate = {
  gameName?: string;
  drawDate?: Date | null;
  numbersToBet?: number;
  prizeSena?: Prisma.Decimal | null;
  prizeQuina?: Prisma.Decimal | null;
  prizeQuadra?: Prisma.Decimal | null;
};

class BolaoRepository {
  /**
   * Trava a linha do bolão: serializa TODOS os escritores do mesmo evento (entrada,
   * troca de números, cancelamento, fechar/reabrir entradas e registro da aposta).
   * Primeira instrução de toda transação do bolão.
   */
  async lockByEventId(eventId: string, tx: Tx): Promise<BolaoLockRow | null> {
    const rows = await tx.$queryRaw<BolaoLockRow[]>`
      SELECT "id", "eventId", "entryPriceCents", "picksPerPerson", "numbersToBet",
             "finalNumbers", "receiptUrl", "betRegisteredAt"
        FROM "Bolao"
       WHERE "eventId" = ${eventId}
       FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  /** Leitura sem lock (telas, cards e validação prévia do registro da aposta). */
  async findByEventId(eventId: string) {
    return prisma.bolao.findUnique({ where: { eventId } });
  }

  async findManyByEventIds(eventIds: string[]) {
    if (eventIds.length === 0) return [];
    return prisma.bolao.findMany({ where: { eventId: { in: eventIds } } });
  }

  /** Participações ativas (pendentes e confirmadas) com os números, em ordem de entrada. */
  async findParticipants(eventId: string, tx?: Tx) {
    const client = tx ?? prisma;
    return client.order.findMany({
      where: { eventId, status: { in: ACTIVE_PARTICIPATION_STATUSES } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: participantSelect,
    });
  }

  /** A participação ativa do usuário (no máximo uma por usuário no bolão). */
  async findParticipationByUser(eventId: string, userId: string, tx?: Tx) {
    const client = tx ?? prisma;
    return client.order.findFirst({
      where: { eventId, userId, status: { in: ACTIVE_PARTICIPATION_STATUSES } },
      select: participantSelect,
    });
  }

  /** Sem filtro de status, de propósito: o cancelamento precisa ver a linha já cancelada. */
  async findParticipationById(orderId: string, tx?: Tx) {
    const client = tx ?? prisma;
    return client.order.findUnique({
      where: { id: orderId },
      select: { ...participantSelect, eventId: true },
    });
  }

  async findByIdempotencyKey(key: string, tx?: Tx) {
    const client = tx ?? prisma;
    return client.order.findUnique({
      where: { idempotencyKey: key },
      select: { ...participantSelect, eventId: true },
    });
  }

  /** Confirmados por evento (card da listagem), em 1 consulta. */
  async countConfirmedByEventIds(eventIds: string[]) {
    if (eventIds.length === 0) return [];
    const rows = await prisma.order.groupBy({
      by: ["eventId"],
      where: { eventId: { in: eventIds }, ...confirmedWhere },
      _count: { _all: true },
    });
    return rows.map((row) => ({ eventId: row.eventId, confirmed: row._count._all }));
  }

  /** Eventos do lote em que o usuário tem participação ativa (pendente ou confirmada). */
  async findActiveEventIdsForUser(eventIds: string[], userId: string) {
    if (eventIds.length === 0) return [];
    const rows = await prisma.order.findMany({
      where: { eventId: { in: eventIds }, userId, status: { in: ACTIVE_PARTICIPATION_STATUSES } },
      select: { eventId: true },
    });
    return rows.map((row) => row.eventId);
  }

  // --- escritas (o service nunca chama `tx.<model>`) ---

  async create(
    data: {
      eventId: string;
      gameName: string;
      drawDate: Date | null;
      entryPriceCents: number;
      picksPerPerson: number;
      numbersToBet: number;
      prizeSena: Prisma.Decimal | null;
      prizeQuina: Prisma.Decimal | null;
      prizeQuadra: Prisma.Decimal | null;
    },
    tx: Tx,
  ) {
    return tx.bolao.create({ data, select: { id: true } });
  }

  async updateConfig(eventId: string, data: BolaoConfigUpdate, tx: Tx) {
    return tx.bolao.update({ where: { eventId }, data, select: { id: true } });
  }

  /** Grava a aposta final. `receiptUrl` só vem quando chegou foto nova. */
  async saveBet(
    bolaoId: string,
    data: {
      finalNumbers: number[];
      numbersToBet: number;
      betRegisteredAt: Date;
      receiptUrl?: string;
    },
    tx: Tx,
  ) {
    return tx.bolao.update({ where: { id: bolaoId }, data, select: { id: true } });
  }

  /**
   * Cria a participação com os números. Sem `confirmedAt` nasce PENDING/WAITING_PAYMENT
   * (quem entra); com `confirmedAt` nasce CONFIRMED/PAID (quem cria, RB-4).
   */
  async createParticipation(
    data: {
      userId: string;
      eventId: string;
      amountDueCents: number;
      numbers: number[];
      idempotencyKey?: string;
      confirmedAt?: Date;
    },
    tx: Tx,
  ) {
    const confirmed = data.confirmedAt !== undefined;
    return tx.order.create({
      data: {
        userId: data.userId,
        eventId: data.eventId,
        amountDueCents: data.amountDueCents,
        idempotencyKey: data.idempotencyKey ?? null,
        status: confirmed ? "CONFIRMED" : "PENDING",
        paymentStatus: confirmed ? "PAID" : "WAITING_PAYMENT",
        confirmedAt: data.confirmedAt ?? null,
        bolaoPicks: { create: data.numbers.map((number) => ({ number })) },
      },
      select: { id: true },
    });
  }

  /** Troca de números por diferença: os mantidos preservam o `createdAt` do voto (RB-9). */
  async replacePicks(orderId: string, change: { remove: number[]; add: number[] }, tx: Tx) {
    if (change.remove.length > 0) {
      await tx.bolaoPick.deleteMany({ where: { orderId, number: { in: change.remove } } });
    }
    if (change.add.length > 0) {
      await tx.bolaoPick.createMany({
        data: change.add.map((number) => ({ orderId, number })),
      });
    }
  }
}

export const bolaoRepository = new BolaoRepository();
