import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { experimental_startVideo, generateText } from 'ai';
import { z } from 'zod';

import { publicBaseUrl } from './channels';
import { AI_GATEWAY_BILLING_MESSAGE, isAiGatewayBillingFailure, logAiGatewayBilling } from './ai-gateway';
import { GRAPH, graphGet, graphPost } from './meta-graph';
import { fetchVideoBytes, uploadFacebookVideo } from './meta-video-ads';
import {
  createMediaAdGeneration,
  escapeTelegramHtml,
  getMediaAdGeneration,
  getMediaAdVideoUrl,
  getSupabaseAdmin,
  sendTelegramMessage,
} from './integrations';
import { createApproval, notifyApproval } from './ceo-control';
import { isSystemAutomationPaused } from './automation-control';
import { getPageToken } from './meta-pages';
import { checkMetaPublishing, metaPublishFailure, type MetaPlatform } from './meta-publishing';
import { recordMetaPublishingHealth } from './meta-publishing-alerts';
import { isMetaImageRejection, resolveMetaImage } from './meta-media';
import { getTikTokAccessToken } from './tiktok-oauth';
import type { MetaImagePlatform } from './meta-media-rules';
import { seoHashtags } from './coo-seo.ts';
import { SAMPLE_JACKET_IMAGES } from './mjic-prompt';
import {
  DAY_MS,
  MediaProcessingPending,
  POSTING_SLOTS_UTC,
  maxPostsPerDay,
  quotaKey,
  selectWithinQuota,
  withContactFooter,
} from './content-policy';
import { generateCommercialAd, getNextCategory, type ProductCategory } from './mjic-commercial-engine';

const google = createGoogleGenerativeAI({ apiKey: process.env.GEMINI_API_KEY || '' });
const VIDEO_MODEL = 'google/veo-3.1-fast-generate-001';
type Platform = 'facebook' | 'instagram' | 'youtube' | 'tiktok';
// 'mjic' = Michael Jeffrey International Corporation Page; 'cgv' = CGVenezuela Enterprises Page (env-bound).
export type PageKey = 'mjic' | 'cgv';
const MISSED_SLOT_MS = 36 * 3600 * 1000;

type CalendarRow = {
  id: string;
  platform: Platform;
  page_key: PageKey | null;
  media_type: 'video' | 'image' | 'text';
  caption: string;
  hashtags: string[];
  video_prompt: string | null;
  media_generation_id: string | null;
  media_url: string | null;
  scheduled_at: string;
  status: string;
  attempts: number;
  approval_id: string | null;
};

type ContentApprovalRow = Pick<CalendarRow, 'id' | 'platform' | 'scheduled_at' | 'caption'>;

type IdeaPost = { theme: string; caption: string; hashtags: string[]; video: boolean; videoPrompt: string };

// Slot times are UTC; `daysFromToday` counts from today's UTC date.
function utcSlot(daysFromToday: number, hourUtc: number, minuteUtc = 0) {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysFromToday, hourUtc, minuteUtc, 0));
}

const VIDEO_BUCKET = 'mjic-video-ads';

// DISABLED: Bucket fallback functions are no longer used. All video slots must trigger live Replicate generation.
// @deprecated Use live Replicate AI video generation instead.
// async function listBucketVideoUrls(supabase: NonNullable<ReturnType<typeof getSupabaseAdmin>>): Promise<string[]> {
//   const storage = supabase.storage.from(VIDEO_BUCKET);
//   const { data, error } = await storage.list('', { limit: 200, sortBy: { column: 'name', order: 'asc' } });
//   if (error) {
//     console.error('listing mjic-video-ads failed:', error.message);
//     return [];
//   }
//   return (data || []).filter((file) => file.name.toLowerCase().endsWith('.mp4')).map((file) => storage.getPublicUrl(file.name).data.publicUrl);
// }

// DISABLED: Bucket fallback rotation is no longer used. All video slots must trigger live Replicate generation.
// @deprecated Use live Replicate AI video generation instead.
// function leastUsedVideo(videoUrls: string[], useCount: Map<string, number>): string | null {
//   let best: string | null = null;
//   let bestCount = Infinity;
//   for (const url of videoUrls) {
//     const count = useCount.get(url) || 0;
//     if (count < bestCount) {
//       best = url;
//       bestCount = count;
//     }
//   }
//   return best;
// }

const CONTENT_SYSTEM_PROMPT = "You are MJIC's B2B social media manager, a Philippine direct manufacturer (25+ years) of custom corporate jackets, uniforms and embroidery. Write concise, high-converting Taglish procurement copy for HR, school, sports-team, and company buyers: lead with a real product/use case, explain one practical benefit, and close with a clear quotation CTA. Naturally use a relevant phrase such as custom jackets Philippines or corporate uniforms when it fits. Use only confirmed facts; NEVER invent prices, discounts, certifications, lead times, guarantees, or delivery promises. Never mention being an AI. Corporate hotlines (Smart 0920 695 91 67, Globe 0997 411 45 94, Viber/Telegram 0929 227 17 61) are appended automatically; do not write phone numbers yourself.";

