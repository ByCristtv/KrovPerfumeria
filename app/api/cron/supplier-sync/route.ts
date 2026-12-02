import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getCronSecret } from "@/lib/suppliers/env";
import { runEclipseSync } from "@/lib/suppliers/server";

/**
 * Scheduler entry point for the supplier inventory sync.
 *
 *   Authorization: Bearer <SUPPLIER_SYNC_CRON_SECRET>
 *
 * Meant to be called by Supabase pg_cron + pg_net (or Vercel Cron) every few
 * minutes; the CADENCE is decided by the database (suppliers.
 * sync_interval_minutes, default 30), so calling it more often than that only
 * yields "not_due". Concurrent calls are safe: the database lease admits one
 * run at a time.
 *
 * Nothing runs unless ALL of these are true: the bearer secret matches (>= 32
 * chars, compared in constant time); SUPPLIER_SYNC_LIVE_FETCH=true on this
 * deployment and it is not a Preview; the supplier row has is_enabled and
 * sync_enabled; the sync is not paused. Without a configured secret the route
 * answers 503 to everyone - there is no unauthenticated mode.
 *
 * The response carries the run status and reason only, never catalog data.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(request: NextRequest, secret: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function handle(request: NextRequest): Promise<NextResponse> {
  const secret = getCronSecret();
  if (!secret) {
    return NextResponse.json({ error: "supplier_sync_not_configured" }, { status: 503 });
  }
  if (!authorized(request, secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const outcome = await runEclipseSync("cron", null);
  const body =
    outcome.status === "skipped"
      ? { status: outcome.status, reason: outcome.reason }
      : { status: outcome.status, run_id: outcome.runId, reason: outcome.reason ?? null };
  return NextResponse.json(body, { status: 200, headers: { "cache-control": "no-store" } });
}

export async function GET(request: NextRequest) {
  return handle(request);
}

export async function POST(request: NextRequest) {
  return handle(request);
}
