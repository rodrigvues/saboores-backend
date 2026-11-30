import type { EventStatus, OrderStatus, PaymentStatus, Prisma } from "@prisma/client";
import { centsToReais } from "../utils/money.js";
import {
  sortNumbers,
  type BolaoRecommendation,
  type RankedNumber,
} from "../services/bolao.engine.js";

/**
 * DTOs do bolão. Unidade de cada campo: `entryPrice`/`amountDue`/`collectedAmount`/
 * `prize*` em string são REAIS com 2 casas; números do volante são inteiros de 1 a 60,
 * sempre em ordem crescente; contagens são inteiros. Nenhum centavo atravessa o fio.
 * Só participação CONFIRMADA entra em contagem e em voto (RB-6).
 */

export type BolaoVoteDto = { number: number; votes: number };

export type BolaoVotesDto = {
  /** Só votos de quem já está confirmado, na ordem da RB-8. */
  ranking: BolaoVoteDto[];
  /** Os `numbersToBet` primeiros do ranking, em ordem crescente. */
  recommendedNumbers: number[];
  /** max(numbersToBet - números distintos votados, 0): o organizador completa. */
  missingNumbers: number;
  /** O último recomendado tem os mesmos votos do primeiro que ficou de fora. */
  cutoffTie: boolean;
  /** Participantes confirmados (quem conta nos votos). */
  totalVoters: number;
};

/** Bloco embutido no GET /events/:id (do ponto de vista de quem vê) e no painel. */
export type BolaoBlockDto = {
  gameName: string;
  drawDate: Date | null;
  entryPrice: string;
  picksPerPerson: number;
  numbersToBet: number;
  confirmedParticipants: number;
  prizeSena: string | null;
  prizeQuina: string | null;
  prizeQuadra: string | null;
  betRegisteredAt: Date | null;
  /** Só para participante confirmado (no painel, sempre). Vazio antes do registro. */
  finalNumbers: number[] | null;
  /** Idem: foto da nota, quando houver. */
  receiptUrl: string | null;
};

/** Card da listagem (GET /events e /events/managed). Sem voto nenhum. */
export type BolaoCardDto = {
  gameName: string;
  drawDate: Date | null;
  entryPrice: string;
  confirmedParticipants: number;
  numbersToBet: number;
  betRegisteredAt: Date | null;
};

/** Participação de quem vê (EventDetailsDto.myBolaoEntry; respostas de join/my-numbers). */
export type BolaoEntryDto = {
  id: string;
  kind: "BOLAO";
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  createdAt: Date;
  confirmedAt: Date | null;
  event: { id: string; title: string };
  numbers: number[];
  amountDue: string;
  isConfirmed: boolean;
  /** Rodada OPEN e aposta ainda não registrada (RB-9). */
  canEditNumbers: boolean;
  pixKey: string | null;
  pixQrUrl: string | null;
  /** Só quando `isConfirmed` (RB-7). */
  votes: BolaoVotesDto | null;
};

export type BolaoDashboardPerson = {
  orderId: string;
  user: { id: string; fullName: string; email: string };
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  numbers: number[];
  amountDue: string;
  isCreator: boolean;
  joinedAt: Date;
  confirmedAt: Date | null;
};

export type BolaoDashboardDto = {
  kind: "BOLAO";
  event: {
    id: string;
    title: string;
    status: EventStatus;
    startsAt: Date;
    endsAt: Date;
    pixKey: string | null;
    pixQrUrl: string | null;
  };
  /** `finalNumbers`/`receiptUrl` sempre preenchidos aqui (painel do organizador). */
  bolao: BolaoBlockDto;
  stats: {
    confirmedParticipants: number;
    pendingParticipants: number;
    /** Confirmados × cota. */
    collectedAmount: string;
    /** Números distintos votados por quem está confirmado. */
    distinctNumbers: number;
  };
  votes: BolaoVotesDto;
  /** Participações ativas (pendentes e confirmadas), em ordem de entrada. */
  byPerson: BolaoDashboardPerson[];
};

type BolaoRecord = {
  gameName: string;
  drawDate: Date | null;
  entryPriceCents: number;
  picksPerPerson: number;
  numbersToBet: number;
  prizeSena: Prisma.Decimal | null;
  prizeQuina: Prisma.Decimal | null;
  prizeQuadra: Prisma.Decimal | null;
  finalNumbers: number[];
  receiptUrl: string | null;
  betRegisteredAt: Date | null;
};

/** Prêmio estimado (Decimal) vira reais com 2 casas no fio. */
function prizeToReais(value: Prisma.Decimal | null): string | null {
  return value === null ? null : value.toFixed(2);
}

export function toBolaoBlockDto(
  bolao: BolaoRecord,
  params: { confirmedParticipants: number; revealBet: boolean },
): BolaoBlockDto {
  return {
    gameName: bolao.gameName,
    drawDate: bolao.drawDate,
    entryPrice: centsToReais(bolao.entryPriceCents),
    picksPerPerson: bolao.picksPerPerson,
    numbersToBet: bolao.numbersToBet,
    confirmedParticipants: params.confirmedParticipants,
    prizeSena: prizeToReais(bolao.prizeSena),
    prizeQuina: prizeToReais(bolao.prizeQuina),
    prizeQuadra: prizeToReais(bolao.prizeQuadra),
    betRegisteredAt: bolao.betRegisteredAt,
    finalNumbers: params.revealBet ? sortNumbers(bolao.finalNumbers ?? []) : null,
    receiptUrl: params.revealBet ? bolao.receiptUrl : null,
  };
}

export function toBolaoCardDto(bolao: BolaoRecord, confirmedParticipants: number): BolaoCardDto {
  return {
    gameName: bolao.gameName,
    drawDate: bolao.drawDate,
    entryPrice: centsToReais(bolao.entryPriceCents),
    confirmedParticipants,
    numbersToBet: bolao.numbersToBet,
    betRegisteredAt: bolao.betRegisteredAt,
  };
}

export function toBolaoVotesDto(
  ranking: RankedNumber[],
  recommendation: BolaoRecommendation,
  totalVoters: number,
): BolaoVotesDto {
  return {
    ranking: ranking.map((entry) => ({ number: entry.number, votes: entry.votes })),
    recommendedNumbers: recommendation.recommended,
    missingNumbers: recommendation.missing,
    cutoffTie: recommendation.cutoffTie,
    totalVoters,
  };
}
