import type {
  GiveawayAudience,
  GiveawaySource,
  GiveawayStatus,
  PurchaseMetric,
  PurchasePeriod,
  StepValidationMethod,
} from "./types";

/** Spanish copy for every giveaway enum. One place, shared by admin and storefront. */

export const STATUS_LABEL: Record<GiveawayStatus, string> = {
  draft: "Borrador",
  scheduled: "Próximamente",
  active: "Activo",
  ended: "Finalizado",
  drawn: "Sorteado",
  cancelled: "Cancelado",
};

export const SOURCE_LABEL: Record<GiveawaySource, string> = {
  krov: "KROV",
  instagram: "Instagram",
  tiktok: "TikTok",
};

/** How a source qualifies someone, in plain language for the public page. */
export const SOURCE_PUBLIC_DESCRIPTION: Record<GiveawaySource, string> = {
  krov: "Clientes con cuenta registrada en KROV.",
  instagram: "Seguidores de KROV en Instagram, según la lista que KROV importa de su cuenta.",
  tiktok: "Seguidores de KROV en TikTok, según la lista que KROV importa de su cuenta.",
};

export const AUDIENCE_LABEL: Record<GiveawayAudience, string> = {
  public: "Abierto a todos",
  registered: "Clientes registrados KROV",
  ranks: "Exclusivo por rango",
};

export const METRIC_LABEL: Record<PurchaseMetric, string> = {
  order_count: "Cantidad de compras",
  order_amount: "Monto acumulado (₡)",
  order_xp: "XP ganada en compras",
};

export const PERIOD_LABEL: Record<PurchasePeriod, string> = {
  all_time: "Todo el historial (hasta el cierre)",
  campaign: "Durante el sorteo",
  custom: "Rango de fechas personalizado",
};

export const VALIDATION_LABEL: Record<StepValidationMethod, string> = {
  none: "Informativo (no se verifica)",
  krov_account: "Cuenta KROV",
  instagram_follower: "Seguidor importado de Instagram",
  tiktok_follower: "Seguidor importado de TikTok",
  purchase_history: "Historial de compras KROV",
};

/** What the public page says about how a step is checked. Never claims an unverified check. */
export const VALIDATION_PUBLIC: Record<StepValidationMethod, string> = {
  none: "Paso informativo: no se verifica automáticamente ni suma participaciones.",
  krov_account: "Se verifica con tu cuenta KROV registrada.",
  instagram_follower: "Se verifica con la lista de seguidores de Instagram que KROV importa.",
  tiktok_follower: "Se verifica con la lista de seguidores de TikTok que KROV importa.",
  purchase_history: "Se calcula con tu historial de compras en KROV.",
};

export const INELIGIBLE_REASON_LABEL: Record<string, string> = {
  account_deleted: "Cuenta eliminada",
  account_suspended: "Cuenta suspendida",
  anonymous_account: "Cuenta anónima",
  staff_account: "Cuenta de administrador",
  email_unverified: "Correo sin confirmar",
  registered_after_end: "Se registró después del cierre",
  rank_not_eligible: "Rango no elegible",
  audience_requires_krov_account: "La audiencia requiere cuenta KROV",
  source_disabled: "Fuente desactivada",
  not_in_current_sources: "Ya no aparece en la fuente",
};

export function ineligibleReasonLabel(reason: string | null): string {
  if (!reason) return "";
  return INELIGIBLE_REASON_LABEL[reason] ?? reason;
}

export const IMPORT_STATUS_LABEL: Record<string, string> = {
  staging: "Cargando",
  previewed: "Pendiente de confirmar",
  active: "Activa",
  superseded: "Reemplazada",
  cancelled: "Cancelada",
  failed: "Fallida",
};
