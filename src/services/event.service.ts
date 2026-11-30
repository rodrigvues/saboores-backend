import { toEventDetailsDto } from "../dtos/event.dto.js";
import { eventRepository, type EventUpdateData } from "../repositories/event.repository.js";
import { typeRepository } from "../repositories/type.repository.js";
import { orderRepository } from "../repositories/order.repository.js";
import { flavorRepository } from "../repositories/flavor.repository.js";
import { flavorService } from "./flavor.service.js";
import { prisma } from "../lib/prisma.js";
import { env } from "../config/env.js";
import { eventOrganizerService } from "./eventOrganizer.service.js";
import { auditService, AuditAction } from "./audit.service.js";
import { pizzaSplitService } from "./pizzaSplit.service.js";
import { itemHistoryService } from "./itemHistory.service.js";
import { sortItemsByUserHistory } from "./itemOrdering.engine.js";
import { eventGoalService } from "./eventGoal.service.js";
import { generalSplitService } from "./generalSplit.service.js";
import { bolaoService } from "./bolao.service.js";
import { HttpError } from "../utils/http-error.js";
import type { CreateEventInput, UpdateEventInput } from "../schemas/event.schema.js";

class EventService {
  async getEvents(viewerId: string) {
    const events = await eventRepository.findMany();
    const summaries = await pizzaSplitService.attachEstimates(events);
    const withGoals = await eventGoalService.attachGoals(events, summaries);
    const withSplits = await generalSplitService.attachToSummaries(withGoals, viewerId);
    return bolaoService.attachToSummaries(withSplits, viewerId);
  }

  /** Rodadas que o usuário gerencia (ADMIN: todas; ORGANIZER: vinculadas). */
  async getManaged(params: { userId: string; isAdmin: boolean }) {
    const events = await eventRepository.findManagedBy(params);
    const summaries = await pizzaSplitService.attachEstimates(events);
    const withGoals = await eventGoalService.attachGoals(events, summaries);
    const withSplits = await generalSplitService.attachToSummaries(withGoals, params.userId);
    return bolaoService.attachToSummaries(withSplits, params.userId);
  }

  async getEventById(params: { id: string; userId: string }) {
    const event = await eventRepository.findById(params.id);
    if (!event) {
      return null;
    }

    const type = event.type;
    // Só a encomenda tem catálogo de Item; racha não paga por essa consulta.
    let dto;
    if (event.kind !== "STANDARD" || !type || type.items.length === 0) {
      dto = toEventDetailsDto(event);
    } else {
      let quantities = new Map<string, number>();
      try {
        quantities = await itemHistoryService.getUserQuantities({
          userId: params.userId,
          typeId: type.id,
          itemIds: type.items.map((item) => item.id),
        });
      } catch {
        // Ordem de vitrine não derruba a tela: cai para a ordem global (RN-9).
      }

      const ordered = sortItemsByUserHistory(type.items, quantities).map(
        ({ item, orderedByMe, isMostOrdered }) => ({ ...item, orderedByMe, isMostOrdered }),
      );
      dto = toEventDetailsDto(event, ordered);
    }

    dto.goal = await eventGoalService.buildForEvent(event.goal, event.id);
    if (event.kind === "GENERAL_SPLIT") {
      dto.generalSplit = await generalSplitService.getBlockForEvent(event.id);
      dto.myParticipation = await generalSplitService.getMyParticipation(event.id, params.userId);
    }
    if (event.kind === "BOLAO") {
      // Visto por quem pede: votos, aposta e foto só para participante confirmado (RB-7).
      const view = await bolaoService.getViewForEvent(event, params.userId);
      dto.bolao = view.block;
      dto.myBolaoEntry = view.myEntry;
    }
    return dto;
  }

