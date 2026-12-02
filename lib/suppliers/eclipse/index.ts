import type { SupplierCatalogSource } from "../types";
import type { SupplierCredentials } from "../env";
import { createEclipseFetcher } from "./fetcher";
import { ECLIPSE_PARSER_VERSION, parseEclipseCatalog } from "./parser";

/** suppliers.code of Eclipse Perfumes Costa Rica. */
export const ECLIPSE_SUPPLIER_CODE = "eclipse";

/**
 * Eclipse as a SupplierCatalogSource. Replacing how Eclipse is reached (a feed,
 * an API, another portal layout) means a new fetcher/parser pair here and
 * nothing else: validation, the sync service and the database contract are
 * shared by every supplier.
 */
export function createEclipseSource(opts: {
  credentials: SupplierCredentials | null;
  userAgent: string;
  fetchImpl?: typeof fetch;
  /** Per-request timeout; a checkout-started sync uses a short one. */
  timeoutMs?: number;
}): SupplierCatalogSource {
  const fetcher = createEclipseFetcher(opts);
  return {
    code: ECLIPSE_SUPPLIER_CODE,
    parserVersion: ECLIPSE_PARSER_VERSION,
    fetchCatalog: fetcher.fetchCatalog,
    parseCatalog: parseEclipseCatalog,
  };
}
