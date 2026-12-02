import { NextResponse, type NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { resolveCartAvailability } from "@/lib/cart/availability";

/**
 * POST /api/cart/validate
 *   { items: [{ variant_id, quantity }] }  ->  { lines: [{ variant_id, available, supplier_units, status }] }
 *
 * Advisory revalidation for the cart page and the checkout (see
 * lib/cart/availability.ts). Public like the catalog itself: it reads only
 * what the storefront may read (RLS client + get_supplier_offers), returns
 * only counts, and changes nothing. place_order remains the authority.
 */

export const dynamic = "force-dynamic";

const schema = z.object({
  items: z
    .array(
      z.object({
        variant_id: z.string().uuid(),
        quantity: z.number().int().min(1).max(999),
      })
    )
    .max(50),
});

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "validation_failed" }, { status: 400 });
  }

  try {
    const client = (await createClient()) as unknown as SupabaseClient;
    const lines = await resolveCartAvailability(client, parsed.data.items);
    return NextResponse.json({ lines }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    console.error("[cart/validate] failed", { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
}