  /**
   * Cria a rodada. Ramifica por `kind`:
   * - STANDARD: `typeId` existente ou `newType` inline (pastel).
   * - PIZZA_SPLIT: sem Type; config do motor + PIX + sabores extras.
   * - GENERAL_SPLIT: sem Type; o racha e a participação do criador.
   * - BOLAO: sem Type; o bolão e a participação confirmada do criador.
   * Em todos, o criador vira ORGANIZER (promovido se for USER).
   */
  async create(params: { actorId: string; input: CreateEventInput }) {
    switch (params.input.kind) {
      case "PIZZA_SPLIT":
        return this.createPizza(params.actorId, params.input);
      case "GENERAL_SPLIT":
        return this.createGeneralSplit(params.actorId, params.input);
      case "BOLAO":
        return this.createBolao(params.actorId, params.input);
      case "STANDARD":
        return this.createStandard(params.actorId, params.input);
      default:
        throw new HttpError(400, "Tipo de rodada inválido.");
    }
  }

  private async createBolao(actorId: string, input: CreateEventInput) {
    const config = input.bolao!; // o zod já garantiu (schema)

    const result = await prisma.$transaction(async (tx) => {
      const event = await eventRepository.create({
        name: input.name,
        typeId: null,
        kind: "BOLAO",
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        status: input.status,
        createdByUserId: actorId,
        pixKey: input.pixKey ?? null,
        pixQrUrl: input.pixQrUrl ?? null,
        tx,
      });

      // O bolão e a participação confirmada de quem cria são do service do bolão (RB-4).
      await bolaoService.createForEvent({
        tx,
        eventId: event.id,
        creatorUserId: actorId,
        input: config,
      });

      await eventOrganizerService.linkOrganizer({
        eventId: event.id,
        userId: actorId,
        grantedBy: actorId,
        tx,
      });

      return { event };
    });

    await auditService.log({
      actorId,
      action: AuditAction.EVENT_CREATE,
      targetId: result.event.id,
    });

    // O bloco do bolão e a participação de quem cria não estão na projeção do create.
    return (await this.getEventById({ id: result.event.id, userId: actorId }))!;
  }

  private async createGeneralSplit(actorId: string, input: CreateEventInput) {
    const config = input.generalSplit!; // o zod já garantiu (schema)

    const result = await prisma.$transaction(async (tx) => {
      const event = await eventRepository.create({
        name: input.name,
        typeId: null,
        kind: "GENERAL_SPLIT",
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        status: input.status,
        createdByUserId: actorId,
        pixKey: input.pixKey ?? null,
        pixQrUrl: input.pixQrUrl ?? null,
        tx,
      });

      // O racha e a participação do criador são do service do racha (decisão travada 15).
      await generalSplitService.createForEvent({
        tx,
        eventId: event.id,
        creatorUserId: actorId,
        input: config,
      });

      await eventOrganizerService.linkOrganizer({
        eventId: event.id,
        userId: actorId,
        grantedBy: actorId,
        tx,
      });

      return { event };
    });

    await auditService.log({
      actorId,
      action: AuditAction.EVENT_CREATE,
      targetId: result.event.id,
    });
    return toEventDetailsDto(result.event);
  }

  private async createStandard(actorId: string, input: CreateEventInput) {
    const result = await prisma.$transaction(async (tx) => {
      let typeId: string;
      let createdTypeId: string | null = null;

      if (input.newType) {
        const type = await typeRepository.create({
          name: input.newType.name,
          description: input.newType.description ?? null,
          createdByUserId: actorId,
          items: input.newType.items,
          tx,
        });
        typeId = type.id;
        createdTypeId = type.id;
      } else {
        const type = await typeRepository.findOwnership(input.typeId as string, tx);
        if (!type || !type.active) {
          throw new HttpError(400, "Tipo inválido ou inativo.");
        }
        typeId = type.id;
      }

      // Agregado derivado: recalcula aqui para a leitura do catálogo sair barata.
      // Com `newType` é no-op (itens nascem em 0), e o custo é desprezível.
      await typeRepository.recomputeItemOrderCounts(typeId, tx);

      const event = await eventRepository.create({
        name: input.name,
        typeId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        status: input.status,
        createdByUserId: actorId,
        pixKey: input.pixKey ?? null,
        pixQrUrl: input.pixQrUrl ?? null,
        hasServiceFee: input.hasServiceFee ?? false,
        serviceFeePercent: input.hasServiceFee ? input.serviceFeePercent ?? null : null,
        tx,
      });

      await eventOrganizerService.linkOrganizer({
        eventId: event.id,
        userId: actorId,
        grantedBy: actorId,
        tx,
      });

      // Meta opcional criada na mesma transação; a auditoria sai depois do commit.
      if (input.goal) {
        await eventGoalService.applyOnCreate({
          eventId: event.id,
          actorId,
          input: input.goal,
          tx,
        });
      }

      return { event, createdTypeId };
    });

    if (result.createdTypeId) {
      await auditService.log({
        actorId,
        action: AuditAction.TYPE_CREATE,
        targetId: result.createdTypeId,
      });
    }
    await auditService.log({
      actorId,
      action: AuditAction.EVENT_CREATE,
      targetId: result.event.id,
    });
    if (input.goal) {
      void auditService.log({
        actorId,
        action: AuditAction.EVENT_GOAL_SET,
        targetId: result.event.id,
        metadata: { eventId: result.event.id, goalName: input.goal.name },
      });
    }

    // A meta recém-criada não está na projeção do create: releia pelo getEventById.
    return (await this.getEventById({ id: result.event.id, userId: actorId }))!;
  }

