import type { Request, Response } from "express";
import {
  joinBolaoSchema,
  registerBetSchema,
  updateMyNumbersSchema,
} from "../schemas/bolao.schema.js";
import { bolaoService } from "../services/bolao.service.js";
import { HttpError } from "../utils/http-error.js";

function handleError(error: unknown, res: Response) {
  if (error instanceof HttpError) {
    return res.status(error.statusCode).json({
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details !== undefined ? { current: error.details } : {}),
    });
  }

  throw error;
}

class BolaoController {
  /** POST /events/:id/bolao/join — entra no bolão (201) ou replay idempotente (200). */
  async join(req: Request, res: Response) {
    if (!req.user) {
      return res.status(401).json({ message: "Autenticação necessária." });
    }
    const parsed = joinBolaoSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: parsed.error.issues[0]?.message ?? "Dados inválidos.",
      });
    }
    try {
      const { created, dto } = await bolaoService.join({
        eventId: req.params.id as string,
        userId: req.user.id,
        input: parsed.data,
      });
      return res.status(created ? 201 : 200).json(dto);
    } catch (error) {
      return handleError(error, res);
    }
  }

  /** PATCH /events/:id/bolao/my-numbers — troca os próprios números (rodada aberta). */
  async myNumbers(req: Request, res: Response) {
    if (!req.user) {
      return res.status(401).json({ message: "Autenticação necessária." });
    }
    const parsed = updateMyNumbersSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: parsed.error.issues[0]?.message ?? "Dados inválidos.",
      });
    }
    try {
      const dto = await bolaoService.updateMyNumbers({
        eventId: req.params.id as string,
        userId: req.user.id,
        input: parsed.data,
      });
      return res.json(dto);
    } catch (error) {
      return handleError(error, res);
    }
  }

  /**
   * POST /events/:id/bolao/bet — registra (ou corrige) a aposta final. Multipart:
   * `numbers` (texto com JSON de array) + `evidence` opcional (foto da nota).
   */
  async registerBet(req: Request, res: Response) {
    if (!req.user) {
      return res.status(401).json({ message: "Autenticação necessária." });
    }
    const parsed = registerBetSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        message: parsed.error.issues[0]?.message ?? "Dados inválidos.",
      });
    }
    try {
      const dashboard = await bolaoService.registerBet({
        eventId: req.params.id as string,
        actorId: req.user.id,
        input: parsed.data,
        evidence: req.file ? { buffer: req.file.buffer, contentType: req.file.mimetype } : null,
      });
      return res.json(dashboard);
    } catch (error) {
      return handleError(error, res);
    }
  }
}

export const bolaoController = new BolaoController();
