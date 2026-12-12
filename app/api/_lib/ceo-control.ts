import { sendChannelMessage } from './channels';
import { addHours, logMessage, updateContact, type Channel } from './crm';
import { approveDispatch } from './dispatch';
import { type CronJob } from './ceo-policy';
import { createCodeChangeIssue, runCronJob } from './ceo-exec';
import { escapeTelegramHtml, getSupabaseAdmin, sendTelegramMessage } from './integrations';
import { isSystemAutomationPaused } from './automation-control';

export type Mode = 'live' | 'shadow';

export async function getSetting(key: string, fallback = ''): Promise<string> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return fallback;
  const { data } = await supabase.from('ceo_settings').select('value').eq('key', key).maybeSingle();
  return data?.value ?? fallback;
}

export async function setSetting(key: string, value: string) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { error: 'Supabase is not configured' };
  const { error } = await supabase.from('ceo_settings').upsert({ key, value, updated_at: new Date().toISOString() });
  return { error: error?.message || null };
}

// Shadow mode: the AI drafts replies but only the CEO sees them (dry-run before a vacation).
export async function isShadowMode() {
  return (await getSetting('shadow_mode', process.env.SHADOW_MODE === '1' ? 'on' : 'off')) === 'on';
}

export async function isVacationMode() {
  return (await getSetting('vacation_mode', 'off')) === 'on';
}

// Peso amount above which the AI must ask the CEO instead of deciding alone.
export async function autonomyLimitPhp() {
  const raw = Number(await getSetting('autonomy_limit_php', '5000'));
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000;
}

export type ApprovalAction =
  | { type: 'resume_ai'; contactId: string }
  | { type: 'send_reply'; contactId: string; channel: Channel; externalId: string; pageId?: string; images?: string[]; text: string; quoted?: boolean; followUp?: boolean }
  | { type: 'create_order'; clientName: string; projectName: string | null; quantity: number | null; totalAmount: number; contactPhone: string | null; deliveryAddress: string | null; targetStage: string }
  | { type: 'update_order_stage'; orderId: string; orderNumber: string; expectedStage: string; targetStage: string; note: string }
  | { type: 'retry_dispatch'; dispatchId: string }
  | { type: 'run_cron'; job: CronJob }
  | { type: 'code_change'; title: string; body: string }
  | { type: 'send_quote_email'; quoteNumber: string; to: string }
  | { type: 'publish_content_rows'; rowIds: string[] }
  | { type: 'note' };

export async function notifyApproval(id: string): Promise<boolean> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return false;
  const { data, error } = await supabase
    .from('approvals')
    .select('id, kind, summary, status, notification_sent_at')
    .eq('id', id)
    .maybeSingle();
  if (error || !data || data.status !== 'PENDING') {
    if (error) console.error(`Approval ${id} notification lookup failed:`, error.message);
    return false;
  }
  if (data.notification_sent_at) return true;
  const sent = await sendTelegramMessage(`<b>APPROVAL NEEDED (${escapeTelegramHtml(data.kind)})</b>\n${escapeTelegramHtml(data.summary.slice(0, 900))}`, {
    inline_keyboard: [[{ text: 'Approve', callback_data: `appr:yes:${id}` }, { text: 'Reject', callback_data: `appr:no:${id}` }]],
  });
  if (!sent) return false;
  const { error: updateError } = await supabase
    .from('approvals')
    .update({ notification_sent_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'PENDING')
    .is('notification_sent_at', null);
  if (updateError) {
    console.error(`Approval ${id} notification sent but its delivery marker failed:`, updateError.message);
    return false;
  }
  return true;
}

