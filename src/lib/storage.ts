import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "../config/env.js";
import { HttpError } from "../utils/http-error.js";

/**
 * Cliente Supabase (service role) para o Storage de avatares. `null` quando as
 * credenciais não estão configuradas — nesse caso o upload retorna erro claro.
 *
 * SETUP: ver docs/CONFIGURACAO-NECESSARIA.md (Supabase Storage).
 */
const client: SupabaseClient | null =
  env.supabaseUrl && env.supabaseServiceRoleKey
    ? createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
        auth: { persistSession: false },
      })
    : null;

export const isStorageConfigured = client !== null;

/**
 * Sobe (ou substitui) o avatar do usuário. Usa uma CHAVE FIXA por usuário
 * (`<userId>`), com `upsert` — assim cada novo upload sobrescreve o anterior e
 * não gera órfãos. A URL ganha `?v=<timestamp>` para furar cache do navegador.
 */
export async function uploadAvatar(params: {
  userId: string;
  buffer: Buffer;
  contentType: string;
}): Promise<string> {
  if (!client) {
    // SETUP: ver docs/CONFIGURACAO-NECESSARIA.md (Supabase Storage).
    throw new HttpError(
      503,
      "Upload de avatar indisponível: o storage ainda não foi configurado.",
    );
  }

  const bucket = env.supabaseAvatarBucket;
  const path = params.userId;

  const { error } = await client.storage.from(bucket).upload(path, params.buffer, {
    contentType: params.contentType,
    upsert: true,
  });
  if (error) {
    console.error("[storage] falha no upload do avatar:", error);
    throw new HttpError(502, "Não foi possível enviar a imagem. Tente novamente.");
  }

  const { data } = client.storage.from(bucket).getPublicUrl(path);
  return `${data.publicUrl}?v=${Date.now()}`;
}

/**
 * Racha (RP9) — sobe a evidência de custo (comprovante/nota) de um evento. Chave
 * fixa por evento (`<eventId>`) com `upsert`, igual ao avatar. Bucket próprio.
 *
 * SETUP: ver docs/CONFIGURACAO-NECESSARIA.md (bucket `event-evidence`).
 */
export async function uploadEventEvidence(params: {
  eventId: string;
  buffer: Buffer;
  contentType: string;
}): Promise<string> {
  if (!client) {
    throw new HttpError(
      503,
      "Upload de evidência indisponível: o storage ainda não foi configurado.",
    );
  }

  const bucket = env.supabaseEventEvidenceBucket;
  const path = params.eventId;

  const { error } = await client.storage.from(bucket).upload(path, params.buffer, {
    contentType: params.contentType,
    upsert: true,
  });
  if (error) {
    console.error("[storage] falha no upload da evidência:", error);
    throw new HttpError(502, "Não foi possível enviar a imagem. Tente novamente.");
  }

  const { data } = client.storage.from(bucket).getPublicUrl(path);
  return `${data.publicUrl}?v=${Date.now()}`;
}

/** Pasta das fotos de nota de um bolão dentro do bucket de evidências. */
const bolaoReceiptFolder = (eventId: string) => `bolao/${eventId}/`;

/**
 * Bolão — sobe a foto da nota da aposta no bucket de evidências. Ao contrário da
 * evidência do racha, a chave NÃO é previsível (`bolao/<eventId>/<uuid>`): o bucket é
 * público, e a foto só pode chegar a quem a API entrega a URL (participante confirmado e
 * organizador, RB-7). Cada envio cria um objeto novo; a foto substituída, ou a que subiu
 * e não chegou a ser gravada, sai com `removeBolaoReceipt`.
 */
export async function uploadBolaoReceipt(params: {
  eventId: string;
  buffer: Buffer;
  contentType: string;
}): Promise<string> {
  if (!client) {
    throw new HttpError(
      503,
      "Upload da foto da nota indisponível: o storage ainda não foi configurado.",
    );
  }

  const bucket = env.supabaseEventEvidenceBucket;
  const path = `${bolaoReceiptFolder(params.eventId)}${randomUUID()}`;

  const { error } = await client.storage.from(bucket).upload(path, params.buffer, {
    contentType: params.contentType,
  });
  if (error) {
    console.error("[storage] falha no upload da foto da nota do bolão:", error);
    throw new HttpError(502, "Não foi possível enviar a imagem. Tente novamente.");
  }

  // Chave nova a cada envio: a URL já muda sozinha, sem o `?v=` contra cache.
  const { data } = client.storage.from(bucket).getPublicUrl(path);
  return data.publicUrl;
}

/**
 * Apaga uma foto de nota do bolão a partir da URL gravada. Best-effort: falha vira log,
 * nunca erro para quem chamou. Só mexe na pasta do próprio bolão (`bolao/<eventId>/`).
 */
export async function removeBolaoReceipt(params: { eventId: string; url: string }): Promise<void> {
  if (!client) return;
  const storage = client.storage.from(env.supabaseEventEvidenceBucket);
  try {
    const folder = bolaoReceiptFolder(params.eventId);
    // A URL pública da pasta sai da mesma função que gerou a da foto: o prefixo bate.
    const folderUrl = storage.getPublicUrl(folder).data.publicUrl;
    if (!params.url.startsWith(folderUrl)) return;
    const name = decodeURI(params.url.slice(folderUrl.length).split("?")[0]);
    if (!name) return;

    const { error } = await storage.remove([`${folder}${name}`]);
    if (error) console.error("[storage] falha ao apagar a foto da nota do bolão:", error);
  } catch (error) {
    console.error("[storage] falha ao apagar a foto da nota do bolão:", error);
  }
}
