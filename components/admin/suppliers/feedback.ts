"use client";

import Swal from "sweetalert2";
import type { ActionResult } from "@/types/action";

/** Success = a short toast; failure = a blocking modal with the reason. */
export function showResult(result: ActionResult<unknown>): void {
  if (result.ok) {
    void Swal.fire({
      toast: true,
      position: "top-end",
      icon: "success",
      title: result.message,
      showConfirmButton: false,
      timer: 2500,
    });
    return;
  }
  void Swal.fire({ icon: "error", title: "No se pudo completar", text: result.message, confirmButtonColor: "#ff4d74" });
}

export function showConnectionError(): void {
  void Swal.fire({
    icon: "error",
    title: "No se pudo completar",
    text: "Error de conexión. Intenta de nuevo.",
    confirmButtonColor: "#ff4d74",
  });
}

export async function confirmAction(title: string, text: string, confirmText = "Confirmar"): Promise<boolean> {
  const answer = await Swal.fire({
    icon: "warning",
    title,
    text,
    showCancelButton: true,
    confirmButtonText: confirmText,
    cancelButtonText: "Cancelar",
    confirmButtonColor: "#ff4d74",
  });
  return answer.isConfirmed;
}