export async function createApproval(input: {
  kind: string;
  summary: string;
  action: ApprovalAction;
  amount?: number;
  idempotencyKey?: string;
  notify?: boolean;
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { id: null, error: 'Supabase is not configured', status: null };
  const { data, error } = await supabase
    .from('approvals')
    .insert({
      kind: input.kind,
      summary: input.summary.slice(0, 1500),
      payload: input.action,
      amount: input.amount ?? null,
      ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
    })
    .select('id, status')
    .maybeSingle();

  const created = Boolean(data);
  let approvalId = data?.id as string | undefined;
  let status = data?.status as string | undefined;
  if (error?.code === '23505' && input.idempotencyKey) {
    const existing = await supabase
      .from('approvals')
      .select('id, status')
      .eq('idempotency_key', input.idempotencyKey)
      .maybeSingle();
    if (existing.error || !existing.data) {
      return { id: null, error: existing.error?.message || 'Existing approval could not be loaded', status: null };
    }
    approvalId = existing.data.id;
    status = existing.data.status;
  } else if (error || !data) {
    return { id: null, error: error?.message || 'Approval insert failed', status: null };
  }

  if (!approvalId || !status) return { id: null, error: 'Approval insert returned no row', status: null };
  if (created && input.notify !== false && status === 'PENDING' && !(await notifyApproval(approvalId))) {
    console.error(`Approval ${approvalId} was saved but its Telegram notification failed.`);
    return { id: approvalId, error: 'Approval saved, but Telegram notification failed', status };
  }
  if (!created && input.notify !== false && status === 'PENDING' && !(await notifyApproval(approvalId))) {
    return { id: approvalId, error: 'Approval exists, but Telegram notification could not be confirmed', status };
  }
  return { id: approvalId, error: null, status };
}

// Atomically claims a PENDING approval, then runs its action. Returns a short result for Telegram.
export async function resolveApproval(id: string, approve: boolean): Promise<string> {
  if (approve && isSystemAutomationPaused()) return 'System automation is paused; the approval was not changed.';
  const supabase = getSupabaseAdmin();
  if (!supabase) return 'Database not configured.';
  const { data } = await supabase
    .from('approvals')
    .update({ status: approve ? 'APPROVED' : 'REJECTED', decided_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'PENDING')
    .select('kind, payload')
    .maybeSingle();
  if (!data) return 'Already handled or not found.';

  const action = data.payload as ApprovalAction;
  if (action.type === 'publish_content_rows') {
    const { data: updated, error } = await supabase
      .from('content_calendar')
      .update({ status: approve ? 'READY' : 'SKIPPED', error: approve ? null : 'declined by CEO' })
      .in('id', action.rowIds)
      .eq('approval_id', id)
      .eq('status', 'AWAITING_APPROVAL')
      .select('id');
    if (error || updated?.length !== action.rowIds.length) {
      return `${approve ? 'Approval saved' : 'Rejection saved'}, but the linked content rows could not all be updated.`;
    }
    return approve
      ? `Approved. ${updated.length} social post(s) may publish at their scheduled time.`
      : `Rejected. ${updated.length} social post(s) will not publish.`;
  }
  if (!approve) return `Rejected (${data.kind}).`;

  if (action.type === 'resume_ai') {
    await updateContact(action.contactId, { ai_paused: false });
    return 'Approved. AI resumed on that contact.';
  }
  if (action.type === 'send_reply') {
    const result = await sendChannelMessage(action.channel, action.externalId, action.text, {
      ...(action.pageId ? { pageId: action.pageId } : {}),
      ...(action.images?.length ? { images: action.images } : {}),
    });
    await logMessage({ contactId: action.contactId, channel: action.channel, direction: 'out', sender: 'human', content: action.text, status: result.ok ? 'sent' : 'failed' });
    if (result.ok) {
      await updateContact(action.contactId, {
        last_outbound_at: new Date().toISOString(),
        next_followup_at: action.followUp === false ? null : addHours(3),
        ...(action.quoted ? { stage: 'quoted' } : {}),
      });
    }
    return result.ok ? 'Approved and sent to the customer.' : `Approved, but sending failed: ${result.reason}`;
  }
  if (action.type === 'retry_dispatch') {
    const result = await approveDispatch(action.dispatchId);
    return result.ok ? `Approved. Dispatch re-booked: ${result.message}` : `Approved, but re-booking failed: ${result.message}`;
  }
  if (action.type === 'create_order') {
    const { createOrder, confirmDeposit, advanceOrder } = await import('./order-lifecycle');
    const { DEFAULT_ORDER_STAGE, DEPOSIT_RECEIVED } = await import('./order-stages');
    const created = await createOrder({
      clientName: action.clientName,
      projectName: action.projectName,
      quantity: action.quantity,
      totalAmount: action.totalAmount,
      contactPhone: action.contactPhone,
      deliveryAddress: action.deliveryAddress,
    });
    if (!created.order) return `Approved, but the order could not be created: ${created.error}`;
    if (action.targetStage !== DEFAULT_ORDER_STAGE) {
      const moved = action.targetStage === DEPOSIT_RECEIVED
        ? await confirmDeposit(created.order.id, null)
        : await advanceOrder(created.order.id, action.targetStage, 'Approved via CEO Telegram');
      if (!moved.ok) {
        return `Order ${created.order.order_number} was created at ${created.order.stage}; requested stage ${action.targetStage} was not applied: ${moved.error}`;
      }
    }
    return `Approved. Created ${created.order.order_number} for ${created.order.client_name || created.order.project_name}.`;
  }
  if (action.type === 'update_order_stage') {
    const supabase = getSupabaseAdmin();
    const { data: current, error } = supabase
      ? await supabase.from('orders').select('stage').eq('id', action.orderId).maybeSingle()
      : { data: null, error: null };
    if (error || !current) return `Approved, but ${action.orderNumber} could not be reloaded.`;
    if (current.stage !== action.expectedStage) {
      return `Order ${action.orderNumber} changed from ${action.expectedStage} to ${current.stage}; stage update was not applied.`;
    }
    const { advanceOrder, confirmDeposit } = await import('./order-lifecycle');
    const { DEPOSIT_RECEIVED } = await import('./order-stages');
    const moved = action.targetStage === DEPOSIT_RECEIVED
      ? await confirmDeposit(action.orderId, null)
      : await advanceOrder(action.orderId, action.targetStage, action.note, 'CEO approval');
    return moved.ok
      ? `Approved. ${action.orderNumber} moved to ${moved.stage}.`
      : `Approved, but ${action.orderNumber} could not be moved: ${moved.error}`;
  }
  if (action.type === 'run_cron') {
    const result = await runCronJob(action.job);
    return result.ok ? `Approved. ${action.job} ran (HTTP ${result.status}).` : `Approved, but ${action.job} failed: ${result.body}`;
  }
  if (action.type === 'code_change') {
    const result = await createCodeChangeIssue(action.title, action.body);
    return result.ok ? `Approved. Code-change request opened: ${result.url}. A PR will follow; CI runs and you merge.` : `Approved, but could not open the request: ${result.reason}`;
  }
  if (action.type === 'send_quote_email') {
    const { loadQuoteRow, renderStoredQuotePdf, sendQuoteEmail } = await import('./quote-dispatch.ts');
    const supabase = getSupabaseAdmin();
    const row = supabase ? await loadQuoteRow(supabase, action.quoteNumber) : null;
    if (!row) return `Approved, but quote ${action.quoteNumber} was not found.`;
    const result = await sendQuoteEmail(action.to, action.quoteNumber, row.customer_name, await renderStoredQuotePdf(row));
    return result.ok ? `Approved. Quotation ${action.quoteNumber} emailed.` : `Approved, but emailing failed: ${result.reason}`;
  }
  return `Approved (${data.kind}).`;
}

export async function expireOldApprovals(hours = 48) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;
  const { data } = await supabase.from('approvals').update({ status: 'EXPIRED', decided_at: new Date().toISOString() }).eq('status', 'PENDING').lt('created_at', new Date(Date.now() - hours * 3600 * 1000).toISOString()).select('id');
  return data?.length || 0;
}
