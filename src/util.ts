import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { z } from 'zod';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new BadRequestException(`${issue.path.join('.') || 'request'}: ${issue.message}`);
}

export function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return Math.round(12742000 * Math.asin(Math.sqrt(h)));
}

/** Riding at 20 km/h on roads about 1.3 times the straight line. */
export const rideSeconds = (metres: number) => (metres * 1.3) / (20 / 3.6);
/** Packing and handover (220 s), then the ride. */
export const deliverySeconds = (metres: number) => Math.round(220 + rideSeconds(metres));

const DAY = 86400000;
const INDIA = 330 * 60000;
/** Midnight in India, `daysAgo` days before today. */
export const dayStart = (daysAgo = 0, now = Date.now()) => new Date(Math.floor((now + INDIA) / DAY) * DAY - INDIA - daysAgo * DAY);
