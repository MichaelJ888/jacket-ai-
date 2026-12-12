import { NextResponse } from 'next/server';
import { z } from 'zod';
import { saveFormalQuote, listQuotesByClientToken, isFormalToken } from '../_lib/formal-quote-store.ts';
import { getSupabaseAdmin } from '../_lib/integrations';
import { rateLimitResponse } from '../_lib/rate-limit';
import { buildPublicQuote, PublicQuoteError } from '../_lib/public-quote.ts';
import { loadPricelist } from '../_lib/pricelist.ts';
import { queueQuoteEmail } from '../_lib/quote-dispatch.ts';
import { FABRIC_SPECS, fabricsByWaterResistance, fabricsByBreathability, recommendFabricsForUse } from '../_lib/fabric-specs';

export const dynamic = 'force-dynamic';
const publicQuoteBodySchema = z.record(z.string(), z.unknown());

// Public unified quotation: prices from the official pricelist only, saves a numbered formal quote.
export async function POST(req: Request) {
  const limited = await rateLimitResponse(req, 'public-quote', 10, 60);
  if (limited) return limited;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsedBody = publicQuoteBodySchema.safeParse(rawBody);
  if (!parsedBody.success) return NextResponse.json({ error: 'Quote request must be a JSON object' }, { status: 400 });

  let result: ReturnType<typeof buildPublicQuote>;
  try {
    result = buildPublicQuote(parsedBody.data, await loadPricelist());
  } catch (error) {
    if (error instanceof PublicQuoteError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: 'Invalid quote input' }, { status: 400 });
  }
  if (result.kind === 'sales') return NextResponse.json({ ok: false, requiresSalesQuote: true, message: result.message }, { status: 422 });

  const supabase = getSupabaseAdmin();
  if (!supabase) return NextResponse.json({ error: 'Database unavailable' }, { status: 503 });

  const { request, quote } = result;
  try {
    const saved = await saveFormalQuote(supabase, {
      customerName: request.customerName,
      customerContact: request.customerContact,
      productName: request.productName,
      quote,
      inputs: { ...request, source: 'quote-web' },
      channel: 'quote-web',
    });
    // Best effort: a failed queue must never fail the customer's quote. The email itself waits for CEO approval.
    const dispatch = await queueQuoteEmail(saved.quoteNumber).catch((error) => ({ queued: false, reason: error instanceof Error ? error.message : 'failed' }));
    return NextResponse.json({
      ok: true,
      quoteNumber: saved.quoteNumber,
      accessToken: saved.accessToken,
      clientToken: saved.clientToken,
      createdAt: saved.createdAt,
      quote,
      emailDispatch: dispatch.queued ? 'pending-approval' : 'not-queued',
    });
  } catch (error) {
    console.error('Public quote save failed:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Could not save your quote. Please try again.' }, { status: 500 });
  }
}

// Returning client: every quote issued to this client token, newest first.
// Also supports fabric-specs queries for Wave 2 fabric selector, and pricelist catalog.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const client = url.searchParams.get('client') || '';
  const pricelist = url.searchParams.get('pricelist');
  const fabricName = url.searchParams.get('fabric');
  const water = url.searchParams.get('water');
  const breathe = url.searchParams.get('breathe');
  const useCase = url.searchParams.get('use');

  // Pricelist catalog endpoint (consolidated from /api/quote/pricelist)
  if (pricelist) {
    try {
      const catalog = await loadPricelist();
      const categories = catalog.categories.filter((c) => c.active).map(({ key, label, tiers }) => ({ key, label, tiers }));
      return NextResponse.json({ ok: true, categories }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'Failed to load pricelist' }, { status: 500 });
    }
  }

  // Fabric specs endpoint
  if (fabricName || water || breathe || useCase) {
    try {
      let results: unknown = null;
      if (fabricName) {
        results = FABRIC_SPECS[fabricName] || null;
        if (!results) return NextResponse.json({ ok: false, error: `Fabric "${fabricName}" not found` }, { status: 404 });
      } else if (water === 'high' || water === 'medium' || water === 'low') {
        results = fabricsByWaterResistance(water as 'high' | 'medium' | 'low');
      } else if (breathe === 'high' || breathe === 'medium' || breathe === 'low') {
        results = fabricsByBreathability(breathe as 'high' | 'medium' | 'low');
      } else if (useCase) {
        results = recommendFabricsForUse(useCase);
      } else {
        results = FABRIC_SPECS;
      }
      return NextResponse.json({ ok: true, fabrics: results });
    } catch (error) {
      return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
    }
  }

  // Client quote history endpoint
  if (!isFormalToken(client)) return NextResponse.json({ error: 'Invalid client link' }, { status: 400 });
  const supabase = getSupabaseAdmin();
  if (!supabase) return NextResponse.json({ error: 'Database unavailable' }, { status: 503 });
  try {
    const quotes = await listQuotesByClientToken(supabase, client);
    return NextResponse.json({ ok: true, quotes });
  } catch {
    return NextResponse.json({ error: 'Lookup failed' }, { status: 500 });
  }
}
