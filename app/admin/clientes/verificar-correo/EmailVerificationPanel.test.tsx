import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AuthAccountSnapshot } from "@/lib/customers/emailVerification";

const { lookupMock, confirmMock, swalMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  confirmMock: vi.fn(),
  swalMock: vi.fn(),
}));
vi.mock("./actions", () => ({
  lookupAuthAccountByEmailAction: lookupMock,
  confirmCustomerEmailAction: confirmMock,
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
  beforeEach(() => vi.clearAllMocks());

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