  private async createPizza(actorId: string, input: CreateEventInput) {
    const result = await prisma.$transaction(async (tx) => {
      const event = await eventRepository.create({
        name: input.name,
        typeId: null,
        kind: "PIZZA_SPLIT",
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        status: input.status,
        createdByUserId: actorId,
        maxFlavorsPerOrder: input.maxFlavorsPerOrder ?? 3,
        slicesPerPizza: input.slicesPerPizza ?? env.defaultSlicesPerPizza,
        avgLargePizzaPrice: input.avgLargePizzaPrice ?? env.defaultLargePizzaPrice,
        pixKey: input.pixKey ?? null,
        pixQrUrl: input.pixQrUrl ?? null,
        tx,
      });

      // Sabores extras informados na criação (RP3). Barra nomes que já existem
      // como sabor padrão (ou repetidos no próprio lote) → 400.
      const extras = input.extraFlavors ?? [];
      await flavorService.assertNamesAvailable({
        names: extras.map((flavor) => flavor.name),
        eventId: event.id,
        tx,
      });
      for (const flavor of extras) {
        await flavorRepository.create({
          name: flavor.name,
          isSweet: flavor.isSweet ?? false,
          eventId: event.id,
          createdByUserId: actorId,
          tx,
        });
      }

      await eventOrganizerService.linkOrganizer({
        eventId: event.id,
        userId: actorId,
        grantedBy: actorId,
        tx,
      });

      return { event };
    });

    await auditService.log({
      actorId,
      action: AuditAction.EVENT_CREATE,
      targetId: result.event.id,
    });

    return toEventDetailsDto(result.event);
  }

