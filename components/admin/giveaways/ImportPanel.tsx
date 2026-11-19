"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState, useTransition } from "react";
import { CheckCircle2, FileJson, Upload, XCircle } from "lucide-react";
import { applyImportAction, cancelImportAction } from "@/app/admin/giveaways/actions";
import { IMPORT_STATUS_LABEL, SOURCE_LABEL } from "@/lib/giveaways/labels";
import { MAX_FILES_PER_IMPORT } from "@/lib/giveaways/importParser";
import type { ImportBatchSummary, ImportFileReport, ImportIssue, SocialPlatform } from "@/lib/giveaways/types";
import { Feedback, Panel, Stat, dangerBtn, fmtDateTime, fmtInt, labelCls, primaryBtn, secondaryBtn } from "./ui";

interface Props {
  giveawayId: string;
  importsOpen: boolean;
  enabledPlatforms: SocialPlatform[];
  imports: Record<SocialPlatform, { active: ImportBatchSummary | null; pending: ImportBatchSummary | null }>;
}

/** Original files the browser may hold (a TikTok export can be large). */
const MAX_LOCAL_FILE_BYTES = 40 * 1024 * 1024;

/**
 * Shrink a file for transport only. The server decompresses it (with an output
 * cap) and parses/validates EVERYTHING itself; nothing computed here is trusted.
 */
async function compressForUpload(file: File): Promise<Blob> {
  if (typeof CompressionStream === "undefined") return file;
  const stream = file.stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).blob();
}

