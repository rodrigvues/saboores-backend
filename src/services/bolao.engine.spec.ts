/**
 * Teste ad-hoc do motor do bolão (rode com `npm run test:bolao`). Sem test runner:
 * `node:assert`. Cobre o ranking e a recomendação da RB-8, a validação do voto
 * (RB-3) e da aposta final (RB-11) e o limite de casas decimais dos valores.
 */
import assert from "node:assert/strict";
import {
  BOLAO_BET_DEFAULT,
  BOLAO_BET_MAX,
  BOLAO_BET_MIN,
  BOLAO_NUMBER_MAX,
  BOLAO_NUMBER_MIN,
  BOLAO_PICKS_DEFAULT,
  BOLAO_PICKS_MAX,
  BOLAO_PICKS_MIN,
  hasAtMostTwoDecimals,
  rankNumbers,
  recommendNumbers,
  sortNumbers,
  validateBetNumbers,
  validatePicks,
} from "./bolao.engine.js";
import type { BolaoVoteInput } from "./bolao.engine.js";

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/** Voto no minuto `minute` de uma base fixa (o motor não lê relógio). */
const vote = (number: number, minute: number): BolaoVoteInput => ({
  number,
  votedAt: new Date(Date.UTC(2026, 11, 1, 12, minute)),
});

const numbersOf = (ranking: { number: number }[]) => ranking.map((entry) => entry.number);

console.log("bolao.engine");

test("B1 constantes do volante, do voto e da aposta", () => {
  assert.deepEqual(
    [BOLAO_NUMBER_MIN, BOLAO_NUMBER_MAX, BOLAO_PICKS_MIN, BOLAO_PICKS_MAX, BOLAO_PICKS_DEFAULT],
    [1, 60, 1, 6, 3],
  );
  assert.deepEqual([BOLAO_BET_MIN, BOLAO_BET_MAX, BOLAO_BET_DEFAULT], [6, 20, 6]);
});

test("B2 ranking vazio", () => {
  assert.deepEqual(rankNumbers([]), []);
});

test("B3 mais votados primeiro, com a contagem", () => {
  const ranking = rankNumbers([vote(10, 0), vote(42, 1), vote(42, 2), vote(7, 3), vote(42, 4), vote(7, 5)]);
  assert.deepEqual(
    ranking.map((entry) => [entry.number, entry.votes]),
    [
      [42, 3],
      [7, 2],
      [10, 1],
    ],
  );
});

test("B4 empate em votos: quem votou primeiro fica na frente", () => {
  // 50 e 3 têm 2 votos; o primeiro voto no 50 veio antes do primeiro voto no 3.
  const ranking = rankNumbers([vote(3, 5), vote(50, 1), vote(3, 6), vote(50, 9)]);
  assert.deepEqual(numbersOf(ranking), [50, 3]);
});

test("B5 empate em votos e no horário: menor número primeiro", () => {
  const ranking = rankNumbers([vote(33, 2), vote(8, 2), vote(21, 2)]);
  assert.deepEqual(numbersOf(ranking), [8, 21, 33]);
});

test("B6 firstVotedAt é o voto mais antigo, mesmo fora de ordem", () => {
  const ranking = rankNumbers([vote(12, 30), vote(12, 4), vote(12, 15)]);
  assert.equal(ranking[0].votes, 3);
  assert.equal(ranking[0].firstVotedAt.getTime(), vote(12, 4).votedAt.getTime());
});

test("B7 recomendados são os N primeiros, em ordem crescente", () => {
  const ranking = rankNumbers([
    vote(60, 0), vote(60, 1), vote(60, 2),
    vote(5, 3), vote(5, 4),
    vote(33, 5), vote(33, 6),
    vote(1, 7), vote(2, 8), vote(3, 9), vote(4, 10),
  ]);
  const rec = recommendNumbers(ranking, 6);
  assert.deepEqual(rec.recommended, [1, 2, 3, 5, 33, 60]);
  assert.equal(rec.missing, 0);
});

test("B8 menos números distintos que a aposta: missing", () => {
  const ranking = rankNumbers([vote(9, 0), vote(9, 1), vote(18, 2), vote(27, 3)]);
  const rec = recommendNumbers(ranking, 6);
  assert.deepEqual(rec.recommended, [9, 18, 27]);
  assert.equal(rec.missing, 3);
  assert.equal(rec.cutoffTie, false);
});

test("B9 cutoffTie quando o último que entrou empata com o primeiro de fora", () => {
  const ranking = rankNumbers([
    vote(1, 0), vote(1, 1),
    vote(2, 2), vote(3, 3), vote(4, 4), vote(5, 5), vote(6, 6), vote(7, 7),
  ]);
  const rec = recommendNumbers(ranking, 6);
  // 1 tem 2 votos; 2..7 têm 1 voto cada: entram 2..6 (votaram antes) e o 7 fica de fora empatado.
  assert.deepEqual(rec.recommended, [1, 2, 3, 4, 5, 6]);
  assert.equal(rec.cutoffTie, true);
  assert.equal(rec.missing, 0);
});