// Creates `days` of calendar rows: rotating commercial categories with OpenRouter SEO captions and Replicate video prompts.
export async function planContent(days = 7) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { created: 0, error: 'Supabase is not configured' };

  const last = await supabase.from('content_calendar').select('scheduled_at').order('scheduled_at', { ascending: false }).limit(1).maybeSingle();
  const startOffset = last.data ? Math.max(1, Math.ceil((new Date(last.data.scheduled_at).getTime() - Date.now()) / 86400000) + 1) : 1;

  const slotCount = POSTING_SLOTS_UTC.length;

  let lastCategory: ProductCategory | undefined;
  
  const rows: Array<Record<string, unknown>> = [];
  for (let day = 0; day < days; day += 1) {
    for (let slotIndex = 0; slotIndex < slotCount; slotIndex += 1) {
      const slot = POSTING_SLOTS_UTC[slotIndex];

      // Rotate through product categories.
      const category = getNextCategory(lastCategory);
      lastCategory = category;

      // Generate commercial ad with OpenRouter SEO caption and Replicate video prompt.
      let ad;
      try {
        ad = await generateCommercialAd({ category, slotKind: slot.kind });
      } catch (error) {
        console.error('Commercial ad generation failed:', error);
        // Fallback to simple caption + hashtags.
        ad = {
          caption: `Custom apparel for ${category.replace(/-/g, ' ')}. Direct factory pricing, fast turnaround. Request your free mock-up today!`,
          hashtags: ['#MJIC', '#CustomApparel'],
          videoPrompt: null,
          keywordPhrase: 'Direct Custom Apparel Manufacturer',
        };
      }

      // For video slots, force AWAITING_VIDEO status to trigger live Replicate generation.
      // For image slots, use static gallery image.
      const scheduledAt = utcSlot(startOffset + day, slot.hour, slot.minute).toISOString();

      if (slot.kind === 'video') {
        // All video slots are queued for live Replicate AI generation; no bucket fallback.
        for (const platform of ['facebook', 'instagram'] as Platform[]) {
          rows.push({
            platform,
            media_type: 'video',
            caption: ad.caption,
            hashtags: ad.hashtags,
            video_prompt: ad.videoPrompt,
            media_url: null,
            scheduled_at: scheduledAt,
            status: 'AWAITING_VIDEO',
          });
        }
      } else {
        // Image slots use static gallery images.
        const imageUrl = `${publicBaseUrl()}${SAMPLE_JACKET_IMAGES[(startOffset * slotCount + day * slotIndex) % SAMPLE_JACKET_IMAGES.length]}`;
        for (const platform of ['facebook', 'instagram'] as Platform[]) {
          rows.push({
            platform,
            media_type: 'image',
            caption: ad.caption,
            hashtags: ad.hashtags,
            video_prompt: null,
            media_url: imageUrl,
            scheduled_at: scheduledAt,
            status: 'AWAITING_APPROVAL',
          });
        }
      }
    }
  }

  if (!rows.length) return { created: 0, error: null };
  const { data: inserted, error } = await supabase
    .from('content_calendar')
    .insert(rows)
    .select('id, platform, scheduled_at, caption, status, approval_id');
  if (error || !inserted) return { created: 0, error: error?.message || 'Content calendar insert returned no rows' };

  const approvalGroups = new Map<string, typeof inserted>();
  for (const row of inserted) {
    if (row.status !== 'AWAITING_APPROVAL') continue;
    const group = approvalGroups.get(row.scheduled_at) || [];
    group.push(row);
    approvalGroups.set(row.scheduled_at, group);
  }
  for (const group of approvalGroups.values()) {
    try {
      await requestContentApproval(
        supabase,
        group,
        `content-slot:${group.map((row) => row.id).sort().join(':')}`,
      );
    } catch (approvalError) {
      const errorMessage = approvalError instanceof Error ? approvalError.message : String(approvalError);
      console.error(JSON.stringify({ event: 'content.approval.failed', error_message: errorMessage }));
      return { created: inserted.length, error: `Content was queued but approval setup failed: ${errorMessage}` };
    }
  }
  return { created: inserted.length, error: null, pendingApproval: approvalGroups.size };
}

// DISABLED: Fallback to bucket videos is prohibited. All video slots must trigger live Replicate generation.
// This function is kept for reference but should never be called.
async function _fallbackAwaitingVideosToBucket(supabase: NonNullable<ReturnType<typeof getSupabaseAdmin>>): Promise<number> {
  console.warn('FALLBACK DISABLED: All video slots must trigger live Replicate generation. Bucket fallback is prohibited.');
  return 0;
}

// Legacy function (disabled—do not use)
async function fallbackAwaitingVideosToBucket(supabase: NonNullable<ReturnType<typeof getSupabaseAdmin>>): Promise<number> {
  console.warn('FALLBACK DISABLED: Use live Replicate AI video generation instead. Bucket fallback is prohibited.');
  return 0;
}

