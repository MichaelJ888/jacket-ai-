import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export type AutomationRunStatus = 'running' | 'succeeded' | 'failed' | 'pending_approval';

export type AutomationRunClaim =
  | { claimed: true; runId: string; status: 'running' }
  | { claimed: false; runId: string; status: AutomationRunStatus };

function hashIdempotencyKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function claimAutomationRun(
  supabase: SupabaseClient,
  operation: string,
  idempotencyKey: string,
): Promise<AutomationRunClaim> {
  const keyHash = hashIdempotencyKey(idempotencyKey);
  const { data: inserted, error: insertError } = await supabase
    .from('automation_runs')
    .insert({ operation, idempotency_key: keyHash, status: 'running' })
    .select('id, status')
    .maybeSingle();

  if (!insertError && inserted) {
    return { claimed: true, runId: inserted.id, status: 'running' };
  }

  if (insertError?.code !== '23505') {
    throw new Error(insertError?.message || 'Could not claim automation run');
  }

  const { data: existing, error: lookupError } = await supabase
    .from('automation_runs')
    .select('id, status')
    .eq('idempotency_key', keyHash)
    .maybeSingle();
  if (lookupError || !existing) {
    throw new Error(lookupError?.message || 'Could not load existing automation run');
  }

  const statuses: AutomationRunStatus[] = ['running', 'succeeded', 'failed', 'pending_approval'];
  if (!statuses.includes(existing.status as AutomationRunStatus)) {
    throw new Error('Automation run has an unsupported status');
  }

  return {
    claimed: false,
    runId: existing.id,
    status: existing.status as AutomationRunStatus,
  };
}

export async function finishAutomationRun(
  supabase: SupabaseClient,
  runId: string,
  status: Exclude<AutomationRunStatus, 'running'>,
  errorMessage?: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('automation_runs')
    .update({
      status,
      error_message: errorMessage?.slice(0, 1000) ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', runId)
    .eq('status', 'running')
    .select('id')
    .maybeSingle();

  if (error || !data) {
    throw new Error(error?.message || `Automation run ${runId} was not in running state`);
  }
}
