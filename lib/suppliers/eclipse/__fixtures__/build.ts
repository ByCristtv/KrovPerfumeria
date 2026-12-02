import fs from "node:fs";
import path from "node:path";

/** Read a saved HTML fixture next to this file. */
export function fixture(name: string): string {
  return fs.readFileSync(path.join(__dirname, name), "utf8");
}

export interface RowSpec {
  id?: string | null;
  name?: string;
  brand?: string;
  ml?: string;
  price?: string;
  max?: string | null;
  extra?: string;
}

function attr(name: string, value: string | null | undefined): string {
  return value === null || value === undefined ? "" : ` ${name}="${value}"`;
}

export function row(spec: RowSpec, i = 0): string {
  const id = spec.id === undefined ? String(1000 + i) : spec.id;
  return (
    `<tr class="ec-may-row"${attr("data-id", id)}${attr("data-t", spec.name ?? `Perfume ${i}`)}` +
    `${attr("data-marca", spec.brand ?? "Marca")}${attr("data-ml", spec.ml ?? "100ml")}` +
    `${attr("data-p", spec.price ?? "20000")}${attr("data-max", spec.max === undefined ? String(i % 7) : spec.max)}` +
    `${spec.extra ?? ""}><td>x</td></tr>`
  );
}

/** A complete portal page with N generated rows (ids 1000.., qty i % 7). */
export function portalPage(rows: string[] | number, opts: { truncate?: boolean; loginForm?: boolean } = {}): string {
  const body = typeof rows === "number" ? Array.from({ length: rows }, (_, i) => row({}, i)) : rows;
  const html =
    `<!DOCTYPE html><html><head><title>Portal Mayorista</title></head><body>` +
    (opts.loginForm ? `<input name="ec_may_pass">` : "") +
    `<table><tbody>${body.join("\n")}</tbody></table></body></html>`;
  return opts.truncate ? html.slice(0, Math.floor(html.length * 0.6)) : html;
}
