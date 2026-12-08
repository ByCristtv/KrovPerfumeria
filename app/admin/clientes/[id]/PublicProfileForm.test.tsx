import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { actionMock } = vi.hoisted(() => ({ actionMock: vi.fn() }));
vi.mock("../actions", () => ({ updateCustomerPublicProfileAction: actionMock }));

import PublicProfileForm from "./PublicProfileForm";

const UID = "11111111-1111-4111-8111-111111111111";

type Props = Parameters<typeof PublicProfileForm>[0];

function setup(overrides: Partial<Props> = {}) {
  const props: Props = {
    userId: UID,
    username: null,
    showInRanking: false,
    isProfilePublic: false,
    ...overrides,
  };
  const view = render(<PublicProfileForm {...props} />);
  return {
    ...view,
    props,
    input: screen.getByLabelText(/nombre de usuario/i) as HTMLInputElement,
    toggle: screen.getByRole("switch", { name: /perfil público/i }) as HTMLInputElement,
    submit: screen.getByRole("button", { name: /guardar perfil público/i }),
    status: () => screen.getByTestId("public-profile-status"),
  };
}

describe("PublicProfileForm", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows the current visibility and starts with nothing to save", () => {
    const { status, toggle, submit, input } = setup({
      username: "aurora.cr",
      showInRanking: true,
      isProfilePublic: true,
    });

    expect(status()).toHaveTextContent(/perfil público/i);
    expect(status()).toHaveTextContent(/visible en el ranking/i);
    expect(input.value).toBe("aurora.cr");
    expect(toggle.checked).toBe(true);
    expect(submit).toBeDisabled();
  });

  it("keeps the switch unavailable until the username is valid", () => {
    const { input, toggle, submit } = setup();

    expect(toggle).toBeDisabled();
    fireEvent.change(input, { target: { value: ".bad" } });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/empezando y terminando/i)).toBeInTheDocument();
    expect(toggle).toBeDisabled();
    expect(submit).toBeDisabled();

    fireEvent.change(input, { target: { value: "aurora.cr" } });
    expect(toggle).toBeEnabled();
    expect(submit).toBeEnabled();
  });

  it("assigns a username and makes the profile public in one save", async () => {
    actionMock.mockResolvedValue({
      ok: true,
      message: "Perfil público guardado. El cliente ya puede aparecer en el ranking.",
      data: { username: "aurora.cr", show_in_ranking: true, is_profile_public: true, changed: true },
    });
    const { input, toggle, submit, status } = setup();

    fireEvent.change(input, { target: { value: " aurora.cr " } });
    fireEvent.click(toggle);
    fireEvent.click(submit);

    expect(screen.getByRole("button", { name: /guardando/i })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/perfil público guardado/i));
    expect(actionMock).toHaveBeenCalledWith(UID, {
      username: "aurora.cr",
      isPublic: true,
      expectedUsername: null,
      expectedIsPublic: false,
    });
    expect(status()).toHaveTextContent(/visible en el ranking/i);
    expect(screen.getByRole("button", { name: /guardar perfil público/i })).toBeDisabled();
  });

  it("makes a public profile private", async () => {
    actionMock.mockResolvedValue({
      ok: true,
      message: "Perfil privado guardado.",
      data: { username: "aurora.cr", show_in_ranking: false, is_profile_public: false, changed: true },
    });
    const { toggle, submit, status } = setup({
      username: "aurora.cr",
      showInRanking: true,
      isProfilePublic: true,
    });

    fireEvent.click(toggle);
    fireEvent.click(submit);

    await waitFor(() => expect(status()).toHaveTextContent(/oculto del ranking/i));
    expect(actionMock).toHaveBeenCalledWith(UID, {
      username: "aurora.cr",
      isPublic: false,
      expectedUsername: "aurora.cr",
      expectedIsPublic: true,
    });
  });

  it("clearing the username turns the switch off (same rule as the customer card)", () => {
    const { input, toggle, submit } = setup({
      username: "aurora.cr",
      showInRanking: true,
      isProfilePublic: true,
    });

    fireEvent.change(input, { target: { value: "" } });

    expect(toggle.checked).toBe(false);
    expect(toggle).toBeDisabled();
    expect(submit).toBeEnabled();
  });

  it("shows a duplicate-username error and keeps the typed value", async () => {
    actionMock.mockResolvedValue({ ok: false, message: "Ese nombre de usuario ya está en uso. Elige otro." });
    const { input, submit, status } = setup();

    fireEvent.change(input, { target: { value: "taken.name" } });
    fireEvent.click(submit);

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/ya está en uso/i));
    expect(input.value).toBe("taken.name");
    expect(status()).toHaveTextContent(/perfil privado/i);
  });

  it("adopts fresh server values when the page re-renders (e.g. after a conflict)", () => {
    const { rerender, input, toggle } = setup({ username: "old.name" });

    fireEvent.change(input, { target: { value: "typed.name" } });
    rerender(
      <PublicProfileForm userId={UID} username="customer.new" showInRanking isProfilePublic />
    );

    expect(input.value).toBe("customer.new");
    expect(toggle.checked).toBe(true);
  });
});