async function startVideos(limit: number, errors: string[]) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;
  if (!process.env.AI_GATEWAY_API_KEY) {
    errors.push('AI_GATEWAY_API_KEY not configured: cannot start live Replicate video generation.');
    return 0;
  }
  const { data } = await supabase.from('content_calendar').select('id, video_prompt, scheduled_at').eq('status', 'AWAITING_VIDEO').is('media_generation_id', null).lte('scheduled_at', new Date(Date.now() + 3 * 86400000).toISOString()).order('scheduled_at');
  const byPrompt = new Map<string, string[]>();
  for (const row of data || []) {
    if (!row.video_prompt) continue;
    byPrompt.set(row.video_prompt, [...(byPrompt.get(row.video_prompt) || []), row.id]);
  }
  let started = 0;
  for (const [prompt, ids] of byPrompt) {
    if (started >= limit) break;
    try {
      const job = await experimental_startVideo({ model: VIDEO_MODEL, prompt, duration: 8, aspectRatio: '9:16', generateAudio: false });
      const generation = await createMediaAdGeneration({ campaignName: `Auto content ${new Date().toISOString().slice(0, 10)}`, modelId: VIDEO_MODEL, operation: job.operation });
      if (generation.data) {
        await supabase.from('content_calendar').update({ media_generation_id: generation.data.id }).in('id', ids);
        started += 1;
      }
    } catch (error) {
      if (isAiGatewayBillingFailure(error)) {
        logAiGatewayBilling('content.start-videos', error);
        errors.push(AI_GATEWAY_BILLING_MESSAGE);
        errors.push('CRITICAL: Billing failure. No fallback videos. Slots will remain AWAITING_VIDEO until AI Gateway billing is resolved.');
        break;
      }
      console.error('auto video start failed:', error);
      errors.push(error instanceof Error ? error.message.slice(0, 300) : String(error));
    }
  }
  return started;
}

// Polls the existing generate-ad route, which downloads/stores the video and asks the CEO YES/NO on Telegram.
async function advanceVideos(origin: string) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return;
  const { data } = await supabase.from('content_calendar').select('id, media_generation_id, status').in('status', ['AWAITING_VIDEO', 'AWAITING_APPROVAL']).not('media_generation_id', 'is', null);
  const generations = [...new Set((data || []).map((row) => row.media_generation_id as string))];

  for (const generationId of generations) {
    const ids = (data || []).filter((row) => row.media_generation_id === generationId).map((row) => row.id as string);
    const generation = await getMediaAdGeneration(generationId);
    if (generation.error || !generation.data) continue;
    const record = generation.data as { status: string; approval_id: string | null };

    if (record.status !== 'COMPLETED') {
      try {
        const response = await fetch(`${origin}/api/media/generate-ad?generationId=${generationId}`, { headers: { Authorization: `Bearer ${process.env.CRON_SECRET || ''}` }, signal: AbortSignal.timeout(50000) });
        const body = (await response.json().catch(() => ({}))) as { status?: string };
        if (body.status === 'failed') await supabase.from('content_calendar').update({ status: 'FAILED', error: 'video generation failed' }).in('id', ids);
        else if (body.status === 'ready') await supabase.from('content_calendar').update({ status: 'AWAITING_APPROVAL' }).in('id', ids).eq('status', 'AWAITING_VIDEO');
      } catch (error) {
        console.error('video poll failed:', error);
      }
      continue;
    }

    const refreshed = (await getMediaAdGeneration(generationId)).data as { approval_id: string | null } | null;
    const approvalId = refreshed?.approval_id || record.approval_id;
    if (!approvalId) {
      await supabase.from('content_calendar').update({ status: 'AWAITING_APPROVAL' }).in('id', ids).eq('status', 'AWAITING_VIDEO');
      continue;
    }
    const approval = await supabase.from('media_ad_approvals').select('status').eq('id', approvalId).maybeSingle();
    if (approval.data?.status === 'APPROVED') await supabase.from('content_calendar').update({ status: 'READY' }).in('id', ids);
    else if (approval.data?.status === 'DECLINED') await supabase.from('content_calendar').update({ status: 'SKIPPED', error: 'declined by CEO' }).in('id', ids);
    else await supabase.from('content_calendar').update({ status: 'AWAITING_APPROVAL' }).in('id', ids).eq('status', 'AWAITING_VIDEO');
  }
}

function fullCaption(row: CalendarRow) {
  return `${withContactFooter(row.caption)}\n\n${seoHashtags(row.hashtags || []).join(' ')}`.trim();
}

class MissingCredentials extends Error {}

export function createMetaPublishingPreflight() {
  const pending = new Map<string, ReturnType<typeof metaAccountFor>>();
  return (platform: MetaPlatform, pageKey: PageKey = 'mjic') => {
    const cacheKey = `${pageKey}:${platform}`;
    let task = pending.get(cacheKey);
    if (!task) {
      // Health alerts track the MJIC Page only; CGVenezuela failures surface through NEEDS_CREDENTIALS rows and the cron summary.
      const recordHealth = (result: Parameters<typeof recordMetaPublishingHealth>[1]) => (pageKey === 'mjic' ? recordMetaPublishingHealth(platform, result) : Promise.resolve());
      task = (async () => {
        let account: Awaited<ReturnType<typeof metaAccountFor>>;
        try {
          account = await metaAccountFor(platform === 'instagram', pageKey);
        } catch (error) {
          const reason = error instanceof MissingCredentials ? error.message : 'Meta account resolution failed. Check saved connections and provider access.';
          await recordHealth({ ok: false, code: 'missing_account', reason });
          throw new MissingCredentials(reason);
        }
        const result = await checkMetaPublishing(account.pageId, account.token, platform);
        await recordHealth(result);
        if (!result.ok) throw new MissingCredentials(result.reason);
        return account;
      })();
      pending.set(cacheKey, task);
    }
    return task;
  };
}

