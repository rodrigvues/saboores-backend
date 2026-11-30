import {
  Prisma,
  type Bolao,
  type EventStatus,
  type OrderStatus,
  type PaymentStatus,
} from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { removeBolaoReceipt, uploadBolaoReceipt } from "../lib/storage.js";
import {
  bolaoRepository,
  type BolaoConfigUpdate,
  type BolaoLockRow,
  type BolaoParticipantRow,
} from "../repositories/bolao.repository.js";
import { eventRepository, type EventUpdateData } from "../repositories/event.repository.js";
import { orderRepository } from "../repositories/order.repository.js";
import { auditService, AuditAction } from "./audit.service.js";
import { emailService } from "./email.service.js";
import { HttpError } from "../utils/http-error.js";
import { centsToReais, reaisToCents } from "../utils/money.js";
import { ACTIVE_PARTICIPATION_STATUSES, VALID_ORDER_STATUSES } from "../constants/order.js";
import {
  rankNumbers,
  recommendNumbers,
  sortNumbers,
  validateBetNumbers,
  validatePicks,
} from "./bolao.engine.js";
import {
  toBolaoBlockDto,
  toBolaoCardDto,
  toBolaoVotesDto,
  type BolaoBlockDto,
  type BolaoDashboardDto,
  type BolaoEntryDto,
  type BolaoVotesDto,
} from "../dtos/bolao.dto.js";
import type { CancelOrderDto } from "../dtos/order.dto.js";
import type { EventSummaryDto } from "../dtos/event.dto.js";
import type {
  BolaoConfigInput,
  JoinBolaoInput,
  RegisterBetInput,
  UpdateBolaoConfigInput,
  UpdateMyNumbersInput,
} from "../schemas/bolao.schema.js";

/** O mínimo da rodada que a participação de quem vê precisa mostrar. */
type EntryEventRef = {
  id: string;
  name: string;
  status: EventStatus;
  pixKey: string | null;
  pixQrUrl: string | null;
};

type ReplayRow = NonNullable<Awaited<ReturnType<typeof bolaoRepository.findByIdempotencyKey>>>;

const isActive = (status: OrderStatus) =>
  (ACTIVE_PARTICIPATION_STATUSES as string[]).includes(status);

/** "Confirmado" (RB-5): pagamento confirmado e pedido válido. Só ele conta (RB-6). */
const isConfirmed = (p: { status: OrderStatus; paymentStatus: PaymentStatus }) =>
  p.paymentStatus === "PAID" && (VALID_ORDER_STATUSES as string[]).includes(p.status);

const numbersOf = (p: { bolaoPicks: { number: number }[] }) =>
  sortNumbers(p.bolaoPicks.map((pick) => pick.number));

/** Prêmio em reais vira Decimal com 2 casas; ausente ou `null` vira `null` (sem estimativa). */
function toPrizeDecimal(value: number | null | undefined): Prisma.Decimal | null {
  return value === null || value === undefined ? null : new Prisma.Decimal(value.toFixed(2));
}

const notApplicableError = () =>
  new HttpError(422, "Esta rodada não é um bolão.", "BOLAO_NOT_APPLICABLE");
const entriesClosedError = () =>
  new HttpError(409, "As entradas deste bolão estão fechadas.", "EVENT_NOT_OPEN");
const betRegisteredError = (message: string) =>
  new HttpError(409, message, "BOLAO_BET_REGISTERED");
const invalidNumbersError = (message: string) =>
  new HttpError(422, message, "BOLAO_INVALID_NUMBERS");
const cancelledEntryError = () =>
  new HttpError(
    409,
    "Sua entrada neste bolão foi cancelada pelo organizador.",
    "BOLAO_PARTICIPATION_CANCELLED",
  );
const keyReusedError = () =>
  new HttpError(
    409,
    "Esta confirmação já foi usada. Recarregue a rodada e tente de novo.",
    "IDEMPOTENCY_KEY_REUSED",
  );

