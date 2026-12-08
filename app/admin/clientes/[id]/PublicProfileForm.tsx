"use client";

import { useId, useState, useTransition, type FormEvent } from "react";
import { updateCustomerPublicProfileAction } from "../actions";
import { isValidUsername, USERNAME_MAX_LENGTH, usernameSchema } from "@/schemas/ranking";

interface Props {
  userId: string;
  username: string | null;
  showInRanking: boolean;
  isProfilePublic: boolean;
}

interface Stored {
  username: string | null;
  showInRanking: boolean;
  isProfilePublic: boolean;
}

type Feedback = { kind: "success" | "error"; message: string } | null;

/**
 * Admin-side twin of the customer's "Identidad" card (components/account/
 * IdentitySection.tsx): one username field and ONE public switch that drives
 * both `show_in_ranking` (leaderboard) and `is_profile_public` (findable in
 * /friends) — the same rules and the same schema, so the admin can do exactly
 * what the customer could, nothing more.
 *
 * `stored` is what the database holds as far as this form knows. It is sent as
 * the "expected" values so the RPC can refuse a save over a change the customer
 * made meanwhile. It follows the props whenever the server re-renders the page
 * (after a save, or after a conflict revalidated it).
 */
export default function PublicProfileForm({
  userId,
  username,
  showInRanking,
  isProfilePublic,
}: Props) {
  const usernameId = useId();
  const usernameMsgId = useId();
  const switchHelpId = useId();

  const propsKey = `${username ?? ""}|${showInRanking}|${isProfilePublic}`;
  const [syncedKey, setSyncedKey] = useState(propsKey);
  const [stored, setStored] = useState<Stored>({ username, showInRanking, isProfilePublic });
  const [usernameValue, setUsernameValue] = useState(username ?? "");
  const [visible, setVisible] = useState(showInRanking);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [isPending, startTransition] = useTransition();

  // Server sent fresh values (revalidatePath after a save or a conflict):
  // adopt them. Adjusting state during render is React's recommended pattern
  // for "reset when a prop changes".
  if (propsKey !== syncedKey) {
    setSyncedKey(propsKey);
    setStored({ username, showInRanking, isProfilePublic });
    setUsernameValue(username ?? "");
    setVisible(showInRanking);
  }

  const trimmed = usernameValue.trim();
  const isEmpty = trimmed === "";
  const usernameOk = !isEmpty && isValidUsername(trimmed);
  const usernameIssue =
    isEmpty || usernameOk
      ? ""
      : (usernameSchema.safeParse(trimmed).error?.issues[0]?.message ?? "");

  // Same auto-disable as the customer card: no valid username, nothing to publish.
  const nextVisible = visible && usernameOk;
  const dirty =
    trimmed !== (stored.username ?? "") ||
    nextVisible !== stored.showInRanking ||
    // Legacy rows where the two flags diverged: saving realigns them.
    nextVisible !== stored.isProfilePublic;
  const canSave = dirty && (isEmpty || usernameOk) && !isPending;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canSave) return;

    setFeedback(null);
    startTransition(async () => {
      const result = await updateCustomerPublicProfileAction(userId, {
        username: trimmed,
        isPublic: nextVisible,
        expectedUsername: stored.username,
        expectedIsPublic: stored.showInRanking,
      });
      if (result.ok && result.data) {
        const next: Stored = {
          username: result.data.username,
          showInRanking: result.data.show_in_ranking,
          isProfilePublic: result.data.is_profile_public,
        };
        setStored(next);
        setUsernameValue(next.username ?? "");
        setVisible(next.showInRanking);
      }
      setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
    });
  }

  const inputCls =
    "w-full rounded-none border border-krov-blood/30 bg-krov-void px-3 py-2.5 text-sm text-krov-bone placeholder:text-krov-dust focus:border-krov-blood focus:outline-none focus:ring-2 focus:ring-krov-blood/40 aria-[invalid=true]:border-red-500/70";

  const isPublicNow = stored.showInRanking && stored.isProfilePublic && stored.username !== null;

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4" aria-label="Perfil público">
      {/* Current state — what the database holds, not what is being typed. */}
      <div>
        <p className="text-[11px] uppercase tracking-wider text-krov-ash">Estado actual</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5" data-testid="public-profile-status">
          <StatusBadge on={isPublicNow} label={isPublicNow ? "Perfil público" : "Perfil privado"} strong />
          <StatusBadge
            on={stored.showInRanking}
            label={stored.showInRanking ? "Visible en el ranking" : "Oculto del ranking"}
          />
          <StatusBadge
            on={stored.isProfilePublic}
            label={stored.isProfilePublic ? "Encontrable en amigos" : "No encontrable"}
          />
        </div>
      </div>

      <div>
        <label
          htmlFor={usernameId}
          className="mb-1.5 block text-[11px] uppercase tracking-wider text-krov-ash"
        >
          Nombre de usuario
        </label>
        <input
          id={usernameId}
          name="username"
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={USERNAME_MAX_LENGTH}
          placeholder="aurora.cr"
          value={usernameValue}
          onChange={(e) => setUsernameValue(e.target.value)}
          aria-invalid={usernameIssue !== ""}
          aria-describedby={usernameMsgId}
          className={inputCls}
        />
        <p
          id={usernameMsgId}
          className={`mt-1.5 text-xs ${usernameIssue ? "text-red-300" : "text-krov-ash"}`}
          aria-live="polite"
        >
          {usernameIssue ||
            `Entre 3 y ${USERNAME_MAX_LENGTH} caracteres: letras, números, punto o guion bajo. Vacío = sin usuario.`}
        </p>
      </div>

      <div className="border border-krov-smoke bg-krov-void/40 p-3">
        <label
          className={`flex min-h-11 items-center justify-between gap-4 ${
            usernameOk ? "cursor-pointer" : "cursor-not-allowed"
          }`}
        >
          <span className={`text-sm ${usernameOk ? "text-krov-bone" : "text-krov-dust"}`}>
            Perfil público
          </span>
          <span className="relative inline-flex shrink-0 items-center">
            <input
              type="checkbox"
              role="switch"
              className="peer sr-only"
              checked={nextVisible}
              disabled={!usernameOk || isPending}
              aria-describedby={switchHelpId}
              onChange={(e) => setVisible(e.target.checked)}
            />
            <span
              aria-hidden
              className="block h-6 w-11 border border-krov-smoke bg-krov-smoke/60 transition-colors duration-200 peer-checked:border-krov-blood peer-checked:bg-krov-blood peer-disabled:opacity-40 peer-focus-visible:ring-2 peer-focus-visible:ring-krov-blood/60"
            />
            <span
              aria-hidden
              className="pointer-events-none absolute left-0.5 h-5 w-5 bg-krov-bone shadow transition-transform duration-200 peer-checked:translate-x-5 motion-reduce:transition-none"
            />
          </span>
        </label>
        <p id={switchHelpId} className="mt-2 text-xs leading-relaxed text-krov-ash">
          {usernameOk
            ? "Activado: el username, XP y rango del cliente aparecen en el ranking público y otras cuentas pueden encontrarlo por su username. Es el mismo interruptor que el cliente ve en su perfil."
            : "Necesita un nombre de usuario válido para hacerse público."}
        </p>
      </div>

      {feedback && (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`rounded-none border px-3 py-2 text-sm ${
            feedback.kind === "error"
              ? "border-red-500/40 bg-red-500/10 text-red-200"
              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
          }`}
        >
          {feedback.message}
        </p>
      )}

      <button
        type="submit"
        disabled={!canSave}
        className="inline-flex w-full items-center justify-center rounded-none bg-krov-blood px-4 py-2.5 text-sm font-semibold text-black transition hover:bg-krov-crimson disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isPending ? "Guardando…" : "Guardar perfil público"}
      </button>
    </form>
  );
}

function StatusBadge({ on, label, strong = false }: { on: boolean; label: string; strong?: boolean }) {
  return (
    <span
      className={`inline-flex items-center border px-2 py-0.5 text-xs ${
        on
          ? strong
            ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-200"
            : "border-emerald-500/30 text-emerald-300"
          : strong
            ? "border-krov-smoke bg-krov-smoke/40 text-krov-bone"
            : "border-krov-smoke text-krov-ash"
      }`}
    >
      {label}
    </span>
  );
}
