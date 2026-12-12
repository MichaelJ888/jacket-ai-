import { NextResponse } from 'next/server';
import { z } from 'zod';

import { isCronAuthorized } from '../../_lib/auth';
import { recordHeartbeat } from '../../_lib/ceo-finance';
import { isSystemAutomationPaused } from '../../_lib/automation-control';
import { claimAutomationRun, finishAutomationRun, type AutomationRunStatus } from '../../_lib/automation-runs';
import { createMetaPublishingPreflight, runContentPipeline, requeueCredentialBlocked } from '../../_lib/content';
import { getSupabaseAdmin } from '../../_lib/integrations';
import { publisherHeartbeatStatus } from '../../_lib/publisher-status-logic.ts';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const idempotencyKeySchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);

export async function GET(request: Request) {
  if (!isCronAuthorized(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const supabase = getSupabaseAdmin();
  if (!supabase) return NextResponse.json({ error: 'Database unavailable' }, { status: 503 });

  const suppliedKey = request.headers.get('idempotency-key');
  const parsedKey = suppliedKey === null
    ? null
    : idempotencyKeySchema.safeParse(suppliedKey);
  if (parsedKey && !parsedKey.success) {
    return NextResponse.json({ error: 'Invalid Idempotency-Key header' }, { status: 400 });
  }
  const idempotencyKey = parsedKey?.data
    || `content-publisher:${new Date().toISOString().slice(0, 16)}`;

  let runId: string | null = null;
  try {
    const claim = await claimAutomationRun(supabase, 'content-publisher', idempotencyKey);
    runId = claim.runId;
    if (!claim.claimed) {
      const statusCode = claim.status === 'succeeded' ? 200
        : claim.status === 'pending_approval' ? 202
          : claim.status === 'failed' ? 503
            : 409;
      return NextResponse.json({
        success: claim.status === 'succeeded',
        runId,
        status: claim.status,
        replayed: true,
      }, { status: statusCode });
    }

    if (isSystemAutomationPaused()) {
      await finishAutomationRun(supabase, runId, 'pending_approval', 'SYSTEM_AUTOMATION_PAUSED is enabled');
      return NextResponse.json({
        success: false,
        runId,
        status: 'pending_approval',
        error: 'System automation is paused',
      }, { status: 423 });
    }

    const validateMeta = createMetaPublishingPreflight();
    const requeued = await requeueCredentialBlocked(validateMeta);
    const summary = await runContentPipeline(new URL(request.url).origin, validateMeta);
    const failed = 'error' in summary;
    const runStatus: Exclude<AutomationRunStatus, 'running'> = failed
      ? 'failed'
      : (summary.pendingApproval || 0) > 0
        ? 'pending_approval'
        : summary.failed > 0
          ? 'failed'
          : 'succeeded';
    await finishAutomationRun(
      supabase,
      runId,
      runStatus,
      failed ? summary.error : summary.failed > 0 ? `${summary.failed} content item(s) failed` : undefined,
    );
    await recordHeartbeat('content-publisher', failed ? 'error' : publisherHeartbeatStatus(summary), { ...summary, requeued });
    return NextResponse.json({ success: !failed, runId, status: runStatus, requeued, ...summary }, {
      status: failed ? 503 : runStatus === 'pending_approval' ? 202 : 200,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: 'automation.run.failed', runId: runId || null, error_message: errorMessage }));
    if (runId) {
      try {
        await finishAutomationRun(supabase, runId, 'failed', errorMessage);
      } catch (recordError) {
        console.error(JSON.stringify({
          event: 'automation.run.failure_record_failed',
          runId,
          error_message: recordError instanceof Error ? recordError.message : String(recordError),
        }));
      }
    }
    await recordHeartbeat('content-publisher', 'error', { error: 'pipeline unavailable' });
    return NextResponse.json({ success: false, runId, error: 'Content pipeline unavailable' }, { status: 503 });
  }
}
