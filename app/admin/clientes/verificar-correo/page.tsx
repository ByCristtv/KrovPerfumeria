import type { Metadata } from "next";
import EmailVerificationPanel from "./EmailVerificationPanel";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";

export const metadata: Metadata = {
  title: "Verificar correo — Admin",
  description: "Consulta, confirma o corrige el correo de una cuenta de cliente.",
};

export const dynamic = "force-dynamic";

/**
 * Admin → Clientes → Verificar correo. A support tool for customers who
 * registered but never completed the confirmation link: either the address is
 * right (confirm it manually) or it was mistyped (correct it on the same
 * account and resend the verification link).
 *
 * The page is static chrome; everything that touches Supabase Auth happens in
 * ./actions.ts and ./correctionActions.ts, which re-check the admin role on every call (proxy.ts only
 * guards rendering, not the actions).
 */
export default function VerifyCustomerEmailPage() {
  return (
    <AdminContainer>
      <AdminPageHeader
        eyebrow="Clientes"
        title="Verificar correo"
        description="Busca una cuenta por correo para ver si confirmó su email. Si no pudo hacerlo, confírmalo manualmente; si lo escribió mal al registrarse, corrígelo en la misma cuenta."
        backHref="/admin/clientes"
        backLabel="Volver a clientes"
      />

      <EmailVerificationPanel />
    </AdminContainer>
  );
}