test("B10 sem empate no corte", () => {
  const ranking = rankNumbers([
    vote(1, 0), vote(1, 1), vote(2, 2), vote(2, 3), vote(3, 4), vote(3, 5),
    vote(4, 6), vote(4, 7), vote(5, 8), vote(5, 9), vote(6, 10), vote(6, 11), vote(7, 12),
  ]);
  const rec = recommendNumbers(ranking, 6);
  assert.deepEqual(rec.recommended, [1, 2, 3, 4, 5, 6]);
  assert.equal(rec.cutoffTie, false);
});

test("B11 voto válido sai ordenado", () => {
  assert.deepEqual(validatePicks([42, 7, 23], 3), { ok: true, numbers: [7, 23, 42] });
  assert.deepEqual(validatePicks([60, 1], 2), { ok: true, numbers: [1, 60] });
});

test("B12 voto com quantidade diferente da combinada", () => {
  assert.deepEqual(validatePicks([7, 23], 3), { ok: false, message: "Escolha exatamente 3 números." });
  assert.deepEqual(validatePicks([], 3), { ok: false, message: "Escolha exatamente 3 números." });
  assert.deepEqual(validatePicks([1, 2, 3, 4], 3), { ok: false, message: "Escolha exatamente 3 números." });
});

test("B13 voto de 1 número usa o singular", () => {
  assert.deepEqual(validatePicks([], 1), { ok: false, message: "Escolha exatamente 1 número." });
  assert.deepEqual(validatePicks([13], 1), { ok: true, numbers: [13] });
});

test("B14 voto fora do volante", () => {
  const foraDaFaixa = { ok: false, message: "Os números vão de 1 a 60." };
  assert.deepEqual(validatePicks([0, 5, 9], 3), foraDaFaixa);
  assert.deepEqual(validatePicks([5, 9, 61], 3), foraDaFaixa);
  assert.deepEqual(validatePicks([5, 9, 7.5], 3), foraDaFaixa);
  assert.deepEqual(validatePicks([5, 9, Number.NaN], 3), foraDaFaixa);
});

test("B15 voto com número repetido", () => {
  assert.deepEqual(validatePicks([5, 5, 9], 3), { ok: false, message: "Não repita números." });
});

test("B16 aposta final de 6 a 20 números", () => {
  const seis = [42, 4, 8, 15, 16, 23];
  assert.deepEqual(validateBetNumbers(seis), { ok: true, numbers: [4, 8, 15, 16, 23, 42] });
  const vinte = Array.from({ length: 20 }, (_, i) => 60 - i);
  const ok = validateBetNumbers(vinte);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ok ? ok.numbers : [], sortNumbers(vinte));
  const tamanho = { ok: false, message: "A aposta precisa ter de 6 a 20 números." };
  assert.deepEqual(validateBetNumbers([1, 2, 3, 4, 5]), tamanho);
  assert.deepEqual(validateBetNumbers(Array.from({ length: 21 }, (_, i) => i + 1)), tamanho);
  assert.deepEqual(validateBetNumbers([1, 2, 3, 4, 5, 5]), { ok: false, message: "Não repita números." });
  assert.deepEqual(validateBetNumbers([1, 2, 3, 4, 5, 70]), { ok: false, message: "Os números vão de 1 a 60." });
  // O schema transforma item que nem número é em NaN e deixa a regra para cá (422).
  assert.deepEqual(validateBetNumbers([1, 2, 3, 4, 5, Number.NaN]), { ok: false, message: "Os números vão de 1 a 60." });
});

test("B17 pureza: a entrada não é mutada", () => {
  const votos = [vote(3, 2), vote(1, 1), vote(3, 0)];
  const copiaVotos = votos.map((v) => ({ number: v.number, at: v.votedAt.getTime() }));
  rankNumbers(votos);
  assert.deepEqual(
    votos.map((v) => ({ number: v.number, at: v.votedAt.getTime() })),
    copiaVotos,
  );
  const numeros = [42, 7, 23];
  validatePicks(numeros, 3);
  validateBetNumbers(numeros);
  sortNumbers(numeros);
  assert.deepEqual(numeros, [42, 7, 23]);
});

test("B18 determinismo do ranking com entrada embaralhada", () => {
  const a = [vote(10, 3), vote(20, 1), vote(10, 2), vote(30, 1), vote(20, 5)];
  const b = [...a].reverse();
  assert.deepEqual(rankNumbers(a), rankNumbers(b));
});

test("B19 valores com no máximo 2 casas (cota e prêmios)", () => {
  assert.equal(hasAtMostTwoDecimals(10), true);
  assert.equal(hasAtMostTwoDecimals(0.01), true);
  assert.equal(hasAtMostTwoDecimals(0.07), true);
  assert.equal(hasAtMostTwoDecimals(12.5), true);
  assert.equal(hasAtMostTwoDecimals(600_000_000), true);
  // Perto do teto: `valor * 100` em float erraria aqui.
  assert.equal(hasAtMostTwoDecimals(9_999_999_999.99), true);
  assert.equal(hasAtMostTwoDecimals(10.005), false);
  assert.equal(hasAtMostTwoDecimals(1.234), false);
  assert.equal(hasAtMostTwoDecimals(Number.NaN), false);
  assert.equal(hasAtMostTwoDecimals(Number.POSITIVE_INFINITY), false);
});

console.log(`\n${passed} cenários do motor do bolão passaram. ✅`);