// Resolves a Page + token + (optional) Instagram account. MJIC uses the inbox-bot resolver (DB OAuth token, System User
// discovery, then legacy env). CGVenezuela uses its own env-bound Page ID and Page token, with the DB resolver as fallback.
async function metaAccountFor(needInstagram: boolean, pageKey: PageKey) {
  const cgv = pageKey === 'cgv';
  const pageId = cgv ? process.env.META_CGV_PAGE_ID : process.env.META_PAGE_ID;
  if (!pageId) throw new MissingCredentials(cgv ? 'META_CGV_PAGE_ID (CGVenezuela Enterprises Page ID)' : 'META_PAGE_ID');
  const token = cgv
    ? process.env.META_CGV_PAGE_ACCESS_TOKEN || (await getPageToken(pageId))
    : (await getPageToken(pageId)) || process.env.META_PAGE_ACCESS_TOKEN;
  if (!token) throw new MissingCredentials(cgv ? 'META_CGV_PAGE_ACCESS_TOKEN (CGVenezuela Enterprises Page token)' : 'a Page access token (connect the Page in Admin > Connect Facebook / Instagram)');
  if (!needInstagram) return { pageId, token, igId: null as string | null };
  let igId: string | null | undefined = cgv ? process.env.META_CGV_IG_USER_ID : process.env.META_IG_USER_ID;
  if (!igId) {
    const info = await fetch(`${GRAPH}/${pageId}?fields=instagram_business_account`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) }).then((response) => response.json()).catch(() => ({}));
    igId = (info as { instagram_business_account?: { id?: string } }).instagram_business_account?.id;
  }
  if (!igId) throw new MissingCredentials('an Instagram Business account linked to the Facebook Page');
  return { pageId, token, igId };
}

async function resolveMedia(row: CalendarRow): Promise<{ url: string | null; storagePath: string | null }> {
  // Directly registered videos (Supabase Storage uploads) carry a public media_url and need no generation row.
  if (row.media_url) return { url: row.media_url, storagePath: null };
  if (row.media_type !== 'video') return { url: null, storagePath: null };
  if (!row.media_generation_id) return { url: null, storagePath: null };
  const generation = await getMediaAdGeneration(row.media_generation_id);
  const path = (generation.data as { video_storage_path?: string } | null)?.video_storage_path || null;
  if (!path) return { url: null, storagePath: null };
  const signed = await getMediaAdVideoUrl(path);
  return { url: signed.url, storagePath: path };
}

// Sends a validated image to Meta. If Meta still rejects the image, retries once with a verified fallback banner.
async function postMetaImage(platform: MetaImagePlatform, rawUrl: string | null, send: (url: string) => Promise<Awaited<ReturnType<typeof graphPost>>>) {
  const first = await resolveMetaImage(platform, rawUrl);
  const result = await send(first.url);
  if (result.ok || first.fallback || !isMetaImageRejection(result.reason)) return result;
  const fallback = await resolveMetaImage(platform, null);
  return send(fallback.url);
}

async function requireMetaPostSuccess(platform: MetaPlatform, result: Awaited<ReturnType<typeof graphPost>>) {
  if (result.ok) return;
  const blocked = metaPublishFailure(result.data.error);
  if (blocked) {
    await recordMetaPublishingHealth(platform, blocked);
    throw new MissingCredentials(blocked.reason);
  }
  throw new Error(result.reason);
}

async function publishFacebook(row: CalendarRow, mediaUrl: string | null, validateMeta: ReturnType<typeof createMetaPublishingPreflight>) {
  const { token, pageId } = await validateMeta('facebook', row.page_key || 'mjic');
  const caption = fullCaption(row);
  
  // Fix: Use correct Facebook Graph API endpoint format
  // Photos: POST /{page_id}/photos
  // Videos: POST /{page_id}/videos
  let result;
  if (row.media_type === 'video' && mediaUrl) {
    result = await uploadFacebookVideo({ pageId, token, bytes: await fetchVideoBytes(mediaUrl), description: caption });
  } else if (row.media_type === 'image') {
    result = await postMetaImage('facebook', mediaUrl, (url) => 
      graphPost(`/${pageId}/photos`, { url, caption }, token)
    );
  } else {
    result = await graphPost(`/${pageId}/feed`, { message: caption }, token);
  }
  
  await requireMetaPostSuccess('facebook', result);
  const id = String(result.data.post_id || result.data.id || '');
  return { id, url: id ? `https://www.facebook.com/${id}` : null };
}

async function publishInstagram(row: CalendarRow, mediaUrl: string | null, validateMeta: ReturnType<typeof createMetaPublishingPreflight>) {
  const { token, igId } = await validateMeta('instagram', row.page_key || 'mjic');
  if (row.media_type === 'text') throw new Error('Instagram needs an image or video');
  if (row.media_type === 'video' && !mediaUrl) throw new Error('Instagram needs a video URL');
  const container = row.media_type === 'video'
    ? await graphPost(`/${igId}/media`, { media_type: 'REELS', video_url: mediaUrl, caption: fullCaption(row) }, token)
    : await postMetaImage('instagram', mediaUrl, (url) => graphPost(`/${igId}/media`, { image_url: url, caption: fullCaption(row) }, token));
  await requireMetaPostSuccess('instagram', container);
  const creationId = String(container.data.id);

  // Meta rejects media_publish ("Media ID is not available") until the container is FINISHED, so images are polled too.
  {
    let finished = false;
    for (let attempt = 0; attempt < (row.media_type === 'video' ? 12 : 6) && !finished; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const status = (await graphGet(`/${creationId}?fields=status_code`, token)).data;
      if (status.status_code === 'FINISHED') finished = true;
      if (status.status_code === 'ERROR') throw new Error('Instagram rejected the media');
    }
    if (!finished) throw new MediaProcessingPending('Instagram is still processing the media; will retry');
  }
  const published = await graphPost(`/${igId}/media_publish`, { creation_id: creationId }, token);
  await requireMetaPostSuccess('instagram', published);
  return { id: String(published.data.id), url: null as string | null };
}

