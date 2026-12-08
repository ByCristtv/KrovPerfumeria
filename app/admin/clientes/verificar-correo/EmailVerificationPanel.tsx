"use client";

import { useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import Swal from "sweetalert2";
import { BadgeCheck, MailWarning, Search } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { ADMIN_ACCENT } from "@/components/admin/ui/styles";
import {
  MAX_EMAIL_LENGTH,
  RESTRICTION_MESSAGES,
  canManuallyConfirm,
  correctionBlockReason,
  getCorrectionState,
  normalizeEmailInput,
  type AuthAccountSnapshot,
} from "@/lib/customers/emailVerification";
import {
  confirmCustomerEmailAction,
  lookupAuthAccountByEmailAction,
  type EmailLookupResult,
} from "./actions";
import { resendVerificationEmailAction } from "./correctionActions";
import CorrectEmailDialog from "./CorrectEmailDialog";

/**
 * Search by email → account card(s) with two distinct operations:
 *   A. "Confirmar correo manualmente" — the address is right, the customer
 *      never opened the link (./actions.ts).
 *   B. "Editar correo" — the address was mistyped at signup; corrected on the
 *      same account, then verified the normal way (./correctionActions.ts),
 *      plus "Reenviar verificación" as the recovery path.
 *
 * Every Supabase call happens in the server actions. This component only
 * renders the minimal snapshot the server returns; it never sees a key or a
 * raw auth user. All requests are single-flight (useTransition + a ref guard
 * against a double click landing before the re-render), and dialogs cannot be
 * dismissed while a request is in the air.
 */
export default function EmailVerificationPanel() {
  const [email, setEmail] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [lookup, setLookup] = useState<EmailLookupResult | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [searching, startSearch] = useTransition();
  const [target, setTarget] = useState<AuthAccountSnapshot | null>(null);
  const [correcting, setCorrecting] = useState<AuthAccountSnapshot | null>(null);

  function onSearch(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (searching) return;
    const parsed = normalizeEmailInput(email);
    if (!parsed.ok) {
      setInputError(parsed.message);
      return;
    }
    setInputError(null);
    setLookupError(null);
    startSearch(async () => {
      const res = await lookupAuthAccountByEmailAction(parsed.email);
      if (res.ok && res.data) {
        setLookup(res.data);
      } else {
        setLookup(null);
        setLookupError(res.message);
      }
    });
  }

  /** Replace one card with the fresh snapshot the server sent back. */
  function applyAccount(updated: AuthAccountSnapshot) {
    setLookup((prev) =>
      prev
        ? { ...prev, accounts: prev.accounts.map((a) => (a.id === updated.id ? updated : a)) }
        : prev
    );
  }

  const inputCls =
    "w-full rounded-none border border-krov-blood/30 bg-krov-void px-3 py-2.5 text-sm text-krov-bone placeholder:text-krov-dust focus:border-krov-blood focus:outline-none focus:ring-2 focus:ring-krov-blood/40";

  return (
    <div className="space-y-6">
      <form
        onSubmit={onSearch}
        noValidate
        aria-label="Buscar cuenta por correo"
        className="rounded-none border border-krov-smoke bg-krov-graphite p-4 sm:p-5"
      >
        <label
          htmlFor="verify-email"
          className="mb-1.5 block text-[11px] uppercase tracking-wider text-krov-ash"
        >
          Correo del cliente
        </label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            id="verify-email"
            name="email"
            type="email"
            inputMode="email"
            autoComplete="off"
            spellCheck={false}
            maxLength={MAX_EMAIL_LENGTH}
            placeholder="cliente@correo.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (inputError) setInputError(null);
            }}
            aria-invalid={inputError ? true : undefined}
            aria-describedby={inputError ? "verify-email-error" : undefined}
            className={inputCls}
          />
          <button
            type="submit"
            disabled={searching}
            aria-busy={searching}
            className="inline-flex shrink-0 items-center justify-center gap-2 rounded-none bg-krov-blood px-5 py-2.5 text-sm font-semibold text-black transition hover:bg-krov-crimson disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Search size={16} aria-hidden />
            {searching ? "Buscando…" : "Buscar"}
          </button>
        </div>
        {inputError && (
          <p id="verify-email-error" role="alert" className="mt-1.5 text-xs text-red-300">
            {inputError}
          </p>
        )}
        <p className="mt-2 text-xs text-krov-ash">
          Coincidencia exacta (sin distinguir mayúsculas). El estado se lee directamente de
          Supabase Auth.
        </p>
      </form>

      <div aria-live="polite">
        {lookupError ? (
          <div
            role="alert"
            className="rounded-none border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200"
          >
            {lookupError}
          </div>
        ) : searching && !lookup ? (
          <p role="status" className="text-sm text-krov-ash">
            Buscando la cuenta en Supabase Auth…
          </p>
        ) : lookup && lookup.accounts.length === 0 ? (
          <div className="rounded-none border border-krov-smoke bg-krov-graphite p-5 text-sm">
            <p className="text-krov-bone">
              No existe ninguna cuenta de Supabase Auth con{" "}
              <span className="font-medium text-krov-rose">{lookup.email}</span>.
            </p>
            <p className="mt-2 text-xs leading-relaxed text-krov-ash">
              El cliente pudo haberse registrado con otro correo o con un error de escritura. Si
              escribió mal su correo, busca la dirección tal como la escribió (por ejemplo con
              «gmail.con») para corregirla con «Editar correo».
            </p>
          </div>
        ) : lookup ? (
          <div className={`space-y-4 ${searching ? "opacity-60" : ""}`}>
            {lookup.accounts.length > 1 && (
              <p className="text-xs text-amber-200">
                Hay {lookup.accounts.length} cuentas con este correo. Revisa cuál es la del
                cliente antes de actuar.
              </p>
            )}
            {lookup.accounts.map((account) => (
              <AccountCard
                key={account.id}
                account={account}
                onConfirm={() => setTarget(account)}
                onCorrect={() => setCorrecting(account)}
                onAccount={applyAccount}
              />
            ))}
          </div>
        ) : null}
      </div>

      {target && (
        <ConfirmEmailDialog
          account={target}
          onClose={() => setTarget(null)}
          onAccount={applyAccount}
        />
      )}

      {correcting && (
        <CorrectEmailDialog
          account={correcting}
          onClose={() => setCorrecting(null)}
          onAccount={applyAccount}
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

export function VerificationBadge({ confirmed }: { confirmed: boolean }) {
  return confirmed ? (
    <span className="inline-flex items-center gap-1.5 border border-emerald-500/50 bg-emerald-500/10 px-2 py-1 text-[10px] uppercase tracking-[0.16em] text-emerald-300">
      <BadgeCheck size={14} aria-hidden />
      Correo confirmado
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-[10px] uppercase tracking-[0.16em] text-amber-200">
      <MailWarning size={14} aria-hidden />
      Sin confirmar
    </span>
  );
}

const PROVIDER_LABELS: Record<string, string> = {
  email: "Correo y contraseña",
  google: "Google",
};

function AccountCard({
  account,
  onConfirm,
  onCorrect,
  onAccount,
}: {
  account: AuthAccountSnapshot;
  onConfirm: () => void;
  onCorrect: () => void;
  onAccount: (account: AuthAccountSnapshot) => void;
}) {
  const confirmable = canManuallyConfirm(account);
  const correctionBlocked = correctionBlockReason(account);
  const correctionState = getCorrectionState(account);
  const [resending, startResend] = useTransition();
  const resendInFlight = useRef(false);

  const resend = async () => {
    if (resendInFlight.current || resending) return;
    const answer = await Swal.fire({
      icon: "question",
      title: "Reenviar verificación",
      text: `Enviaremos de nuevo el enlace de verificación a ${account.email}.`,
      showCancelButton: true,
      confirmButtonText: "Reenviar",
      cancelButtonText: "Cancelar",
      confirmButtonColor: ADMIN_ACCENT,
    });
    if (!answer?.isConfirmed || resendInFlight.current) return;
    resendInFlight.current = true;
    startResend(async () => {
      try {
        const res = await resendVerificationEmailAction(account.id, account.email);
        if (res.data?.account) onAccount(res.data.account);
        void Swal.fire({
          icon: res.ok ? "success" : res.data?.outcome === "already_confirmed" ? "info" : "error",
          title: res.ok ? "Enlace enviado" : "No se envió",
          text: res.message,
          confirmButtonText: "Entendido",
          confirmButtonColor: ADMIN_ACCENT,
        });
      } catch {
        void Swal.fire({
          icon: "error",
          title: "Sin conexión",
          text: "No pudimos contactar al servidor. Intenta de nuevo.",
          confirmButtonColor: ADMIN_ACCENT,
        });
      } finally {
        resendInFlight.current = false;
      }
    });
  };

  return (
    <section
      aria-label={`Cuenta ${account.email}`}
      className={`rounded-none border bg-krov-graphite p-5 ${
        account.emailConfirmed ? "border-emerald-500/30" : "border-amber-500/40"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-base text-krov-bone">{account.email}</p>
          <p className="mt-0.5 truncate text-sm text-krov-ash">
            {account.profile?.fullName?.trim() || "Sin nombre"}
          </p>
        </div>
        <VerificationBadge confirmed={account.emailConfirmed} />
      </div>

      <CorrectionStatus account={account} />

      <dl className="mt-5 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <Detail label="ID de usuario">
          <span className="break-all font-mono text-xs">{account.id}</span>
        </Detail>
        <Detail label="Registro">{formatDateTime(account.createdAt)}</Detail>
        <Detail label="Fecha de confirmación">
          {account.emailConfirmedAt ? formatDateTime(account.emailConfirmedAt) : "Pendiente"}
        </Detail>
        <Detail label="Enlace de confirmación enviado">
          {account.confirmationSentAt ? formatDateTime(account.confirmationSentAt) : "—"}
        </Detail>
        <Detail label="Último inicio de sesión">
          {account.lastSignInAt ? formatDateTime(account.lastSignInAt) : "Nunca"}
        </Detail>
        <Detail label="Método de acceso">
          {account.providers.length
            ? account.providers.map((p) => PROVIDER_LABELS[p] ?? p).join(", ")
            : "—"}
        </Detail>
        <Detail label="Perfil">
          {account.profile ? (
            account.profile.role === "admin" ? "Administrador" : account.profile.role === "wholesale" ? "Mayorista" : "Cliente"
          ) : (
            <span className="text-amber-200">Sin perfil</span>
          )}
        </Detail>
        <Detail label="Pedidos como invitado con este correo">
          {account.unclaimedGuestOrders}
        </Detail>
      </dl>

      {!account.profile && (
        <Notice tone="warn">
          Esta cuenta existe en Supabase Auth pero no tiene perfil en la tienda (public.profiles).
          Confirmar el correo no lo crea; avísale al desarrollador para revisarlo.
        </Notice>
      )}

      {account.restriction && <Notice tone="error">{RESTRICTION_MESSAGES[account.restriction]}</Notice>}

      {/* A. The address is right — confirm it. */}
      <div className="mt-5 border-t border-krov-smoke/70 pt-4">
        <p className="text-[11px] uppercase tracking-wider text-krov-ash">El correo está bien escrito</p>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-krov-ash">
            {account.emailConfirmed
              ? "El correo ya está confirmado. No hace falta ninguna acción."
              : confirmable
                ? "El cliente no ha confirmado su correo y por eso no puede iniciar sesión."
                : "No se puede confirmar manualmente."}
          </p>
          <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
            {confirmable && (
              <button
                type="button"
                onClick={() => void resend()}
                disabled={resending}
                aria-busy={resending}
                className="inline-flex items-center justify-center rounded-none border border-krov-smoke px-4 py-2.5 text-sm text-krov-bone transition hover:border-krov-blood/50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {resending ? "Enviando…" : "Reenviar verificación"}
              </button>
            )}
            <button
              type="button"
              onClick={onConfirm}
              disabled={!confirmable}
              title={account.emailConfirmed ? "El correo ya está confirmado" : undefined}
              className="inline-flex items-center justify-center rounded-none bg-krov-blood px-4 py-2.5 text-sm font-semibold text-black transition hover:bg-krov-crimson disabled:cursor-not-allowed disabled:bg-krov-smoke disabled:text-krov-ash"
            >
              Confirmar correo manualmente
            </button>
          </div>
        </div>
      </div>

      {/* B. The address is wrong — correct it on the same account. */}
      <div className="mt-4 border-t border-krov-smoke/70 pt-4">
        <p className="text-[11px] uppercase tracking-wider text-krov-ash">El correo está mal escrito</p>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-krov-ash">
            {correctionBlocked ??
              "Corrige la dirección en esta misma cuenta (por ejemplo gmail.con → gmail.com). Quedará sin verificar y le enviaremos el enlace al correo nuevo."}
          </p>
          <button
            type="button"
            onClick={onCorrect}
            disabled={correctionBlocked !== null || correctionState === "in_progress"}
            className="inline-flex shrink-0 items-center justify-center rounded-none border border-krov-blood/60 px-4 py-2.5 text-sm font-semibold text-krov-bone transition hover:bg-krov-blood/10 disabled:cursor-not-allowed disabled:border-krov-smoke disabled:text-krov-ash"
          >
            Editar correo
          </button>
        </div>
      </div>
    </section>
  );
}

/** The latest correction, with the verification status read from Supabase Auth. */
function CorrectionStatus({ account }: { account: AuthAccountSnapshot }) {
  const state = getCorrectionState(account);
  const c = account.lastCorrection;
  if (!state || !c) return null;

  if (state === "in_progress") {
    return (
      <Notice tone="warn">
        Hay una corrección de correo en curso ({c.previousEmail} → {c.newEmail}), iniciada el{" "}
        {formatDateTime(c.createdAt)}. Vuelve a buscar la cuenta en unos minutos.
      </Notice>
    );
  }
  if (state === "failed") {
    return (
      <Notice tone="error">
        El último intento de corregir el correo a {c.newEmail} ({formatDateTime(c.createdAt)}) no
        se aplicó. El correo sigue siendo {account.email}.
      </Notice>
    );
  }
  if (state === "verified") {
    return (
      <Notice tone="ok">
        <strong>Corregido y verificado.</strong> Antes era {c.previousEmail}; corregido el{" "}
        {formatDateTime(c.createdAt)} y el cliente ya verificó la dirección nueva.
      </Notice>
    );
  }
  return (
    <Notice tone="warn">
      <strong>Corregido, pendiente de verificación.</strong> Antes era {c.previousEmail}; corregido
      el {formatDateTime(c.createdAt)}.{" "}
      {c.verificationEmail === "sent"
        ? "El enlace de verificación se envió al correo nuevo; el cliente aún no lo abre."
        : c.verificationEmail === "failed"
          ? "El enlace de verificación NO se pudo enviar: usa «Reenviar verificación»."
          : "No quedó registrado si el enlace se envió: usa «Reenviar verificación» si el cliente no lo recibió."}
    </Notice>
  );
}

function ConfirmEmailDialog({
  account,
  onClose,
  onAccount,
}: {
  account: AuthAccountSnapshot;
  onClose: () => void;
  onAccount: (account: AuthAccountSnapshot) => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);

  const close = () => {
    if (!pending && !inFlight.current) onClose();
  };

  const confirm = () => {
    if (!acknowledged || pending || inFlight.current) return;
    inFlight.current = true;
    setError(null);
    startTransition(async () => {
      try {
        const res = await confirmCustomerEmailAction(account.id, account.email);
        if (res.data?.account) onAccount(res.data.account);

        if (res.ok) {
          onClose();
          void Swal.fire({
            icon: "success",
            title: "Correo confirmado",
            text: res.message,
            confirmButtonText: "Listo",
            confirmButtonColor: ADMIN_ACCENT,
          });
          return;
        }
        if (res.data?.outcome === "already_confirmed") {
          onClose();
          void Swal.fire({
            icon: "info",
            title: "Sin cambios",
            text: res.message,
            confirmButtonText: "Entendido",
            confirmButtonColor: ADMIN_ACCENT,
          });
          return;
        }
        setError(res.message);
      } catch {
        setError("No pudimos contactar al servidor. Revisa tu conexión e intenta de nuevo.");
      } finally {
        inFlight.current = false;
      }
    });
  };

  return (
    <Modal
      open
      onClose={close}
      closeOnBackdrop={!pending}
      title="Confirmar correo manualmente"
      subtitle={account.email}
      maxWidthClassName="max-w-lg"
    >
      <div className="space-y-4 text-sm">
        <p className="border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
          Esto <strong>omite la verificación normal por correo</strong>. Normalmente el cliente
          demuestra que el correo es suyo al abrir el enlace; aquí lo das por verificado tú.
          Hazlo solo si confirmaste su identidad por otro medio (por ejemplo, te escribió desde
          el teléfono o la cuenta que ya conoces).
        </p>

        <ul className="space-y-1.5 text-xs leading-relaxed text-krov-ash">
          <li>· El cliente podrá iniciar sesión con la contraseña que ya creó.</li>
          <li>
            ·{" "}
            {account.unclaimedGuestOrders > 0
              ? `${account.unclaimedGuestOrders} pedido(s) hechos como invitado con este correo pasarán a su cuenta (con sus direcciones y teléfono).`
              : "No hay pedidos como invitado con este correo que se vayan a ligar."}
          </li>
          <li>· No cambia su contraseña, su nombre ni ningún otro dato.</li>
          <li>· Queda registrado a tu nombre en la bitácora de auditoría.</li>
        </ul>

        <label className="flex cursor-pointer items-start gap-3 border border-krov-smoke p-3">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => setAcknowledged(e.target.checked)}
            disabled={pending}
            className="mt-0.5 h-4 w-4 shrink-0 accent-krov-blood"
          />
          <span className="text-xs text-krov-bone">
            Verifiqué que esta cuenta pertenece al cliente que pidió ayuda.
          </span>
        </label>

        {error && (
          <p role="alert" className="border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
            {error}
          </p>
        )}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={close}
            disabled={pending}
            className="rounded-none border border-krov-smoke px-4 py-2.5 text-sm text-krov-bone transition hover:border-krov-blood/50 disabled:opacity-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={!acknowledged || pending}
            aria-busy={pending}
            className="rounded-none bg-krov-blood px-4 py-2.5 text-sm font-semibold text-black transition hover:bg-krov-crimson disabled:cursor-not-allowed disabled:opacity-50"
          >
            {pending ? "Confirmando…" : "Confirmar correo"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wider text-krov-ash">{label}</dt>
      <dd className="mt-0.5 text-krov-bone">{children}</dd>
    </div>
  );
}

function Notice({ tone, children }: { tone: "warn" | "error" | "ok"; children: ReactNode }) {
  return (
    <p
      className={`mt-4 border p-3 text-xs leading-relaxed ${
        tone === "warn"
          ? "border-amber-500/40 bg-amber-500/10 text-amber-100"
          : tone === "ok"
            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-100"
            : "border-red-500/40 bg-red-500/10 text-red-200"
      }`}
    >
      {children}
    </p>
  );
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("es-CR", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
