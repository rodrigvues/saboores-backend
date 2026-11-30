import { z } from "zod";
import {
  BOLAO_BET_DEFAULT,
  BOLAO_BET_MAX,
  BOLAO_BET_MIN,
  BOLAO_PICKS_DEFAULT,
  BOLAO_PICKS_MAX,
  BOLAO_PICKS_MIN,
  hasAtMostTwoDecimals,
  validatePicks,
} from "../services/bolao.engine.js";

/** Teto da cota: rodada interna não passa disso (e cabe folgado no INTEGER em centavos). */
const ENTRY_PRICE_MAX = 10_000;
/** Teto do prêmio estimado: Decimal(14,2) aguenta; acima disso é erro de digitação. */
const PRIZE_MAX = 10_000_000_000;

const gameNameSchema = z
  .string({ error: "Informe o jogo ou concurso." })
  .trim()
  .min(2, "Informe o jogo ou concurso (ao menos 2 caracteres).")
  .max(60, "O nome do jogo deve ter no máximo 60 caracteres.");

/** Data do sorteio: opcional; `null` (ou texto vazio) = sem data. */
const drawDateSchema = z
  .preprocess(
    (value) => (value === "" ? null : value),
    z.coerce.date({ error: "Data do sorteio inválida." }).nullable(),
  )
  .optional();

const numbersToBetSchema = z.coerce
  .number({ error: "Informe quantos números vão ser apostados." })
  .int("A quantidade de números da aposta deve ser um número inteiro.")
  .min(BOLAO_BET_MIN, "A aposta tem de 6 a 20 números.")
  .max(BOLAO_BET_MAX, "A aposta tem de 6 a 20 números.");

/** Prêmio estimado em REAIS (vira Decimal no service). Só alimenta o simulador. */
const prizeSchema = z.coerce
  .number({ error: "Informe o prêmio estimado em reais." })
  .positive("O prêmio estimado deve ser maior que zero.")
  .max(PRIZE_MAX, "O prêmio estimado passa do limite (R$ 10.000.000.000,00).")
  .refine(hasAtMostTwoDecimals, { message: "Use no máximo 2 casas decimais no prêmio." });

/**
 * Lista crua de números. Aqui só a forma (precisa ser uma lista); a regra — quantidade,
 * faixa 1..60, inteiro e repetição — é do motor, que responde 422 BOLAO_INVALID_NUMBERS
 * com a mensagem certa. Item que nem número é ("x", objeto) vira NaN e cai na regra da
 * faixa; lista com mais de 60 cai na de faixa ou na de repetição.
 */
function numbersListSchema(missingMessage: string) {
  return z.array(z.coerce.number().catch(Number.NaN), { error: missingMessage });
}

/**
 * Bloco do bolão no POST /events (kind = BOLAO). Valores em REAIS. `myNumbers` são
 * os números de quem cria: exatamente `picksPerPerson` (RB-4), checados pelo motor.
 */
export const bolaoConfigSchema = z
  .object({
    gameName: gameNameSchema,
    drawDate: drawDateSchema,
    entryPrice: z.coerce
      .number({ error: "Informe o valor da cota." })
      .min(0.01, "A cota deve ser de pelo menos R$ 0,01.")
      .max(ENTRY_PRICE_MAX, "A cota passa do limite de R$ 10.000,00.")
      .refine(hasAtMostTwoDecimals, { message: "Use no máximo 2 casas decimais na cota." }),
    picksPerPerson: z.coerce
      .number({ error: "Informe quantos números cada pessoa escolhe." })
      .int("A quantidade de números por pessoa deve ser um número inteiro.")
      .min(BOLAO_PICKS_MIN, "Cada pessoa escolhe de 1 a 6 números.")
      .max(BOLAO_PICKS_MAX, "Cada pessoa escolhe de 1 a 6 números.")
      .default(BOLAO_PICKS_DEFAULT),
    numbersToBet: numbersToBetSchema.default(BOLAO_BET_DEFAULT),
    // Sem estimativa: campo ausente ou `null`, o mesmo formato que o PATCH aceita.
    prizeSena: prizeSchema.nullish(),
    prizeQuina: prizeSchema.nullish(),
    prizeQuadra: prizeSchema.nullish(),
    myNumbers: numbersListSchema("Escolha os seus números do bolão."),
  })
  .superRefine((d, ctx) => {
    const picks = validatePicks(d.myNumbers, d.picksPerPerson);
    if (!picks.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["myNumbers"],
        message: picks.message,
      });
    }
  });

/**
 * Bloco `bolao` do PATCH /events/:id. `null` limpa a data do sorteio e os prêmios.
 * Cota e números por pessoa não mudam depois de criar (RB-14): os campos são aceitos
 * só para recusar com uma mensagem clara, em vez de sumirem calados no parse.
 */
export const bolaoUpdateSchema = z
  .object({
    gameName: gameNameSchema.optional(),
    drawDate: drawDateSchema,
    numbersToBet: numbersToBetSchema.optional(),
    prizeSena: prizeSchema.nullable().optional(),
    prizeQuina: prizeSchema.nullable().optional(),
    prizeQuadra: prizeSchema.nullable().optional(),
    entryPrice: z.unknown().optional(),
    picksPerPerson: z.unknown().optional(),
  })
  .superRefine((d, ctx) => {
    if (d.entryPrice !== undefined || d.picksPerPerson !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [d.entryPrice !== undefined ? "entryPrice" : "picksPerPerson"],
        message:
          "O valor da cota e a quantidade de números por pessoa não mudam depois de criar o bolão.",
      });
    }
  });

/** POST /events/:id/bolao/join — números do voto + chave de idempotência (uuid). */
export const joinBolaoSchema = z.object({
  numbers: numbersListSchema("Escolha os seus números do bolão."),
  idempotencyKey: z
    .string({ error: "Chave de idempotência inválida." })
    .trim()
    .uuid("Chave de idempotência inválida."),
});

/** PATCH /events/:id/bolao/my-numbers — troca os próprios números. */
export const updateMyNumbersSchema = z.object({
  numbers: numbersListSchema("Escolha os seus números do bolão."),
});

/** No multipart o campo `numbers` chega como texto: JSON de array ("[4,8,15,16,23,42]"). */
function parseNumbersField(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * POST /events/:id/bolao/bet — multipart (a foto da nota é o arquivo `evidence`).
 * Também aceita `numbers` como array de verdade (corpo JSON ou campo repetido).
 */
export const registerBetSchema = z.object({
  numbers: z.preprocess(parseNumbersField, numbersListSchema("Informe os números da aposta.")),
});

export type BolaoConfigInput = z.infer<typeof bolaoConfigSchema>;
export type UpdateBolaoConfigInput = z.infer<typeof bolaoUpdateSchema>;
export type JoinBolaoInput = z.infer<typeof joinBolaoSchema>;
export type UpdateMyNumbersInput = z.infer<typeof updateMyNumbersSchema>;
export type RegisterBetInput = z.infer<typeof registerBetSchema>;
