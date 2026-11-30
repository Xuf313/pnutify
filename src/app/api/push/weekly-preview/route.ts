import { NextResponse } from 'next/server';
import webpush, { type PushSubscription } from 'web-push';
import { getRedis, isValidDeviceId, KEYS } from '@/lib/redis';
import { OWNER_KEYS } from '@/lib/owner';
import { deviceDeadlines } from '@/lib/push';
import { previewWindow, weeklyMessage } from '@/lib/weekly';

export const dynamic = 'force-dynamic';

/**
 * "Preview my week": the weekly preview built from this device's deadlines
 * right now, sent to it as a real alert (max once a minute) and returned as
 * text so Settings can show it too, even where alerts are off.
 */
export async function POST(request: Request) {
  const redis = getRedis();
  if (!redis) return NextResponse.json({ error: 'Not configured' }, { status: 503 });
  const { deviceId } = (await request.json().catch(() => ({}))) ?? {};
  if (!isValidDeviceId(deviceId)) return NextResponse.json({ error: 'Invalid device' }, { status: 400 });

  const allowed = await redis.set(`push:weekly-preview-limit:${deviceId}`, 1, { nx: true, ex: 60 });
  if (allowed !== 'OK') return NextResponse.json({ error: 'Try again in a minute' }, { status: 429 });

  const now = Date.now();
  const message = weeklyMessage(await deviceDeadlines(redis, deviceId, now), previewWindow(now));

  const pub = process.env.VAPID_PUBLIC_KEY || process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const sub = await redis.get<PushSubscription>(KEYS.subscription(deviceId));
  if (!pub || !priv || !sub) return NextResponse.json({ ...message, sent: false });
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://www.pnutify.app', pub, priv);
  try {
    await webpush.sendNotification(sub, JSON.stringify({ ...message, url: '/?tab=briefing', tag: 'weekly-preview' }), { TTL: 600 });
    await redis.set(OWNER_KEYS.lastPush(deviceId), { at: now, ok: true, title: message.title }, { ex: 30 * 86_400 }).catch(() => null);
    return NextResponse.json({ ...message, sent: true });
  } catch {
    return NextResponse.json({ ...message, sent: false });
  }
}