async function publishYoutube(row: CalendarRow, storagePath: string | null) {
  const clientId = process.env.YOUTUBE_CLIENT_ID;
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;
  const refreshToken = process.env.YOUTUBE_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) throw new MissingCredentials('YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN');
  if (row.media_type !== 'video' || !storagePath) throw new Error('YouTube needs a video');

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(15000),
  });
  const accessToken = ((await tokenResponse.json()) as { access_token?: string }).access_token;
  if (!accessToken) throw new Error('YouTube token refresh failed');

  const supabase = getSupabaseAdmin();
  const file = await supabase?.storage.from('media-ad-renders').download(storagePath);
  if (!file?.data) throw new Error('Could not read the video from storage');
  const bytes = new Uint8Array(await file.data.arrayBuffer());

  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/mp4' },
    body: JSON.stringify({ snippet: { title: `${row.caption.slice(0, 80)} #Shorts`, description: fullCaption(row), categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } }),
    signal: AbortSignal.timeout(15000),
  });
  const uploadUrl = init.headers.get('location');
  if (!init.ok || !uploadUrl) throw new Error(`YouTube upload init failed (HTTP ${init.status})`);
  const upload = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: bytes as unknown as BodyInit, signal: AbortSignal.timeout(55000) });
  const body = (await upload.json().catch(() => ({}))) as { id?: string };
  if (!upload.ok || !body.id) throw new Error(`YouTube upload failed (HTTP ${upload.status})`);
  return { id: body.id, url: `https://www.youtube.com/shorts/${body.id}` };
}

async function publishTiktok(row: CalendarRow, mediaUrl: string | null) {
  const token = await getTikTokAccessToken();
  if (!token) throw new MissingCredentials('TikTok OAuth connection or TIKTOK_ACCESS_TOKEN (Content Posting API)');
  if (row.media_type !== 'video' || !mediaUrl) throw new Error('TikTok needs a video');
  const response = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({
      post_info: { title: fullCaption(row).slice(0, 2000), privacy_level: process.env.TIKTOK_PRIVACY_LEVEL || 'SELF_ONLY' },
      source_info: { source: 'PULL_FROM_URL', video_url: mediaUrl },
    }),
    signal: AbortSignal.timeout(20000),
  });
  const body = (await response.json().catch(() => ({}))) as { data?: { publish_id?: string }; error?: { code?: string; message?: string } };
  if (!response.ok || (body.error?.code && body.error.code !== 'ok')) throw new Error(body.error?.message || `TikTok HTTP ${response.status}`);
  return { id: body.data?.publish_id || '', url: null as string | null };
}

type PublishSummary = { published: number; failed: number; needsCredentials: string[]; credentialIssues: Record<string, string>; pendingApproval?: number };

async function requestContentApproval(
  supabase: NonNullable<ReturnType<typeof getSupabaseAdmin>>,
  rows: ContentApprovalRow[],
  idempotencyKey: string,
): Promise<void> {
  const rowIds = [...new Set(rows.map((row) => row.id))];
  if (!rowIds.length || rowIds.length > 10) throw new Error('Invalid content approval row set');
  const platforms = [...new Set(rows.map((row) => row.platform))].join(' + ');
  const scheduledAt = rows[0].scheduled_at;
  const summary = `${platforms} post(s) scheduled for ${scheduledAt} UTC. Approve to publish at the scheduled time. Caption: ${rows[0].caption.slice(0, 300)}`;
  const approval = await createApproval({
    kind: 'content-publish',
    summary,
    action: { type: 'publish_content_rows', rowIds },
    idempotencyKey,
    notify: false,
  });
  if (!approval.id) throw new Error(approval.error || 'Could not create content approval');

  const { error: linkError } = await supabase
    .from('content_calendar')
    .update({ status: 'AWAITING_APPROVAL', approval_id: approval.id })
    .in('id', rowIds)
    .in('status', ['READY', 'AWAITING_APPROVAL'])
    .is('approval_id', null);
  if (linkError) throw new Error(`Could not link content approval: ${linkError.message}`);

  const { data: linked, error: lookupError } = await supabase
    .from('content_calendar')
    .select('id, approval_id, status')
    .in('id', rowIds);
  if (lookupError || !linked || linked.length !== rowIds.length || linked.some((row) => row.approval_id !== approval.id)) {
    throw new Error(lookupError?.message || 'Approval was not linked to every content row');
  }

  if (approval.status === 'APPROVED' || approval.status === 'REJECTED') {
    const { error } = await supabase
      .from('content_calendar')
      .update({ status: approval.status === 'APPROVED' ? 'READY' : 'SKIPPED' })
      .in('id', rowIds)
      .eq('approval_id', approval.id)
      .eq('status', 'AWAITING_APPROVAL');
    if (error) throw new Error(`Could not apply saved content approval: ${error.message}`);
    return;
  }

  if (approval.status !== 'PENDING' || !(await notifyApproval(approval.id))) {
    throw new Error('Content is safely held for approval, but Telegram notification failed');
  }
}

