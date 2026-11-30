/**
 * Motor do Bolão (BOLAO) — puro: sem Prisma, sem I/O, sem relógio. Valida os números
 * (o voto de quem entra e a aposta final) e monta o ranking dos mais votados.
 * Números do bolão são inteiros de 1 a 60 e sempre saem em ordem crescente.
 */

/** Volante da Mega-Sena. */
export const BOLAO_NUMBER_MIN = 1;
export const BOLAO_NUMBER_MAX = 60;

/** Quantos números cada pessoa escolhe ao entrar no bolão (é o voto dela). */
export const BOLAO_PICKS_MIN = 1;
export const BOLAO_PICKS_MAX = 6;
export const BOLAO_PICKS_DEFAULT = 3;

/** Tamanho da aposta final (a Mega-Sena aceita de 6 a 20 números num jogo). */
export const BOLAO_BET_MIN = 6;
export const BOLAO_BET_MAX = 20;
export const BOLAO_BET_DEFAULT = 6;

/** Um voto: o número escolhido e quando a pessoa votou nele. */
export type BolaoVoteInput = { number: number; votedAt: Date };

/** Linha do ranking: `firstVotedAt` é o voto mais antigo do número (desempate). */
export type RankedNumber = { number: number; votes: number; firstVotedAt: Date };

export type BolaoRecommendation = {
  /** Os `numbersToBet` primeiros do ranking, em ordem crescente. */
  recommended: number[];
  /** Quantos números ainda faltam para completar a aposta (o organizador completa). */
  missing: number;
  /** O último que entrou tem os mesmos votos do primeiro que ficou de fora. */
  cutoffTie: boolean;
};

export type NumbersValidation =
  | { ok: true; numbers: number[] }
  | { ok: false; message: string };

/** Ordem crescente, sem mutar a entrada. */
export function sortNumbers(numbers: readonly number[]): number[] {
  return [...numbers].sort((a, b) => a - b);
}

/**
 * Ranking da RB-8: mais votos primeiro; empate → quem votou primeiro (menor
 * `votedAt`); empate de novo → menor número. A ordem da entrada não importa.
 */
export function rankNumbers(votes: readonly BolaoVoteInput[]): RankedNumber[] {
  const tally = new Map<number, { votes: number; firstVotedAt: Date }>();
  for (const vote of votes) {
    const current = tally.get(vote.number);
    if (!current) {
      tally.set(vote.number, { votes: 1, firstVotedAt: vote.votedAt });
      continue;
    }
    current.votes += 1;
    if (vote.votedAt.getTime() < current.firstVotedAt.getTime()) {
      current.firstVotedAt = vote.votedAt;
    }
  }

  return [...tally.entries()]
    .map(([number, entry]) => ({ number, votes: entry.votes, firstVotedAt: entry.firstVotedAt }))
    .sort(
      (a, b) =>
        b.votes - a.votes ||
        a.firstVotedAt.getTime() - b.firstVotedAt.getTime() ||
        a.number - b.number,
    );
}

/**
 * Recomendação da aposta: os `numbersToBet` primeiros do ranking. Com menos números
 * distintos votados que o tamanho da aposta, `missing` diz quantos o organizador completa.
 */
export function recommendNumbers(
  ranking: readonly RankedNumber[],
  numbersToBet: number,
): BolaoRecommendation {
  const size = Math.max(0, Math.floor(numbersToBet));
  const chosen = ranking.slice(0, size);
  const lastIn = chosen[chosen.length - 1];
  const firstOut = ranking[size];
  return {
    recommended: sortNumbers(chosen.map((entry) => entry.number)),
    missing: Math.max(size - ranking.length, 0),
    cutoffTie: lastIn !== undefined && firstOut !== undefined && lastIn.votes === firstOut.votes,
  };
}

/** Faixa (1..60, inteiros) e repetição valem para o voto e para a aposta. */
function checkRangeAndRepeats(raw: readonly number[]): NumbersValidation {
  for (const n of raw) {
    if (!Number.isInteger(n) || n < BOLAO_NUMBER_MIN || n > BOLAO_NUMBER_MAX) {
      return { ok: false, message: "Os números vão de 1 a 60." };
    }
  }
  if (new Set(raw).size !== raw.length) {
    return { ok: false, message: "Não repita números." };
  }
  return { ok: true, numbers: sortNumbers(raw) };
}

/** Voto de quem entra (RB-3): exatamente `expected` números, nada de "até". */
export function validatePicks(raw: readonly number[], expected: number): NumbersValidation {
  const checked = checkRangeAndRepeats(raw);
  if (!checked.ok) return checked;
  if (checked.numbers.length !== expected) {
    return {
      ok: false,
      message:
        expected === 1
          ? "Escolha exatamente 1 número."
          : `Escolha exatamente ${expected} números.`,
    };
  }
  return checked;
}

/** Aposta final (RB-11): de 6 a 20 números distintos do volante. */
export function validateBetNumbers(raw: readonly number[]): NumbersValidation {
  const checked = checkRangeAndRepeats(raw);
  if (!checked.ok) return checked;
  if (checked.numbers.length < BOLAO_BET_MIN || checked.numbers.length > BOLAO_BET_MAX) {
    return { ok: false, message: "A aposta precisa ter de 6 a 20 números." };
  }
  return checked;
}

/**
 * Valor em reais com no máximo 2 casas. Compara pelo arredondamento em texto porque,
 * perto de R$ 10 bilhões (prêmio da Mega da Virada), `valor * 100` em float já erra
 * na quarta casa e reprovaria um valor válido.
 */
export function hasAtMostTwoDecimals(value: number): boolean {
  return Number.isFinite(value) && Number(value.toFixed(2)) === value;
}