function FileReports({ reports, issues }: { reports: ImportFileReport[]; issues?: ImportIssue[] }) {
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-left text-sm">
          <thead className="text-[10px] uppercase tracking-[0.16em] text-krov-dust">
            <tr>
              <th className="py-2 pr-3 font-normal">Archivo</th>
              <th className="py-2 pr-3 text-right font-normal">Registros</th>
              <th className="py-2 pr-3 text-right font-normal">Válidos</th>
              <th className="py-2 pr-3 text-right font-normal">Inválidos</th>
              <th className="py-2 text-right font-normal">Duplicados</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-krov-smoke text-krov-ash">
            {reports.map((r) => (
              <tr key={r.name}>
                <td className="py-2 pr-3 text-krov-bone">
                  {r.name}
                  {r.error && <span className="mt-0.5 block text-xs text-krov-rose">{r.error}</span>}
                </td>
                <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(r.records)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(r.valid)}</td>
                <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(r.invalid)}</td>
                <td className="py-2 text-right tabular-nums">{fmtInt(r.duplicates)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {issues && issues.length > 0 && (
        <details className="border border-krov-smoke p-3 text-xs text-krov-ash">
          <summary className="cursor-pointer text-krov-bone">Registros rechazados (primeros {issues.length})</summary>
          <ul className="mt-2 space-y-1">
            {issues.map((issue, i) => (
              <li key={`${issue.file}-${issue.index}-${i}`}>
                {issue.file} · #{issue.index + 1}: {issue.reason}
                {issue.value ? ` («${issue.value}»)` : ""}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function PendingPreview({
  giveawayId,
  batch,
  active,
}: {
  giveawayId: string;
  batch: ImportBatchSummary;
  active: ImportBatchSummary | null;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  const run = (fn: () => Promise<{ ok: boolean; message: string }>) =>
    startTransition(async () => {
      setFeedback(null);
      const result = await fn();
      setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
      if (result.ok) router.refresh();
    });

  return (
    <div className="space-y-4 border border-krov-blood/50 bg-krov-blood/[0.04] p-4">
      <p className="text-sm text-krov-bone">
        Vista previa de {SOURCE_LABEL[batch.platform]} — {fmtDateTime(batch.previewed_at ?? batch.created_at)}.{" "}
        {active ? "Al confirmar, reemplaza el snapshot activo." : "Será el primer snapshot de esta plataforma."}
      </p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Registros encontrados" value={fmtInt(batch.total_records)} />
        <Stat label="Válidos" value={fmtInt(batch.valid_records)} />
        <Stat label="Inválidos" value={fmtInt(batch.invalid_records)} />
        <Stat label="Duplicados" value={fmtInt(batch.duplicate_records)} />
        <Stat label="Usuarios únicos" value={fmtInt(batch.unique_records)} />
        <Stat label="Ya presentes" value={fmtInt(batch.unchanged)} />
        <Stat label="Se agregan" value={fmtInt(batch.added)} />
        <Stat label="Se actualizan" value={fmtInt(batch.updated)} />
        <Stat label="Dejan de estar activos" value={fmtInt(batch.deactivated)} hint="No aparecen en esta importación" />
      </div>
      <FileReports reports={batch.file_reports} issues={batch.issues} />
      {batch.identical && (
        <Feedback kind="info" message="El contenido es idéntico al snapshot activo: no hay nada que aplicar. Cancélala." />
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={primaryBtn}
          disabled={isPending || batch.identical}
          onClick={() =>
            run(() => applyImportAction({ giveawayId, batchId: batch.id, expectedBaseBatchId: batch.base_batch_id }))
          }
        >
          <CheckCircle2 size={14} aria-hidden /> Confirmar importación
        </button>
        <button
          type="button"
          className={dangerBtn}
          disabled={isPending}
          onClick={() => run(() => cancelImportAction({ giveawayId, batchId: batch.id }))}
        >
          <XCircle size={14} aria-hidden /> Cancelar
        </button>
      </div>
      {feedback && <Feedback kind={feedback.kind} message={feedback.message} />}
    </div>
  );
}

/**
 * Instagram / TikTok follower import. Upload → server parse → PREVIEW → admin
 * confirms (becomes the platform's active snapshot) or cancels (nothing
 * changes). A failed or cancelled import never touches the active snapshot.
 */
export default function ImportPanel({ giveawayId, importsOpen, enabledPlatforms, imports }: Props) {
  const router = useRouter();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [platform, setPlatform] = useState<SocialPlatform | "">(enabledPlatforms[0] ?? "");
  const [files, setFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<{ message: string; reports?: ImportFileReport[]; issues?: ImportIssue[] } | null>(null);
  // One id per import ATTEMPT: a retried upload of the same selection is the same batch.
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());

  const selectFiles = (list: FileList | null) => {
    setError(null);
    setRequestId(crypto.randomUUID());
    const picked = Array.from(list ?? []);
    const problems: string[] = [];
    if (picked.length > MAX_FILES_PER_IMPORT) problems.push(`Máximo ${MAX_FILES_PER_IMPORT} archivos.`);
    for (const file of picked) {
      if (!/\.json$/i.test(file.name)) problems.push(`«${file.name}» no es un archivo .json.`);
      else if (file.size > MAX_LOCAL_FILE_BYTES) problems.push(`«${file.name}» supera 40 MB.`);
    }
    if (problems.length > 0) {
      setFiles([]);
      setError({ message: problems.join(" ") });
      return;
    }
    setFiles(picked);
  };

  async function upload() {
    if (!platform || files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("platform", platform);
      form.set("requestId", requestId);
      for (const file of files) form.append("files", await compressForUpload(file), file.name);
      const response = await fetch(`/api/admin/giveaways/${giveawayId}/imports`, { method: "POST", body: form });
      const body = (await response.json().catch(() => null)) as
        | { ok: boolean; message?: string; report?: { fileReports: ImportFileReport[]; issues: ImportIssue[] } }
        | null;
      if (!response.ok || !body?.ok) {
        setError({
          message: body?.message ?? "No se pudo procesar la importación.",
          reports: body?.report?.fileReports,
          issues: body?.report?.issues,
        });
        setRequestId(crypto.randomUUID());
        return;
      }
      setFiles([]);
      if (inputRef.current) inputRef.current.value = "";
      setRequestId(crypto.randomUUID());
      router.refresh();
    } catch {
      setError({ message: "Error de red al subir los archivos. Inténtalo de nuevo." });
    } finally {
      setUploading(false);
    }
  }

  return (
    <Panel
      title="Importar seguidores"
      description="Sube los JSON exportados desde Instagram (followers_1.json, followers_2.json…) o TikTok (user_data_tiktok.json). Los archivos se procesan en el servidor y no se guardan: solo los usuarios normalizados."
    >
      <div className="space-y-6">
        {(["instagram", "tiktok"] as const).map((p) => {
          const { active, pending } = imports[p];
          return (
            <div key={p} className="space-y-3">
              <h3 className="text-xs uppercase tracking-[0.2em] text-krov-ash">{SOURCE_LABEL[p]}</h3>
              <p className="text-sm text-krov-ash">
                {active
                  ? `Snapshot activo: ${fmtInt(active.unique_records)} seguidores (confirmado el ${fmtDateTime(active.applied_at)}; ${fmtInt(active.invalid_records)} inválidos, ${fmtInt(active.duplicate_records)} duplicados).`
                  : "Sin snapshot activo."}
                {!enabledPlatforms.includes(p) && " La fuente está desactivada en la configuración."}
              </p>
              {pending && pending.status === "previewed" && (
                <PendingPreview giveawayId={giveawayId} batch={pending} active={active} />
              )}
              {pending && pending.status === "staging" && (
                <Feedback kind="info" message={`Hay una carga de ${SOURCE_LABEL[p]} sin terminar (${IMPORT_STATUS_LABEL.staging}). Vuelve a subir los archivos o cancélala.`} />
              )}
            </div>
          );
        })}

        {!importsOpen ? (
          <Feedback kind="info" message="Las importaciones están cerradas (el sorteo cerró, se canceló o ya se sorteó)." />
        ) : enabledPlatforms.length === 0 ? (
          <Feedback kind="info" message="Activa Instagram o TikTok en la configuración para importar seguidores." />
        ) : (
          <div className="grid gap-4 border-t border-krov-smoke pt-5 md:grid-cols-[200px_1fr_auto] md:items-end">
            <div>
              <label htmlFor={`${id}-platform`} className={labelCls}>
                Plataforma
              </label>
              <select
                id={`${id}-platform`}
                value={platform}
                onChange={(e) => setPlatform(e.target.value as SocialPlatform)}
                className="w-full rounded-none border border-krov-edge bg-krov-void px-3 py-2.5 text-sm text-krov-bone"
                disabled={uploading}
              >
                {enabledPlatforms.map((p) => (
                  <option key={p} value={p}>
                    {SOURCE_LABEL[p]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <span className={labelCls} id={`${id}-files-label`}>
                Archivos JSON (hasta {MAX_FILES_PER_IMPORT})
              </span>
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                disabled={uploading}
                aria-describedby={`${id}-files-label`}
                className={`${secondaryBtn} w-full justify-start`}
              >
                <FileJson size={14} aria-hidden />
                {files.length === 0 ? "Elegir archivos" : files.map((f) => f.name).join(", ")}
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                accept=".json,application/json"
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                onChange={(e) => selectFiles(e.target.files)}
              />
            </div>
            <button type="button" className={primaryBtn} disabled={uploading || files.length === 0 || !platform} onClick={upload}>
              <Upload size={14} aria-hidden /> {uploading ? "Procesando…" : "Generar vista previa"}
            </button>
          </div>
        )}

        {error && (
          <div className="space-y-3">
            <Feedback kind="error" message={error.message} />
            {error.reports && error.reports.length > 0 && <FileReports reports={error.reports} issues={error.issues} />}
          </div>
        )}
      </div>
    </Panel>
  );
}
