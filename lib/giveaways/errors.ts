/**
 * The giveaways error contract between Postgres and the app.
 *
 * The RPCs of migrations 20261118000100/0200/0300 fail with
 * `RAISE EXCEPTION '<code>[:detail]'`. This module is the ONLY place those
 * strings are interpreted; an unknown message degrades to a generic one instead
 * of leaking SQL text to the admin panel.
 */
export { isMissingMigrationError } from "@/lib/loyalty/errors";

const MESSAGES = {
  giveaway_forbidden: "No tienes permiso para realizar esta acción.",
  giveaway_not_found: "El sorteo no existe.",
  giveaway_invalid_payload: "Los datos enviados no son válidos. Revisa el formulario.",
  giveaway_invalid_dates: "La fecha de cierre debe ser posterior a la de inicio.",
  giveaway_invalid_audience: "Elige una audiencia válida.",
  giveaway_invalid_sources: "La configuración de fuentes no es válida.",
  giveaway_invalid_entries: "Las participaciones por fuente deben ser un número entero entre 1 y 1000.",
  giveaway_no_sources: "Activa al menos una fuente de participantes.",
  giveaway_audience_source_conflict:
    "Las audiencias «Clientes registrados» y «Rangos» solo admiten la fuente KROV: Instagram y TikTok no se vinculan a cuentas KROV.",
  giveaway_ranks_required: "Elige al menos un rango para un sorteo exclusivo por rango.",
  giveaway_ranks_not_applicable: "Los rangos solo aplican a la audiencia «Rangos».",
  giveaway_invalid_rank: "Uno de los rangos elegidos no existe.",
  giveaway_invalid_purchase_rule: "La regla de compras no es válida.",
  giveaway_invalid_order_statuses: "Solo pueden contar pedidos recibidos o enviados.",
  giveaway_invalid_purchase_period: "El período personalizado necesita fecha de inicio y de fin, en ese orden.",
  giveaway_invalid_tiers: "Los niveles de compras deben tener mínimos crecientes y sin repetir (1 a 20 niveles).",
  giveaway_purchase_requires_krov: "Las participaciones por compras requieren la fuente KROV: solo las cuentas KROV tienen historial de compras.",
  giveaway_invalid_steps: "Revisa los pasos: cada uno necesita un título (máximo 20 pasos).",
  giveaway_step_source_disabled: "Un paso usa una validación cuya fuente está desactivada.",
  giveaway_invalid_title: "El título debe tener entre 3 y 120 caracteres.",
  giveaway_invalid_slug: "La URL solo admite minúsculas, números y guiones (3 a 80 caracteres).",
  giveaway_slug_taken: "Ya existe un sorteo con esa URL.",
  giveaway_invalid_prize: "El premio debe tener un título.",
  giveaway_invalid_image: "Las imágenes deben subirse desde este panel.",
  giveaway_stale: "Otra persona modificó este sorteo. Recarga la página y vuelve a intentarlo.",
  giveaway_locked: "Este sorteo ya no admite ese cambio (está cancelado o ya se sorteó).",
  giveaway_invalid_transition: "Ese cambio de estado no es posible ahora.",
  giveaway_already_published: "El sorteo ya está publicado.",
  giveaway_publish_after_end: "La publicación debe ocurrir antes de la fecha de cierre.",
  giveaway_reason_required: "Escribe un motivo (entre 5 y 500 caracteres).",
  giveaway_imports_closed: "El sorteo ya cerró: no se aceptan más importaciones.",
  giveaway_source_disabled: "Esa fuente está desactivada para este sorteo.",
  import_invalid_platform: "Plataforma no válida.",
  import_invalid_payload: "La importación enviada no es válida.",
  import_empty: "La importación no contiene seguidores válidos.",
  import_too_large: "La importación supera el máximo de 200 000 seguidores.",
  import_not_found: "La importación no existe.",
  import_not_staging: "La importación ya no está en preparación.",
  import_invalid_records: "Algunos registros no son válidos. Revisa los archivos.",
  import_incomplete: "La carga quedó incompleta. Vuelve a intentarlo.",
  import_not_previewed: "Esa importación ya no se puede confirmar.",
  import_stale: "Otra importación se confirmó mientras revisabas esta. Vuelve a cargar los archivos.",
  import_identical: "Esta importación es idéntica al snapshot activo: no hay nada que aplicar.",
  import_not_cancellable: "Esa importación ya no se puede cancelar.",
  participant_not_found: "El participante no existe.",
  participant_exclusion_unchanged: "El participante ya estaba en ese estado.",
  giveaway_not_drawable: "Solo se pueden sortear sorteos publicados.",
  giveaway_not_ended: "El sorteo todavía no ha cerrado.",
  giveaway_pending_imports: "Hay una importación sin confirmar o cancelar. Resuélvela antes de sortear.",
  giveaway_calculation_changed: "La lista de participantes cambió. Revisa el nuevo resumen antes de sortear.",
  giveaway_calculation_stale: "Los datos cambiaron desde el último cálculo. Recalcula los participantes y revisa el resumen.",
  giveaway_summary_changed: "El resumen cambió (por ejemplo, una exclusión). Revisa los totales y confirma de nuevo.",
  giveaway_no_participants: "No hay participantes elegibles con participaciones.",
  giveaway_already_drawn: "Este sorteo ya tiene ganador.",
  giveaway_not_drawn: "Este sorteo todavía no se ha realizado.",
  giveaway_rng_failure: "No se pudo generar el número aleatorio. Vuelve a intentarlo.",
  giveaway_too_many_entries: "El total de participaciones es demasiado grande.",
  giveaway_draw_immutable: "El resultado de un sorteo no se puede modificar.",
  giveaway_candidate_pending:
    "Hay un candidato pendiente: confírmalo como ganador o descártalo antes de volver a sortear o cancelar.",
  giveaway_candidate_not_pending: "Ese candidato ya fue confirmado o descartado.",
  giveaway_no_candidates_left: "No quedan participantes por sortear: todos los candidatos fueron descartados.",
  giveaway_winner_not_confirmed: "Primero confirma al ganador.",
  giveaway_participants_frozen:
    "La lista de participantes quedó congelada con el primer sorteo: ya no se puede recalcular, excluir ni cambiar fechas, audiencia, fuentes o reglas de compra.",
  giveaway_draw_started: "Ya se sorteó un candidato: el sorteo no puede volver a borrador.",
  giveaway_note_too_long: "La nota admite hasta 500 caracteres.",
} as const;

