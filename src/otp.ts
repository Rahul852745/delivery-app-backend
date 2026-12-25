import { HttpException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.js';
import type { Db, Query } from './db.js';
import { sha256 } from './util.js';

export const phone = z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number');
export const phoneAndCode = z.object({ phone, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') });
const RESEND_SECONDS = 30;

/** Makes a login code. `key` is the phone number, with a prefix for apps other than the customer app. */
export async function sendCode(db: Db, key: string) {
  // An SMS provider goes here before launch.
  if (!config.demo) throw new ServiceUnavailableException('SMS is not set up yet');
  const code = String(randomInt(100000, 1000000));
  const sent = await db.query(
    `INSERT INTO otps (phone, code_hash) VALUES ($1, $2)
     ON CONFLICT (phone) DO UPDATE SET code_hash = $2, attempts = 0, sent_at = now()
     WHERE otps.sent_at < now() - make_interval(secs => ${RESEND_SECONDS}) RETURNING phone`,
    [key, sha256(key + code)],
  );
  if (!sent.length) throw new HttpException(`Wait ${RESEND_SECONDS} seconds before asking for a new code`, 429);
  return { resendAfter: RESEND_SECONDS, demoCode: code };
}

/** Checks a code and runs `work` with it used up, all in one transaction. */
export async function useCode<T>(db: Db, key: string, code: string, work: (query: Query) => Promise<T>) {
  // Count the attempt first, so parallel guesses cannot get past the limit.
  const [otp] = await db.query<{ code_hash: string }>(
    `UPDATE otps SET attempts = attempts + 1 WHERE phone = $1 AND attempts < 5 AND sent_at > now() - interval '5 minutes' RETURNING code_hash`, [key],
  );
  if (!otp) throw new UnauthorizedException('This code has expired. Ask for a new one.');
  if (otp.code_hash !== sha256(key + code)) throw new UnauthorizedException('That code is not right');
  return db.tx(async (query) => {
    const used = await query('DELETE FROM otps WHERE phone = $1 AND code_hash = $2 RETURNING phone', [key, otp.code_hash]);
    if (!used.length) throw new UnauthorizedException('This code has already been used');
    return work(query);
  });
}