async function reconcileContentApprovals(supabase: NonNullable<ReturnType<typeof getSupabaseAdmin>>): Promise<void> {
  const { data: rows, error } = await supabase
    .from('content_calendar')
    .select('id, platform, scheduled_at, caption, approval_id')
    .eq('status', 'AWAITING_APPROVAL')
    .limit(500);
  if (error) throw new Error(`Could not inspect pending content approvals: ${error.message}`);

  const unlinked = new Map<string, ContentApprovalRow[]>();
  const linked = new Map<string, string[]>();
  for (const row of rows || []) {
    if (row.approval_id) {
      const rowIds = linked.get(row.approval_id) || [];
      rowIds.push(row.id);
      linked.set(row.approval_id, rowIds);
      continue;
    }
    const group = unlinked.get(row.scheduled_at) || [];
    group.push(row);
    unlinked.set(row.scheduled_at, group);
  }

  for (const [scheduledAt, group] of unlinked) {
    for (let offset = 0; offset < group.length; offset += 10) {
      const batch = group.slice(offset, offset + 10);
      const key = `content-slot:${batch.map((row) => row.id).sort().join(':')}`;
      await requestContentApproval(supabase, batch, key);
    }
    console.warn(JSON.stringify({
      event: 'content.approval.recovered_unlinked_rows',
      scheduledAt,
      rowCount: group.length,
    }));
  }

  for (const [approvalId, rowIds] of linked) {
    const { data: approval, error: approvalError } = await supabase
      .from('approvals')
      .select('status')
      .eq('id', approvalId)
      .maybeSingle();
    if (approvalError) throw new Error(`Could not inspect approval ${approvalId}: ${approvalError.message}`);
    if (!approval) throw new Error(`Pending content row references missing approval ${approvalId}`);
    const status = approval?.status === 'APPROVED' ? 'READY'
      : approval?.status === 'REJECTED' || approval?.status === 'EXPIRED' ? 'SKIPPED'
        : null;
    if (!status && approval.status !== 'PENDING') {
      throw new Error(`Approval ${approvalId} has unsupported status ${approval.status}`);
    }
    if (!status) {
      if (!(await notifyApproval(approvalId))) {
        throw new Error(`Could not notify the CEO about pending approval ${approvalId}`);
      }
      continue;
    }

    const { error: updateError } = await supabase
      .from('content_calendar')
      .update({ status, error: status === 'SKIPPED' ? 'approval declined or expired' : null })
      .in('id', rowIds)
      .eq('approval_id', approvalId)
      .eq('status', 'AWAITING_APPROVAL');
    if (updateError) throw new Error(`Could not reconcile approval ${approvalId}: ${updateError.message}`);
  }
}

