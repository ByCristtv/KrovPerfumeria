import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuthAccountSnapshot } from "@/lib/customers/emailVerification";

const { lookupMock, confirmMock, swalMock, previewMock, correctMock, resendMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  confirmMock: vi.fn(),
  swalMock: vi.fn(),
  previewMock: vi.fn(),
  correctMock: vi.fn(),
  resendMock: vi.fn(),
}));
vi.mock("./actions", () => ({
  lookupAuthAccountByEmailAction: lookupMock,
  confirmCustomerEmailAction: confirmMock,
}));
vi.mock("./correctionActions", () => ({
  previewEmailCorrectionAction: previewMock,
  correctCustomerEmailAction: correctMock,
  resendVerificationEmailAction: resendMock,
}));
vi.mock("sweetalert2", () => ({ default: { fire: swalMock } }));

import EmailVerificationPanel from "./EmailVerificationPanel";

const ACCOUNT: AuthAccountSnapshot = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "ana@correo.com",
  emailConfirmed: false,
  emailConfirmedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  lastSignInAt: null,
  confirmationSentAt: "2026-12-01T10:00:01Z",
  providers: ["email"],
  restriction: null,
  bannedUntil: null,
  profile: { fullName: "Ana Solano", role: "customer" },
  unclaimedGuestOrders: 2,
  lastCorrection: null,
};
const CONFIRMED: AuthAccountSnapshot = {
  ...ACCOUNT,
  emailConfirmed: true,
  emailConfirmedAt: "2026-12-08T12:00:00Z",
  unclaimedGuestOrders: 0,
};

async function search(user: ReturnType<typeof userEvent.setup>, email = "Ana@Correo.com") {
  await user.type(screen.getByLabelText(/correo del cliente/i), email);
  await user.click(screen.getByRole("button", { name: /buscar/i }));
}

