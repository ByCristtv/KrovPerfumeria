"use client";

import { useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import Swal from "sweetalert2";
import { ArrowRight } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { ADMIN_ACCENT } from "@/components/admin/ui/styles";
import {
  MAX_EMAIL_LENGTH,
  normalizeEmailInput,
  type AuthAccountSnapshot,
} from "@/lib/customers/emailVerification";
import {
  correctCustomerEmailAction,
  previewEmailCorrectionAction,
  type CorrectionPreview,
} from "./correctionActions";

/**
 * "Editar correo": two steps in one dialog.
 *   1. edit   — the admin types the corrected address; the server validates it
 *               (format, not taken by another account) without changing anything.
 *   2. review — current vs new side by side, what will and will not change,
 *               an explicit acknowledgment, then "Aplicar corrección".
 * Single-flight like the confirmation dialog; cannot be dismissed mid-request.
 */
export default function CorrectEmailDialog({
  account,
  onClose,
  onAccount,
}: {
  account: AuthAccountSnapshot;
  onClose: () => void;
  onAccount: (account: AuthAccountSnapshot) => void;
}) {
  const [step, setStep] = useState<"edit" | "review">("edit");
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<CorrectionPreview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);

  const busy = pending || inFlight.current;
  const close = () => {
    if (!pending && !inFlight.current) onClose();
  };

  const run = (task: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    startTransition(async () => {
      try {
        await task();
      } catch {
        setError("No pudimos contactar al servidor. Revisa tu conexión e intenta de nuevo.");
      } finally {
        inFlight.current = false;
      }
    });
  };

  const review = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const parsed = normalizeEmailInput(draft);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    if (parsed.email === account.email.toLowerCase()) {
      setError("El correo nuevo es igual al actual.");
      return;
    }
    run(async () => {
      const res = await previewEmailCorrectionAction(account.id, account.email, parsed.email);
      if (res.ok && res.data) {
        setPreview(res.data);
        setAcknowledged(false);
        setStep("review");
      } else {
        setError(res.message);
      }
    });
  };

  const apply = () => {
    if (!preview || !acknowledged || busy) return;
    run(async () => {
      const res = await correctCustomerEmailAction(account.id, preview.currentEmail, preview.newEmail);
      if (!res.ok || !res.data) {
        setError(res.message);
        return;
      }
      if (res.data.account) onAccount(res.data.account);
      onClose();
      const clean = res.data.verificationEmail === "sent" && res.data.auditRecorded;
      void Swal.fire({
        icon: clean ? "success" : "warning",
        title: clean ? "Correo corregido" : "Correo corregido, con pendientes",
        text: res.message,
        confirmButtonText: "Entendido",
        confirmButtonColor: ADMIN_ACCENT,
      });
    });
  };

  return (
    <Modal
      open
      onClose={close}
      closeOnBackdrop={!pending}
      title="Editar correo electrónico"
      subtitle={account.profile?.fullName?.trim() || account.email}
      maxWidthClassName="max-w-lg"
    >
      {step === "edit" ? (
        <form onSubmit={review} noValidate className="space-y-4 text-sm">
          <p className="text-xs leading-relaxed text-krov-ash">
            Úsalo cuando el cliente escribió mal su correo al registrarse (por ejemplo{" "}
            <span className="text-krov-bone">gmail.con</span> en vez de{" "}
            <span className="text-krov-bone">gmail.com</span>) y por eso nunca le llegó el enlace.
            Se corrige la misma cuenta: no se crea otra.
          </p>

          <div>
            <p className="text-[11px] uppercase tracking-wider text-krov-ash">Correo actual</p>
            <p className="mt-0.5 break-all text-krov-bone">{account.email}</p>
          </div>

          <div>
            <label
              htmlFor="correct-email"
              className="mb-1.5 block text-[11px] uppercase tracking-wider text-krov-ash"
            >
              Correo correcto
            </label>
            <input
              id="correct-email"
              type="email"
              inputMode="email"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              maxLength={MAX_EMAIL_LENGTH}
              placeholder="cliente@gmail.com"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (error) setError(null);
              }}
              disabled={pending}
              aria-invalid={error ? true : undefined}
              className="w-full rounded-none border border-krov-blood/30 bg-krov-void px-3 py-2.5 text-sm text-krov-bone placeholder:text-krov-dust focus:border-krov-blood focus:outline-none focus:ring-2 focus:ring-krov-blood/40"
            />
          </div>

          {error && <ErrorBox>{error}</ErrorBox>}

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <SecondaryButton onClick={close} disabled={pending}>
              Cancelar
            </SecondaryButton>
            <button
              type="submit"
              disabled={pending || !draft.trim()}
              aria-busy={pending}
              className="rounded-none bg-krov-blood px-4 py-2.5 text-sm font-semibold text-black transition hover:bg-krov-crimson disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pending ? "Revisando…" : "Revisar cambio"}
            </button>
          </div>
        </form>
      ) : preview ? (
        <div className="space-y-4 text-sm">
          <div
            aria-label="Comparación de correos"
            className="grid gap-3 border border-krov-smoke p-3 sm:grid-cols-[1fr_auto_1fr] sm:items-center"
          >
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-wider text-krov-ash">Actual</p>
              <p className="mt-0.5 break-all text-krov-rose line-through decoration-krov-rose/60">
                {preview.currentEmail}
              </p>
            </div>
            <ArrowRight size={16} aria-hidden className="hidden text-krov-ash sm:block" />
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-wider text-krov-ash">Nuevo</p>
              <p className="mt-0.5 break-all font-medium text-krov-bone">{preview.newEmail}</p>
            </div>
          </div>

          <ul className="space-y-1.5 text-xs leading-relaxed text-krov-ash">
            <li>
              · Es la <strong className="text-krov-bone">misma cuenta</strong>: su perfil, pedidos,
              puntos, rango, cupones y direcciones no cambian.
            </li>
            <li>
              · El correo nuevo queda <strong className="text-krov-bone">sin verificar</strong>.
              Enviaremos el enlace de verificación a {preview.newEmail}; el cliente debe abrirlo para
              poder iniciar sesión.
            </li>
            <li>· El enlace que se envió al correo anterior deja de funcionar.</li>
            {preview.ordersToSync > 0 && (
              <li>
                · {preview.ordersToSync} pedido(s) de esta cuenta con el correo anterior pasarán a
                usar el nuevo como correo de contacto.
              </li>
            )}
            {preview.guestOrdersNewEmail > 0 && (
              <li>
                · {preview.guestOrdersNewEmail} pedido(s) hechos como invitado con el correo nuevo se
                ligarán a la cuenta cuando el cliente lo verifique.
              </li>
            )}
            {preview.guestOrdersCurrentEmail > 0 && (
              <li>
                · {preview.guestOrdersCurrentEmail} pedido(s) como invitado con el correo anterior no
                se ligan solos; si son del cliente, usa «Ligar pedidos».
              </li>
            )}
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
              Confirmé con el cliente que <strong>{preview.newEmail}</strong> es su correo correcto.
            </span>
          </label>

          {error && <ErrorBox>{error}</ErrorBox>}

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <SecondaryButton
              onClick={() => {
                setStep("edit");
                setError(null);
              }}
              disabled={pending}
            >
              Volver
            </SecondaryButton>
            <button
              type="button"
              onClick={apply}
              disabled={!acknowledged || pending}
              aria-busy={pending}
              className="rounded-none bg-krov-blood px-4 py-2.5 text-sm font-semibold text-black transition hover:bg-krov-crimson disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pending ? "Aplicando…" : "Aplicar corrección"}
            </button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

function ErrorBox({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
      {children}
    </p>
  );
}

function SecondaryButton({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="rounded-none border border-krov-smoke px-4 py-2.5 text-sm text-krov-bone transition hover:border-krov-blood/50 disabled:opacity-50"
    >
      {children}
    </button>
  );
}