/**
 * Camada que conecta o motor puro (`bolao.engine`) aos dados. Toda escrita roda sob o
 * lock da linha do `Bolao` (entrar, trocar números, cancelar, fechar/reabrir entradas
 * e registrar a aposta). Só participação confirmada conta em voto e contagem (RB-6).
 */
class BolaoService {
  // ── Criação (recebe a transação do POST /events) ─────────────

  async createForEvent(params: {
    tx: Prisma.TransactionClient;
    eventId: string;
    creatorUserId: string;
    input: BolaoConfigInput;
  }): Promise<void> {
    const { tx, eventId, creatorUserId, input } = params;
    // O zod já barrou números inválidos; aqui o motor só normaliza a ordem (rede).
    const picks = validatePicks(input.myNumbers, input.picksPerPerson);
    if (!picks.ok) throw invalidNumbersError(picks.message);
    const entryPriceCents = reaisToCents(input.entryPrice);

    await bolaoRepository.create(
      {
        eventId,
        gameName: input.gameName,
        drawDate: input.drawDate ?? null,
        entryPriceCents,
        picksPerPerson: input.picksPerPerson,
        numbersToBet: input.numbersToBet,
        prizeSena: toPrizeDecimal(input.prizeSena),
        prizeQuina: toPrizeDecimal(input.prizeQuina),
        prizeQuadra: toPrizeDecimal(input.prizeQuadra),
      },
      tx,
    );

    // RB-4: quem cria sempre participa, e a cota dele já nasce confirmada (o dinheiro é dele).
    await bolaoRepository.createParticipation(
      {
        userId: creatorUserId,
        eventId,
        amountDueCents: entryPriceCents,
        numbers: picks.numbers,
        confirmedAt: new Date(),
      },
      tx,
    );
  }

  // ── Envelope de transação ────────────────────────────────────