describe("EmailVerificationPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    swalMock.mockResolvedValue({ isConfirmed: true });
  });

  it("validates locally without calling the server", async () => {
    const user = userEvent.setup();
    render(<EmailVerificationPanel />);

    await search(user, "no-es-correo");

    expect(screen.getByRole("alert")).toHaveTextContent(/no es válido/i);
    expect(lookupMock).not.toHaveBeenCalled();
  });

  it("explains when no Auth user exists", async () => {
    lookupMock.mockResolvedValue({
      ok: true,
      message: "No existe",
      data: { email: "ana@correo.com", accounts: [] },
    });
    const user = userEvent.setup();
    render(<EmailVerificationPanel />);

    await search(user);

    expect(lookupMock).toHaveBeenCalledWith("ana@correo.com");
    expect(await screen.findByText(/no existe ninguna cuenta de supabase auth/i)).toBeInTheDocument();
  });

  it("disables the action for an already confirmed account", async () => {
    lookupMock.mockResolvedValue({ ok: true, message: "", data: { email: CONFIRMED.email, accounts: [CONFIRMED] } });
    const user = userEvent.setup();
    render(<EmailVerificationPanel />);

    await search(user);

    expect(await screen.findByText(/^correo confirmado$/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /confirmar correo manualmente/i })).toBeDisabled();
  });

  it("warns when the public profile is missing", async () => {
    lookupMock.mockResolvedValue({
      ok: true,
      message: "",
      data: { email: ACCOUNT.email, accounts: [{ ...ACCOUNT, profile: null }] },
    });
    const user = userEvent.setup();
    render(<EmailVerificationPanel />);

    await search(user);

    expect(await screen.findByText(/no tiene perfil en la tienda/i)).toBeInTheDocument();
  });

  it("requires an explicit acknowledgment, runs once, then refreshes the card", async () => {
    lookupMock.mockResolvedValue({ ok: true, message: "", data: { email: ACCOUNT.email, accounts: [ACCOUNT] } });
    let resolve!: (v: unknown) => void;
    confirmMock.mockImplementation(() => new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    render(<EmailVerificationPanel />);

    await search(user);
    expect(await screen.findByText(/sin confirmar/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /confirmar correo manualmente/i }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/omite la verificación normal/i);
    expect(dialog).toHaveTextContent(/2 pedido\(s\)/i);

    const submit = screen.getByRole("button", { name: /^confirmar correo$/i });
    expect(submit).toBeDisabled();
    await user.click(screen.getByRole("checkbox"));
    expect(submit).toBeEnabled();

    await user.click(submit);
    await user.click(submit); // double click while in flight
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock).toHaveBeenCalledWith(ACCOUNT.id, ACCOUNT.email);
    expect(screen.getByRole("button", { name: /confirmando/i })).toBeDisabled();

    resolve({ ok: true, message: "Correo confirmado.", data: { outcome: "confirmed", account: CONFIRMED } });

    await waitFor(() =>
      expect(swalMock).toHaveBeenCalledWith(expect.objectContaining({ icon: "success" }))
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText(/^correo confirmado$/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /confirmar correo manualmente/i })).toBeDisabled();
  });

  it("keeps the dialog open and shows the server's error", async () => {
    lookupMock.mockResolvedValue({ ok: true, message: "", data: { email: ACCOUNT.email, accounts: [ACCOUNT] } });
    confirmMock.mockResolvedValue({ ok: false, message: "Tu sesión expiró. Vuelve a iniciar sesión." });
    const user = userEvent.setup();
    render(<EmailVerificationPanel />);

    await search(user);
    await user.click(await screen.findByRole("button", { name: /confirmar correo manualmente/i }));
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: /^confirmar correo$/i }));

    expect(await screen.findByText(/sesión expiró/i)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(swalMock).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
const TYPO_ACCOUNT: AuthAccountSnapshot = { ...ACCOUNT, email: "ana@gmail.con" };
const FIXED_ACCOUNT: AuthAccountSnapshot = {
  ...ACCOUNT,
  email: "ana@gmail.com",
  confirmationSentAt: "2026-12-08T15:00:00Z",
  lastCorrection: {
    previousEmail: "ana@gmail.con",
    newEmail: "ana@gmail.com",
    status: "succeeded",
    verificationEmail: "sent",
    createdAt: "2026-12-08T15:00:00Z",
    completedAt: "2026-12-08T15:00:02Z",
    error: null,
  },
};
const PREVIEW = {
  accountId: ACCOUNT.id,
  currentEmail: "ana@gmail.con",
  newEmail: "ana@gmail.com",
  ordersToSync: 1,
  guestOrdersNewEmail: 2,
  guestOrdersCurrentEmail: 0,
};

async function showAccount(user: ReturnType<typeof userEvent.setup>, account: AuthAccountSnapshot) {
  lookupMock.mockResolvedValue({ ok: true, message: "", data: { email: account.email, accounts: [account] } });
  render(<EmailVerificationPanel />);
  await search(user, account.email);
  await screen.findByRole("region", { name: `Cuenta ${account.email}` });
}

describe("EmailVerificationPanel — email correction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    swalMock.mockResolvedValue({ isConfirmed: true });
  });

  it("offers the two operations separately; confirmed accounts cannot be corrected", async () => {
    const user = userEvent.setup();
    await showAccount(user, CONFIRMED);

    expect(screen.getByText(/el correo está bien escrito/i)).toBeInTheDocument();
    expect(screen.getByText(/el correo está mal escrito/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /editar correo/i })).toBeDisabled();
    expect(screen.getByText(/ya está verificado, así que la dirección no tiene errores/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /reenviar verificación/i })).not.toBeInTheDocument();
  });

  it("previews, requires acknowledgment, applies once and shows 'awaiting verification'", async () => {
    previewMock.mockResolvedValue({ ok: true, message: "", data: PREVIEW });
    let resolve!: (v: unknown) => void;
    correctMock.mockImplementation(() => new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    await showAccount(user, TYPO_ACCOUNT);

    await user.click(screen.getByRole("button", { name: /editar correo/i }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("ana@gmail.con");

    // Same address is caught locally.
    await user.type(screen.getByLabelText(/correo correcto/i), "ANA@gmail.con");
    await user.click(screen.getByRole("button", { name: /revisar cambio/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/igual al actual/i);
    expect(previewMock).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText(/correo correcto/i));
    await user.type(screen.getByLabelText(/correo correcto/i), "Ana@Gmail.com");
    await user.click(screen.getByRole("button", { name: /revisar cambio/i }));
    expect(previewMock).toHaveBeenCalledWith(ACCOUNT.id, "ana@gmail.con", "ana@gmail.com");

    const comparison = await screen.findByLabelText(/comparación de correos/i);
    expect(comparison).toHaveTextContent("ana@gmail.con");
    expect(comparison).toHaveTextContent("ana@gmail.com");
    expect(screen.getByRole("dialog")).toHaveTextContent(/misma cuenta/i);
    expect(screen.getByRole("dialog")).toHaveTextContent(/sin verificar/i);
    expect(screen.getByRole("dialog")).toHaveTextContent(/2 pedido\(s\) hechos como invitado con el correo nuevo/i);

    const apply = screen.getByRole("button", { name: /aplicar corrección/i });
    expect(apply).toBeDisabled();
    await user.click(screen.getByRole("checkbox"));
    await user.click(apply);
    await user.click(apply);
    expect(correctMock).toHaveBeenCalledTimes(1);
    expect(correctMock).toHaveBeenCalledWith(ACCOUNT.id, "ana@gmail.con", "ana@gmail.com");

    resolve({
      ok: true,
      message: "Correo corregido.",
      data: {
        previousEmail: "ana@gmail.con",
        newEmail: "ana@gmail.com",
        verificationEmail: "sent",
        ordersSynced: 1,
        auditRecorded: true,
        account: FIXED_ACCOUNT,
      },
    });

    await waitFor(() =>
      expect(swalMock).toHaveBeenCalledWith(expect.objectContaining({ icon: "success", title: "Correo corregido" }))
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Cuenta ana@gmail.com" })).toBeInTheDocument();
    expect(screen.getByText(/corregido, pendiente de verificación/i)).toBeInTheDocument();
    expect(screen.getByText(/^sin confirmar$/i)).toBeInTheDocument();
  });

  it("keeps the dialog on the edit step when the server rejects the address", async () => {
    previewMock.mockResolvedValue({ ok: false, message: "Ya existe otra cuenta con ana@gmail.com." });
    const user = userEvent.setup();
    await showAccount(user, TYPO_ACCOUNT);

    await user.click(screen.getByRole("button", { name: /editar correo/i }));
    await user.type(screen.getByLabelText(/correo correcto/i), "ana@gmail.com");
    await user.click(screen.getByRole("button", { name: /revisar cambio/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/ya existe otra cuenta/i);
    expect(screen.getByLabelText(/correo correcto/i)).toBeInTheDocument();
    expect(correctMock).not.toHaveBeenCalled();
  });

  it("warns (not success) when the address changed but the email could not be sent", async () => {
    previewMock.mockResolvedValue({ ok: true, message: "", data: PREVIEW });
    correctMock.mockResolvedValue({
      ok: true,
      message: "Correo corregido… No se pudo enviar el enlace de verificación.",
      data: {
        previousEmail: "ana@gmail.con",
        newEmail: "ana@gmail.com",
        verificationEmail: "failed",
        ordersSynced: 1,
        auditRecorded: true,
        account: { ...FIXED_ACCOUNT, lastCorrection: { ...FIXED_ACCOUNT.lastCorrection!, verificationEmail: "failed" } },
      },
    });
    const user = userEvent.setup();
    await showAccount(user, TYPO_ACCOUNT);

    await user.click(screen.getByRole("button", { name: /editar correo/i }));
    await user.type(screen.getByLabelText(/correo correcto/i), "ana@gmail.com");
    await user.click(screen.getByRole("button", { name: /revisar cambio/i }));
    await user.click(await screen.findByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: /aplicar corrección/i }));

    await waitFor(() => expect(swalMock).toHaveBeenCalledWith(expect.objectContaining({ icon: "warning" })));
    expect(screen.getByText(/NO se pudo enviar/)).toBeInTheDocument();
  });

  it("shows 'corrected and verified' only when Auth reports the email confirmed", async () => {
    const user = userEvent.setup();
    await showAccount(user, { ...FIXED_ACCOUNT, emailConfirmed: true, emailConfirmedAt: "2026-12-08T16:00:00Z" });

    expect(screen.getByText(/corregido y verificado/i)).toBeInTheDocument();
    expect(screen.queryByText(/pendiente de verificación/i)).not.toBeInTheDocument();
  });

  it("shows a failed correction attempt", async () => {
    const user = userEvent.setup();
    await showAccount(user, {
      ...TYPO_ACCOUNT,
      lastCorrection: { ...FIXED_ACCOUNT.lastCorrection!, status: "failed", verificationEmail: null },
    });

    expect(screen.getByText(/no se aplicó/i)).toBeInTheDocument();
  });

  it("resends the verification email after an explicit confirmation", async () => {
    resendMock.mockResolvedValue({ ok: true, message: "Enviamos el enlace.", data: { outcome: "sent", account: FIXED_ACCOUNT } });
    const user = userEvent.setup();
    await showAccount(user, FIXED_ACCOUNT);

    await user.click(screen.getByRole("button", { name: /reenviar verificación/i }));

    await waitFor(() => expect(resendMock).toHaveBeenCalledWith(FIXED_ACCOUNT.id, "ana@gmail.com"));
    expect(swalMock).toHaveBeenNthCalledWith(1, expect.objectContaining({ showCancelButton: true }));
    await waitFor(() => expect(swalMock).toHaveBeenCalledWith(expect.objectContaining({ icon: "success" })));
  });

  it("does not resend when the admin cancels", async () => {
    swalMock.mockResolvedValue({ isConfirmed: false });
    const user = userEvent.setup();
    await showAccount(user, FIXED_ACCOUNT);

    await user.click(screen.getByRole("button", { name: /reenviar verificación/i }));

    await waitFor(() => expect(swalMock).toHaveBeenCalledTimes(1));
    expect(resendMock).not.toHaveBeenCalled();
  });
});