// Successful posts per platform in the rolling 24h window. Returns null when the count cannot be read, so callers fail closed.
// Keyed by page:platform (see quotaKey) so MJIC and CGVenezuela each get their own anti-ban cap.
async function publishedLast24hByPlatform(supabase: NonNullable<ReturnType<typeof getSupabaseAdmin>>): Promise<Record<string, number> | null> {
  const { data, error } = await supabase.from('content_calendar').select('platform, page_key').eq('status', 'PUBLISHED').gte('published_at', new Date(Date.now() - DAY_MS).toISOString());
  if (error) {
    console.error('Content publisher could not count recent posts:', error.message);
    return null;
  }
  const counts: Record<string, number> = {};
  for (const row of data || []) {
    const key = quotaKey(row);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

// Claims one READY row and publishes it. Shared by the slot publisher and approved studio posts.
async function publishCalendarRow(
  supabase: NonNullable<ReturnType<typeof getSupabaseAdmin>>,
  row: CalendarRow,
  validateMeta: ReturnType<typeof createMetaPublishingPreflight>,
  summary: PublishSummary,
  approvedByHuman = false,
) {
  if (isSystemAutomationPaused()) throw new Error('System automation is paused');

  if (!approvedByHuman) {
    if (!row.approval_id) {
      try {
        await requestContentApproval(supabase, [row], `content-row:${row.id}`);
        summary.pendingApproval = (summary.pendingApproval || 0) + 1;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ event: 'content.approval.failed', rowId: row.id, error_message: errorMessage }));
        summary.failed += 1;
      }
      return;
    }

    const { data: approval, error } = await supabase
      .from('approvals')
      .select('status')
      .eq('id', row.approval_id)
      .maybeSingle();
    if (error) {
      console.error(JSON.stringify({ event: 'content.approval.lookup_failed', rowId: row.id, error_message: error.message }));
      summary.failed += 1;
      return;
    }
    if (approval?.status !== 'APPROVED') {
      await supabase
        .from('content_calendar')
        .update({ status: 'AWAITING_APPROVAL' })
        .eq('id', row.id)
        .eq('status', 'READY');
      summary.pendingApproval = (summary.pendingApproval || 0) + 1;
      return;
    }
  }

  // Atomic claim: overlapping publisher runs (slot crons + */45 job) must not post the same row twice.
  const { data: claimed, error: claimError } = await supabase.from('content_calendar').update({ attempts: row.attempts + 1 }).eq('id', row.id).eq('status', 'READY').eq('attempts', row.attempts).select('id');
  if (claimError) {
    console.error(`Content publisher could not claim row ${row.id}:`, claimError.message);
    summary.failed += 1;
    return;
  }
  if (!claimed?.length) return;
  try {
    if (isSystemAutomationPaused()) throw new Error('System automation is paused');
    // Infer category from caption keywords for dynamic image rotation
    let category: 'varsity-jackets' | 'corporate-uniforms' | 'school-uniforms' | 'custom-bags' | 'corporate-giveaways' | 'safety-jackets' = 'corporate-uniforms';
    const captionLower = row.caption.toLowerCase();
    if (captionLower.includes('varsity') || captionLower.includes('sports jacket')) category = 'varsity-jackets';
    else if (captionLower.includes('school') || captionLower.includes('olopsch')) category = 'school-uniforms';
    else if (captionLower.includes('bag') || captionLower.includes('tote')) category = 'custom-bags';
    else if (captionLower.includes('giveaway') || captionLower.includes('mug') || captionLower.includes('lanyard')) category = 'corporate-giveaways';
    else if (captionLower.includes('safety') || captionLower.includes('reflective')) category = 'safety-jackets';

    const media = await resolveMedia(row);
    if (row.media_type === 'video' && !media.url) throw new Error('video file not available yet');
    
    // For Facebook/Instagram images, select a category-matched image for rotation
    let imageUrl = media.url;
    if ((row.platform === 'facebook' || row.platform === 'instagram') && row.media_type === 'image' && !imageUrl) {
      const { selectNextImage, recordImageUsage } = await import('./image-rotation');
      const imageAsset = await selectNextImage(category);
      if (imageAsset) {
        imageUrl = imageAsset.url;
        recordImageUsage(category, imageAsset.filename);
      }
    }

    const result = row.platform === 'facebook' ? await publishFacebook(row, imageUrl, validateMeta)
      : row.platform === 'instagram' ? await publishInstagram(row, imageUrl, validateMeta)
        : row.platform === 'youtube' ? await publishYoutube(row, media.storagePath)
          : await publishTiktok(row, media.url);
    await supabase.from('content_calendar').update({ status: 'PUBLISHED', external_post_id: result.id, post_url: result.url, published_at: new Date().toISOString(), error: null }).eq('id', row.id);
    summary.published += 1;
    void sendTelegramMessage(`<b>${row.media_type === 'video' ? 'VIDEO AD ' : ''}POSTED on ${row.platform.toUpperCase()}</b>\n${escapeTelegramHtml(row.caption.slice(0, 200))}${result.url ? `\n${escapeTelegramHtml(result.url)}` : ''}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof MediaProcessingPending) {
      // Not a failure: undo the claim so the row is retried on a later run without using up an attempt.
      await supabase.from('content_calendar').update({ status: 'READY', attempts: row.attempts, error: message.slice(0, 500) }).eq('id', row.id);
    } else if (error instanceof MissingCredentials) {
      await supabase.from('content_calendar').update({ status: 'NEEDS_CREDENTIALS', error: message, attempts: row.attempts }).eq('id', row.id);
      if (!summary.needsCredentials.includes(row.platform)) summary.needsCredentials.push(row.platform);
      summary.credentialIssues[row.platform] = message;
    } else {
      const attempts = row.attempts + 1;
      await supabase.from('content_calendar').update({ attempts, error: message.slice(0, 500), status: attempts >= 3 ? 'FAILED' : 'READY' }).eq('id', row.id);
      summary.failed += 1;
      if (attempts >= 3) void sendTelegramMessage(`<b>${row.media_type === 'video' ? 'VIDEO AD ' : ''}POST FAILED (${row.platform})</b>\n${escapeTelegramHtml(message.slice(0, 300))}`);
    }
  }
}

// Writes the caption for an approved studio image. Same guardrails as the content planner (no prices, no AI mention).
async function studioCaption(imageUrl: string): Promise<string> {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not configured');
  const result = await generateText({
    model: google('gemini-3.6-flash'),
    system: CONTENT_SYSTEM_PROMPT,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Write one engaging Facebook/Instagram caption (max 280 chars) for this custom jacket photo. Describe only what is visible, and end with a call to action to message us. Return only the caption text.' },
        { type: 'image', image: new URL(imageUrl) },
      ],
    }],
    abortSignal: AbortSignal.timeout(40000),
  });
  const caption = z.string().trim().min(10).max(600).safeParse(result.text);
  if (!caption.success) throw new Error('Caption generation returned no usable text');
  return caption.data;
}

// Approved studio image -> Facebook Page and Instagram, published now rather than at the next slot.
// Missing Meta credentials park the row as NEEDS_CREDENTIALS, so the existing requeue logic picks it up later.
export async function publishApprovedStudioImage(imageUrl: string) {
  if (isSystemAutomationPaused()) throw new Error('System automation is paused');
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error('Supabase is not configured');
  const caption = await studioCaption(imageUrl);
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('content_calendar')
    .insert((['facebook', 'instagram'] as const).map((platform) => ({
      platform,
      media_type: 'image',
      caption,
      hashtags: ['#MJIC'],
      media_url: imageUrl,
      scheduled_at: now,
      status: 'READY',
    })))
    .select('*');
  if (error || !data) throw new Error('Could not queue the approved studio post');

  const validateMeta = createMetaPublishingPreflight();
  const summary: PublishSummary = { published: 0, failed: 0, needsCredentials: [], credentialIssues: {} };
  // Over-quota rows stay READY and go out on a later pipeline run, inside the same 24h cap.
  const used = await publishedLast24hByPlatform(supabase);
  if (!used) throw new Error('Could not count recent posts; studio post queued but not published');
  const due = selectWithinQuota(data as CalendarRow[], used, maxPostsPerDay(process.env.CONTENT_MAX_POSTS_PER_DAY), quotaKey);
  for (const row of due) await publishCalendarRow(supabase, row, validateMeta, summary, true);
  return summary;
}

export async function runContentPipeline(origin: string, validateMeta = createMetaPublishingPreflight()) {
  if (isSystemAutomationPaused()) return { error: 'System automation is paused' };
  const supabase = getSupabaseAdmin();
  if (!supabase) return { error: 'Supabase is not configured' };
  await reconcileContentApprovals(supabase);

  // A slot that was missed by more than a day is dropped instead of flooding the page when posting resumes.
  await supabase.from('content_calendar').update({ status: 'SKIPPED', error: 'missed slot' }).in('status', ['READY', 'NEEDS_CREDENTIALS']).lt('scheduled_at', new Date(Date.now() - MISSED_SLOT_MS).toISOString());

  const videoLimit = Number(process.env.CONTENT_MAX_VIDEOS_PER_RUN || 1);
  const videoErrors: string[] = [];
  const videosStarted = await startVideos(videoLimit, videoErrors);
  await advanceVideos(origin);

  const { data } = await supabase
    .from('content_calendar')
    .select('*')
    .eq('status', 'READY')
    .lte('scheduled_at', new Date().toISOString())
    .lt('attempts', 3)
    .order('scheduled_at')
    .limit(20);

  // Anti-ban cap: never more than maxPostsPerDay() successful posts per platform in any rolling 24h window.
  const used = await publishedLast24hByPlatform(supabase);
  if (!used) return { error: 'Could not count recent posts; publishing paused for this run' };
  const due = selectWithinQuota((data || []) as CalendarRow[], used, maxPostsPerDay(process.env.CONTENT_MAX_POSTS_PER_DAY), quotaKey);

  const summary: PublishSummary & { videosStarted: unknown; videoErrors: string[] } = { videosStarted, videoErrors, published: 0, failed: 0, needsCredentials: [], credentialIssues: {} };
  for (const row of due) await publishCalendarRow(supabase, row, validateMeta, summary);

  for (const platform of summary.needsCredentials) {
    if (platform !== 'facebook' && platform !== 'instagram') {
      await sendTelegramMessage(`<b>Auto-posting paused for ${platform.toUpperCase()}</b>\n${escapeTelegramHtml(summary.credentialIssues[platform])}`);
    }
  }
  return summary;
}

// Re-queues rows that were parked for missing credentials once the credentials exist.
export async function requeueCredentialBlocked(validateMeta = createMetaPublishingPreflight()) {
  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;
  // Each (page, platform) pair is checked and re-queued on its own, so a restored CGVenezuela token never releases MJIC rows.
  const recent = new Date(Date.now() - MISSED_SLOT_MS).toISOString();
  const { data: blocked, error } = await supabase.from('content_calendar').select('platform, page_key').in('status', ['NEEDS_CREDENTIALS', 'FAILED']).gte('scheduled_at', recent);
  if (error) {
    console.error('Credential-blocked content lookup failed:', error.message);
    throw new Error('Could not inspect credential-blocked content.');
  }
  const pairs = new Map<string, { platform: MetaPlatform; pageKey: PageKey }>();
  for (const row of blocked || []) {
    if (row.platform !== 'facebook' && row.platform !== 'instagram') continue;
    const pageKey: PageKey = row.page_key === 'cgv' ? 'cgv' : 'mjic';
    pairs.set(`${pageKey}:${row.platform}`, { platform: row.platform, pageKey });
  }
  let restored = 0;
  for (const { platform, pageKey } of pairs.values()) {
    try {
      await validateMeta(platform, pageKey);
    } catch (error) {
      if (!(error instanceof MissingCredentials)) throw error;
      // The preflight logs and alerts with a cooldown; blocked rows stay parked.
      continue;
    }
    // Posts parked or failed because of a dead credential come back, but only if their slot is still recent.
    const parked = await supabase.from('content_calendar').update({ status: 'READY', error: null, attempts: 0 }).eq('status', 'NEEDS_CREDENTIALS').eq('platform', platform).eq('page_key', pageKey).gte('scheduled_at', recent).select('id');
    const tokenFailed = await supabase.from('content_calendar').update({ status: 'READY', error: null, attempts: 0 }).eq('status', 'FAILED').eq('platform', platform).eq('page_key', pageKey).ilike('error', '%access token%').gte('scheduled_at', recent).select('id');
    restored += (parked.data?.length || 0) + (tokenFailed.data?.length || 0);
  }
  for (const platform of ['youtube', 'tiktok'] as const) {
    if (platform === 'youtube') {
      if (!process.env.YOUTUBE_REFRESH_TOKEN) continue;
    } else {
      try {
        if (!await getTikTokAccessToken()) continue;
      } catch (error) {
        console.error('Could not validate TikTok credentials while requeuing posts:', error instanceof Error ? error.message : 'Unknown error');
        continue;
      }
    }
    const parked = await supabase.from('content_calendar').update({ status: 'READY', error: null, attempts: 0 }).eq('status', 'NEEDS_CREDENTIALS').eq('platform', platform).gte('scheduled_at', recent).select('id');
    restored += parked.data?.length || 0;
  }
  return restored;
}