  private async withBolaoLock<T>(
    eventId: string,
    work: (ctx: { tx: Prisma.TransactionClient; bolao: BolaoLockRow }) => Promise<T>,
  ): Promise<T> {
    try {
      return await prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '3s'`);
          const bolao = await bolaoRepository.lockByEventId(eventId, tx);
          if (!bolao) throw await this.missingBolaoError(eventId);
          return work({ tx, bolao });
        },
        { timeout: 10_000, maxWait: 5_000, isolationLevel: "ReadCommitted" },
      );
    } catch (error) {
      if (this.isLockTimeout(error) || this.isPoolTimeout(error)) {
        throw new HttpError(
          503,
          "O bolão está recebendo muita gente agora. Tente de novo em instantes.",
          "BOLAO_BUSY",
        );
      }
      throw error;
    }
  }

  /** Sem linha de bolão: ou a rodada não existe (404) ou é de outro modo (422). */
  private async missingBolaoError(eventId: string): Promise<HttpError> {
    const exists = await eventRepository.existsById(eventId);
    return exists ? notApplicableError() : new HttpError(404, "Evento não encontrado.");
  }

  private isLockTimeout(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2010" &&
      (error.meta as { code?: string } | undefined)?.code === "55P03"
    );
  }

  private isPoolTimeout(error: unknown): boolean {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2024";
  }

  // ── join ─────────────────────────────────────────────────────

  async join(params: {
    eventId: string;
    userId: string;
    input: JoinBolaoInput;
  }): Promise<{ created: boolean; dto: BolaoEntryDto }> {
    const { eventId, userId, input } = params;
    const replay = await bolaoRepository.findByIdempotencyKey(input.idempotencyKey);
    if (replay) return this.resolveReplay(replay, params);

    const event = await orderRepository.findEventForOrder(eventId);
    if (!event) throw new HttpError(404, "Evento não encontrado.");
    if (event.kind !== "BOLAO") throw notApplicableError();
    if (event.status !== "OPEN") throw entriesClosedError();

    const result = await this.withBolaoLock(eventId, async ({ tx, bolao }) => {
      // Relê o status dentro do lock: fechar entradas também passa por esta linha.
      if ((await eventRepository.findStatus(eventId, tx)) !== "OPEN") throw entriesClosedError();
      if (bolao.betRegisteredAt) {
        throw betRegisteredError("A aposta já foi registrada; não dá mais para entrar.");
      }

      const replayInside = await bolaoRepository.findByIdempotencyKey(input.idempotencyKey, tx);
      if (replayInside) {
        if (replayInside.eventId !== eventId || replayInside.userId !== userId) {
          throw keyReusedError();
        }
        return { created: false as const, orderId: replayInside.id, numbers: numbersOf(replayInside) };
      }

      const already = await bolaoRepository.findParticipationByUser(eventId, userId, tx);
      if (already) throw new HttpError(409, "Você já está neste bolão.", "BOLAO_ALREADY_JOINED");

      const picks = validatePicks(input.numbers, bolao.picksPerPerson);
      if (!picks.ok) throw invalidNumbersError(picks.message);

      // RB-5: entra pendente, com a cota congelada no pedido.
      const order = await bolaoRepository.createParticipation(
        {
          userId,
          eventId,
          amountDueCents: bolao.entryPriceCents,
          numbers: picks.numbers,
          idempotencyKey: input.idempotencyKey,
        },
        tx,
      );
      return { created: true as const, orderId: order.id, numbers: picks.numbers };
    }).catch((error: unknown) => {
      // A mesma chave entrando em outro bolão ao mesmo tempo: o índice único segura.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw keyReusedError();
      }
      throw error;
    });

    if (result.created) {
      await auditService.log({
        actorId: userId,
        action: AuditAction.BOLAO_JOIN,
        targetId: result.orderId,
        metadata: { eventId, numbers: result.numbers },
      });
    }
    const dto = await this.getMyEntry(eventId, userId);
    if (!dto) throw cancelledEntryError();
    return { created: result.created, dto };
  }

  private async resolveReplay(
    replay: ReplayRow,
    params: { eventId: string; userId: string },
  ): Promise<{ created: false; dto: BolaoEntryDto }> {
    if (replay.eventId !== params.eventId || replay.userId !== params.userId) {
      throw keyReusedError();
    }
    if (!isActive(replay.status)) throw cancelledEntryError();
    const dto = await this.getMyEntry(params.eventId, params.userId);
    if (!dto) throw cancelledEntryError();
    return { created: false, dto };
  }

  // ── Troca dos próprios números (RB-9) ────────────────────────

  async updateMyNumbers(params: {
    eventId: string;
    userId: string;
    input: UpdateMyNumbersInput;
  }): Promise<BolaoEntryDto> {
    const { eventId, userId, input } = params;
    const event = await orderRepository.findEventForOrder(eventId);
    if (!event) throw new HttpError(404, "Evento não encontrado.");
    if (event.kind !== "BOLAO") throw notApplicableError();
    if (event.status !== "OPEN") throw entriesClosedError();

    const change = await this.withBolaoLock(eventId, async ({ tx, bolao }) => {
      if ((await eventRepository.findStatus(eventId, tx)) !== "OPEN") throw entriesClosedError();
      if (bolao.betRegisteredAt) {
        throw betRegisteredError("A aposta já foi registrada; os números não mudam mais.");
      }
      const order = await bolaoRepository.findParticipationByUser(eventId, userId, tx);
      if (!order) throw new HttpError(404, "Você não está neste bolão.", "BOLAO_NOT_PARTICIPANT");

      const picks = validatePicks(input.numbers, bolao.picksPerPerson);
      if (!picks.ok) throw invalidNumbersError(picks.message);

      // Diferença, não troca total: o número mantido preserva o horário do voto (desempate).
      const before = numbersOf(order);
      const remove = before.filter((n) => !picks.numbers.includes(n));
      const add = picks.numbers.filter((n) => !before.includes(n));
      if (remove.length > 0 || add.length > 0) {
        await bolaoRepository.replacePicks(order.id, { remove, add }, tx);
      }
      return {
        orderId: order.id,
        from: before,
        to: picks.numbers,
        changed: remove.length > 0 || add.length > 0,
      };
    });

    if (change.changed) {
      await auditService.log({
        actorId: userId,
        action: AuditAction.BOLAO_NUMBERS_UPDATE,
        targetId: change.orderId,
        metadata: { eventId, from: change.from, to: change.to },
      });
    }
    const dto = await this.getMyEntry(eventId, userId);
    if (!dto) throw new HttpError(404, "Você não está neste bolão.", "BOLAO_NOT_PARTICIPANT");
    return dto;
  }

  // ── Registro da aposta (RB-10/RB-11) ─────────────────────────

  /** Entradas fechadas e ninguém aguardando confirmação. */
  private assertReadyForBet(status: EventStatus | null, participants: BolaoParticipantRow[]): void {
    if (status === null) throw new HttpError(404, "Evento não encontrado.");
    if (status !== "CLOSED") {
      throw new HttpError(409, "Feche as entradas antes de registrar a aposta.", "BOLAO_ENTRIES_OPEN");
    }
    if (participants.some((p) => !isConfirmed(p))) {
      throw new HttpError(
        422,
        "Ainda tem gente aguardando confirmação. Confirme o pagamento ou cancele antes de registrar a aposta.",
        "BOLAO_PENDING_PARTICIPANTS",
      );
    }
  }

  /**
   * Registra (ou corrige) a aposta final. Valida tudo ANTES de subir a foto, sobe a foto
   * (opcional) e grava sob o lock revalidando. Um novo envio sem foto mantém a anterior;
   * com foto, a anterior sai do bucket depois do commit, e a nova sai se a gravação falhar.
   * Só o primeiro registro avisa os confirmados por e-mail.
   */
  async registerBet(params: {
    eventId: string;
    actorId: string;
    input: RegisterBetInput;
    evidence: { buffer: Buffer; contentType: string } | null;
  }): Promise<BolaoDashboardDto> {
    const { eventId } = params;

    const current = await bolaoRepository.findByEventId(eventId);
    if (!current) throw await this.missingBolaoError(eventId);
    this.assertReadyForBet(
      await eventRepository.findStatus(eventId),
      await bolaoRepository.findParticipants(eventId),
    );
    const bet = validateBetNumbers(params.input.numbers);
    if (!bet.ok) throw invalidNumbersError(bet.message);
    const finalNumbers = bet.numbers;

    // Chave nova e não previsível a cada envio: a nota não se acha montando a URL (RB-7).
    const receiptUrl = params.evidence
      ? await uploadBolaoReceipt({
          eventId,
          buffer: params.evidence.buffer,
          contentType: params.evidence.contentType,
        })
      : null;

    const { firstTime, replacedReceiptUrl } = await this.withBolaoLock(
      eventId,
      async ({ tx, bolao }) => {
        // O mundo pode ter mudado durante o upload (reabriram as entradas, alguém entrou).
        this.assertReadyForBet(
          await eventRepository.findStatus(eventId, tx),
          await bolaoRepository.findParticipants(eventId, tx),
        );
        await bolaoRepository.saveBet(
          bolao.id,
          {
            finalNumbers,
            // Depois do registro, o tamanho da aposta vem dela (RB-10).
            numbersToBet: finalNumbers.length,
            // Corrigir a aposta mantém a data do primeiro registro.
            betRegisteredAt: bolao.betRegisteredAt ?? new Date(),
            ...(receiptUrl ? { receiptUrl } : {}),
          },
          tx,
        );
        return {
          firstTime: bolao.betRegisteredAt === null,
          // Lida sob o lock: é exatamente a foto que esta gravação substituiu.
          replacedReceiptUrl: receiptUrl ? bolao.receiptUrl : null,
        };
      },
    ).catch((error: unknown) => {
      // Nada foi gravado: a foto que acabou de subir não fica solta no bucket.
      if (receiptUrl) void removeBolaoReceipt({ eventId, url: receiptUrl });
      throw error;
    });

    // A foto antiga só sai depois do commit (best-effort, como o e-mail).
    if (replacedReceiptUrl) void removeBolaoReceipt({ eventId, url: replacedReceiptUrl });

    await auditService.log({
      actorId: params.actorId,
      action: AuditAction.BOLAO_BET_REGISTERED,
      targetId: eventId,
      metadata: { numbers: finalNumbers, firstTime },
    });
    if (firstTime) void this.notifyBetRegistered(eventId);
    return this.getDashboard(eventId);
  }

  // ── PATCH /events/:id no bolão (RB-10/RB-14) ─────────────────

  /**
   * Grava a rodada e a config do bolão sob o lock, para "fechar/reabrir entradas" não
   * cruzar com o registro da aposta nem com uma entrada nova. Depois da aposta, status e
   * tamanho da aposta não mudam; Pix/QR, nome, datas, jogo, sorteio e prêmios continuam.
   */
  async applyEventUpdate(params: {
    eventId: string;
    eventData: EventUpdateData;
    config: UpdateBolaoConfigInput | undefined;
  }): Promise<void> {
    const { eventId, eventData, config } = params;
    await this.withBolaoLock(eventId, async ({ tx, bolao }) => {
      if (bolao.betRegisteredAt) {
        const status = await eventRepository.findStatus(eventId, tx);
        if (eventData.status !== undefined && eventData.status !== status) {
          throw betRegisteredError("A aposta já foi registrada; as entradas não reabrem mais.");
        }
        if (config?.numbersToBet !== undefined && config.numbersToBet !== bolao.numbersToBet) {
          throw betRegisteredError(
            "A aposta já foi registrada; a quantidade de números vem da aposta.",
          );
        }
      }
      const configData = this.toConfigUpdate(config);
      if (configData) await bolaoRepository.updateConfig(eventId, configData, tx);
      await eventRepository.update(eventId, eventData, tx);
    });
  }

  /** Só o que veio no PATCH; `null` limpa a data do sorteio e os prêmios. */
  private toConfigUpdate(config: UpdateBolaoConfigInput | undefined): BolaoConfigUpdate | null {
    if (!config) return null;
    const data: BolaoConfigUpdate = {};
    if (config.gameName !== undefined) data.gameName = config.gameName;
    if (config.drawDate !== undefined) data.drawDate = config.drawDate;
    if (config.numbersToBet !== undefined) data.numbersToBet = config.numbersToBet;
    if (config.prizeSena !== undefined) data.prizeSena = toPrizeDecimal(config.prizeSena);
    if (config.prizeQuina !== undefined) data.prizeQuina = toPrizeDecimal(config.prizeQuina);
    if (config.prizeQuadra !== undefined) data.prizeQuadra = toPrizeDecimal(config.prizeQuadra);
    return Object.keys(data).length > 0 ? data : null;
  }

  // ── Cancelamento pelo organizador (RB-12) ────────────────────

  /** Sob o lock: um cancelamento não cruza com o registro da aposta. */
  async cancelParticipation(params: {
    eventId: string;
    orderId: string;
    creatorUserId: string;
  }): Promise<CancelOrderDto> {
    return this.withBolaoLock(params.eventId, async ({ tx, bolao }) => {
      const order = await bolaoRepository.findParticipationById(params.orderId, tx);
      if (!order || order.eventId !== params.eventId) {
        throw new HttpError(404, "Pedido não encontrado.");
      }
      if (!isActive(order.status)) throw new HttpError(409, "Pedido já está cancelado.");
      if (order.userId === params.creatorUserId) {
        throw new HttpError(422, "Quem criou o bolão sempre participa.", "BOLAO_CREATOR_REQUIRED");
      }
      if (bolao.betRegisteredAt) {
        throw betRegisteredError("A aposta já foi registrada; a lista de participantes não muda mais.");
      }

      const cancelled = await orderRepository.cancel(params.orderId, tx);
      return {
        id: cancelled.id,
        status: cancelled.status,
        paymentStatus: cancelled.paymentStatus,
        cancelledAt: cancelled.cancelledAt,
      };
    });
  }

  // ── Leituras ─────────────────────────────────────────────────

  /** Rodada é um bolão? (guarda de rotas que não se aplicam a ele). */
  async isBolao(eventId: string): Promise<boolean> {
    return (await bolaoRepository.findByEventId(eventId)) !== null;
  }

  /** Votos de quem está confirmado (RB-6) → ranking e recomendação (RB-8). */
  private buildVotes(confirmed: BolaoParticipantRow[], numbersToBet: number): BolaoVotesDto {
    const ranking = rankNumbers(
      confirmed.flatMap((p) =>
        p.bolaoPicks.map((pick) => ({ number: pick.number, votedAt: pick.createdAt })),
      ),
    );
    return toBolaoVotesDto(ranking, recommendNumbers(ranking, numbersToBet), confirmed.length);
  }

  /** Participação de quem vê. Pendente vê os próprios números e o Pix, mas não os votos (RB-7). */
  private buildEntry(params: {
    event: EntryEventRef;
    bolao: Bolao;
    participants: BolaoParticipantRow[];
    userId: string;
  }): BolaoEntryDto | null {
    const { event, bolao, participants, userId } = params;
    const mine = participants.find((p) => p.userId === userId);
    if (!mine) return null;
    const confirmed = isConfirmed(mine);

    return {
      id: mine.id,
      kind: "BOLAO",
      status: mine.status,
      paymentStatus: mine.paymentStatus,
      createdAt: mine.createdAt,
      confirmedAt: mine.confirmedAt,
      event: { id: event.id, title: event.name },
      numbers: numbersOf(mine),
      amountDue: centsToReais(mine.amountDueCents ?? bolao.entryPriceCents),
      isConfirmed: confirmed,
      canEditNumbers: event.status === "OPEN" && bolao.betRegisteredAt === null,
      pixKey: event.pixKey,
      pixQrUrl: event.pixQrUrl,
      votes: confirmed ? this.buildVotes(participants.filter(isConfirmed), bolao.numbersToBet) : null,
    };
  }

  /** Participação ativa do usuário no bolão (ou null). Respostas de join/my-numbers. */
  async getMyEntry(eventId: string, userId: string): Promise<BolaoEntryDto | null> {
    const bolao = await bolaoRepository.findByEventId(eventId);
    if (!bolao) return null;
    const event = await eventRepository.findById(eventId);
    if (!event) return null;
    const participants = await bolaoRepository.findParticipants(eventId);
    return this.buildEntry({ event, bolao, participants, userId });
  }

  /** GET /events/:id — bloco do bolão do ponto de vista de quem vê + a participação dele. */
  async getViewForEvent(
    event: EntryEventRef,
    userId: string,
  ): Promise<{ block: BolaoBlockDto | null; myEntry: BolaoEntryDto | null }> {
    const bolao = await bolaoRepository.findByEventId(event.id);
    if (!bolao) return { block: null, myEntry: null };
    const participants = await bolaoRepository.findParticipants(event.id);
    const myEntry = this.buildEntry({ event, bolao, participants, userId });

    return {
      // Aposta final e foto da nota só para participante confirmado (RB-7).
      block: toBolaoBlockDto(bolao, {
        confirmedParticipants: participants.filter(isConfirmed).length,
        revealBet: myEntry?.isConfirmed === true,
      }),
      myEntry,
    };
  }

  /** Painel do organizador (GET /events/:id/summary): tudo, inclusive os pendentes. */
  async getDashboard(eventId: string): Promise<BolaoDashboardDto> {
    const bolao = await bolaoRepository.findByEventId(eventId);
    if (!bolao) throw await this.missingBolaoError(eventId);
    const event = await eventRepository.findById(eventId);
    if (!event) throw new HttpError(404, "Evento não encontrado.");
    const participants = await bolaoRepository.findParticipants(eventId);
    const confirmed = participants.filter(isConfirmed);
    const votes = this.buildVotes(confirmed, bolao.numbersToBet);

    return {
      kind: "BOLAO",
      event: {
        id: event.id,
        title: event.name,
        status: event.status,
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        pixKey: event.pixKey,
        pixQrUrl: event.pixQrUrl,
      },
      bolao: toBolaoBlockDto(bolao, {
        confirmedParticipants: confirmed.length,
        revealBet: true,
      }),
      stats: {
        confirmedParticipants: confirmed.length,
        pendingParticipants: participants.length - confirmed.length,
        collectedAmount: centsToReais(confirmed.length * bolao.entryPriceCents),
        distinctNumbers: votes.ranking.length,
      },
      votes,
      byPerson: participants.map((p) => ({
        orderId: p.id,
        user: {
          id: p.user.id,
          fullName: `${p.user.name} ${p.user.surname}`,
          email: p.user.email,
        },
        status: p.status,
        paymentStatus: p.paymentStatus,
        numbers: numbersOf(p),
        amountDue: centsToReais(p.amountDueCents ?? bolao.entryPriceCents),
        isCreator: p.userId === event.createdByUser.id,
        joinedAt: p.createdAt,
        confirmedAt: p.confirmedAt,
      })),
    };
  }

  /** Card da listagem: dados públicos + confirmados + se quem vê já está dentro. */
  async attachToSummaries(
    summaries: EventSummaryDto[],
    viewerId: string,
  ): Promise<EventSummaryDto[]> {
    const ids = summaries.filter((s) => s.kind === "BOLAO").map((s) => s.id);
    if (ids.length === 0) return summaries;

    const boloes = await bolaoRepository.findManyByEventIds(ids);
    const bolaoByEvent = new Map(boloes.map((b) => [b.eventId, b]));
    const counts = await bolaoRepository.countConfirmedByEventIds(ids);
    const confirmedByEvent = new Map(counts.map((c) => [c.eventId, c.confirmed]));
    const mine = new Set(await bolaoRepository.findActiveEventIdsForUser(ids, viewerId));

    for (const summary of summaries) {
      if (summary.kind !== "BOLAO") continue;
      const bolao = bolaoByEvent.get(summary.id);
      if (!bolao) continue;
      summary.bolao = toBolaoCardDto(bolao, confirmedByEvent.get(summary.id) ?? 0);
      summary.viewerIsParticipant = mine.has(summary.id);
    }
    return summaries;
  }

  // ── E-mails pós-commit ───────────────────────────────────────

  private async notifyBetRegistered(eventId: string): Promise<void> {
    try {
      const bolao = await bolaoRepository.findByEventId(eventId);
      const event = await eventRepository.findById(eventId);
      if (!bolao || !event) return;
      const finalNumbers = sortNumbers(bolao.finalNumbers);
      const participants = await bolaoRepository.findParticipants(eventId);
      for (const p of participants.filter(isConfirmed)) {
        await emailService.sendBolaoBetRegistered({
          to: p.user.email,
          name: p.user.name,
          eventName: event.name,
          eventId,
          gameName: bolao.gameName,
          drawDate: bolao.drawDate,
          numbers: finalNumbers,
          myNumbers: numbersOf(p),
        });
      }
    } catch (error) {
      console.error("[bolao] falha ao avisar a aposta registrada", error);
    }
  }
}

export const bolaoService = new BolaoService();