export type GiveawayErrorCode = keyof typeof MESSAGES;

export interface ParsedGiveawayError {
  code: GiveawayErrorCode;
  detail?: string;
}

/** Parse `code[:detail]` raised by the RPCs; anything else is `null`. */
export function parseGiveawayError(message: string | null | undefined): ParsedGiveawayError | null {
  if (!message) return null;
  const trimmed = message.trim();
  const colon = trimmed.indexOf(":");
  const code = colon === -1 ? trimmed : trimmed.slice(0, colon);
  if (!Object.prototype.hasOwnProperty.call(MESSAGES, code)) return null;
  const detail = colon === -1 ? undefined : trimmed.slice(colon + 1) || undefined;
  return { code: code as GiveawayErrorCode, ...(detail !== undefined && { detail }) };
}

const SOURCE_NAMES: Record<string, string> = { krov: "KROV", instagram: "Instagram", tiktok: "TikTok" };

/** Spanish message for an admin. */
export function giveawayErrorMessage(parsed: ParsedGiveawayError): string {
  if (parsed.code === "giveaway_step_source_disabled" && parsed.detail) {
    return `El paso ${parsed.detail} usa una validación cuya fuente está desactivada.`;
  }
  if (parsed.code === "giveaway_invalid_entries" && parsed.detail && SOURCE_NAMES[parsed.detail]) {
    return `Participaciones de ${SOURCE_NAMES[parsed.detail]}: un número entero entre 1 y 1000.`;
  }
  return MESSAGES[parsed.code];
}

export const GENERIC_GIVEAWAY_ERROR = "No pudimos completar la operación. Inténtalo de nuevo.";
export const GIVEAWAY_MIGRATION_MESSAGE =
  "Falta aplicar las migraciones de sorteos (20261118000100–0300 y 20261119000100) en la base de datos.";

/** Message for any RPC error (known code, missing migration, or generic). */
export function describeGiveawayRpcError(
  error: { code?: string; message?: string } | null | undefined,
  isMissing: (e: { code?: string; message?: string }) => boolean
): string {
  if (!error) return GENERIC_GIVEAWAY_ERROR;
  if (isMissing(error)) return GIVEAWAY_MIGRATION_MESSAGE;
  const parsed = parseGiveawayError(error.message);
  return parsed ? giveawayErrorMessage(parsed) : GENERIC_GIVEAWAY_ERROR;
}