  /** Edita a rodada (nome/datas/status e, no racha, a config). Posse via `requireEventAccess`. */
  async update(params: {
    actorId: string;
    eventId: string;
    input: UpdateEventInput;
  }) {
    const current = await eventRepository.findForUpdate(params.eventId);
    if (!current) {
      throw new HttpError(404, "Evento não encontrado.");
    }

    const startsAt = params.input.startsAt ?? current.startsAt;
    const endsAt = params.input.endsAt ?? current.endsAt;
    if (endsAt <= startsAt) {
      throw new HttpError(400, "O término deve ser após o início.");
    }

    // PIX vale para os dois modos; o motor do racha continua exclusivo dele.
    const pizzaConfigProvided =
      params.input.maxFlavorsPerOrder !== undefined ||
      params.input.slicesPerPizza !== undefined ||
      params.input.avgLargePizzaPrice !== undefined;

    if (pizzaConfigProvided && current.kind !== "PIZZA_SPLIT") {
      throw new HttpError(400, "Configuração de racha não se aplica a esta rodada.");
    }

    const pizzaFrozenTouched =
      pizzaConfigProvided ||
      params.input.pixKey !== undefined ||
      params.input.pixQrUrl !== undefined;
    if (
      current.kind === "PIZZA_SPLIT" &&
      pizzaFrozenTouched &&
      current.costRegisteredAt
    ) {
      throw new HttpError(
        409,
        "O custo já foi registrado; a configuração está congelada.",
      );
    }

    // Taxa de serviço só existe na encomenda (STANDARD).
    const feeProvided =
      params.input.hasServiceFee !== undefined ||
      params.input.serviceFeePercent !== undefined;
    if (feeProvided && current.kind !== "STANDARD") {
      throw new HttpError(400, "Taxa de serviço só se aplica a rodadas de encomenda.");
    }

    // Config do bolão só existe no bolão (RB-14).
    if (params.input.bolao !== undefined && current.kind !== "BOLAO") {
      throw new HttpError(400, "Configuração de bolão não se aplica a esta rodada.");
    }

    // Racha geral fechado: PIX e datas não mudam mais (o dinheiro já foi comunicado). INV-A9
    if (
      current.kind === "GENERAL_SPLIT" &&
      (await generalSplitService.isSettled(params.eventId))
    ) {
      throw new HttpError(409, "Este racha já foi fechado; não dá mais para alterar.", "SPLIT_CLOSED");
    }
    // Encerrar a rodada e fechar o racha são o mesmo ato: não há dois caminhos (RN-29).
    if (
      current.kind === "GENERAL_SPLIT" &&
      params.input.status !== undefined &&
      params.input.status !== current.status
    ) {
      throw new HttpError(
        422,
        "Neste racha, encerrar a rodada e fechar o racha são a mesma coisa. Use o fechamento do racha.",
        "SPLIT_USE_CLOSE_ENDPOINT",
      );
    }

    // Meta de valor (só encomenda): cria/edita/remove antes do update da rodada.
    let goalJustReached = false;
    if (params.input.goal !== undefined) {
      goalJustReached = await eventGoalService.applyOnUpdate({
        eventId: params.eventId,
        actorId: params.actorId,
        input: params.input.goal ?? null,
        eventStatus: current.status,
        eventKind: current.kind,
      });
    }

    const eventData: EventUpdateData = {
      name: params.input.name,
      startsAt: params.input.startsAt,
      endsAt: params.input.endsAt,
      status: params.input.status,
      maxFlavorsPerOrder: params.input.maxFlavorsPerOrder,
      slicesPerPizza: params.input.slicesPerPizza,
      avgLargePizzaPrice: params.input.avgLargePizzaPrice,
      pixKey: params.input.pixKey,
      pixQrUrl: params.input.pixQrUrl,
      hasServiceFee: params.input.hasServiceFee,
      // Desligar a taxa zera o valor guardado (evita "taxa fantasma" ao religar).
      serviceFeePercent:
        params.input.hasServiceFee === false ? null : params.input.serviceFeePercent,
    };

    if (current.kind === "BOLAO") {
      // Fechar/reabrir entradas e o tamanho da aposta seguem a aposta (RB-10/RB-14),
      // gravados sob o lock do bolão junto com a config dele.
      await bolaoService.applyEventUpdate({
        eventId: params.eventId,
        eventData,
        config: params.input.bolao,
      });
    } else {
      await eventRepository.update(params.eventId, eventData);
    }

    await auditService.log({
      actorId: params.actorId,
      action: AuditAction.EVENT_UPDATE,
      targetId: params.eventId,
      metadata: { changed: Object.keys(params.input) },
    });

    if (goalJustReached) {
      void eventGoalService.notifyGoalReached({
        eventId: params.eventId,
        actorId: params.actorId,
        source: "patch",
      });
    }

    // A meta não está na projeção do update: releia pelo getEventById.
    return (await this.getEventById({ id: params.eventId, userId: params.actorId }))!;
  }

  /** F4.2 — lista mínima de participantes de um evento (apelido + avatar). */
  async getParticipants(eventId: string) {
    const event = await eventRepository.findKindById(eventId);
    if (!event) {
      throw new HttpError(404, "Evento não encontrado.");
    }

    // Bolão: quem ainda não foi confirmado não aparece em lista pública (RB-6).
    const rows = await orderRepository.findParticipantsByEventId(eventId, {
      confirmedOnly: event.kind === "BOLAO",
    });
    return rows.map(({ user }) => ({
      id: user.id,
      displayName: user.displayName ?? `${user.name} ${user.surname}`,
      avatarUrl: user.avatarUrl,
    }));
  }
}

export const eventService = new EventService();
