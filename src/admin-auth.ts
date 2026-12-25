import { Body, CanActivate, Controller, createParamDecorator, ExecutionContext, Get, HttpCode, HttpException, Injectable, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { config } from './config.js';
import { Db, type Query } from './db.js';
import { parse, sha256 } from './util.js';

export type Admin = { id: number; name: string; email: string; role: string };
const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;

async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt, 64)).toString('hex')}`;
}
async function matches(password: string, stored: string) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}

/** The demo login. It exists only outside production, where ADMIN_EMAIL and ADMIN_PASSWORD must be set instead. */
const DEMO = { email: 'manager@example.com', password: 'demo-manager' };

export async function seedAdmin(query: Query) {
  const [{ n }] = await query<{ n: number }>('SELECT count(*)::int AS n FROM admins');
  if (n > 0) return;
  const email = config.adminEmail ?? (config.demo ? DEMO.email : undefined);
  const password = config.adminPassword ?? (config.demo ? DEMO.password : undefined);
  if (!email || !password) return console.warn('No admin account yet: set ADMIN_EMAIL and ADMIN_PASSWORD, then restart.');
  await query('INSERT INTO admins (email, name, role, password_hash) VALUES ($1, $2, $3, $4)', [email.toLowerCase(), 'Neha Rao', 'Store manager', await hashPassword(password)]);
}

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly db: Db) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('Please log in');
    const [admin] = await this.db.query<Admin>(
      'SELECT a.id, a.name, a.email, a.role FROM admin_sessions s JOIN admins a ON a.id = s.admin_id WHERE s.token_hash = $1 AND s.expires_at > now()', [sha256(token)],
    );
    if (!admin) throw new UnauthorizedException('Please log in again');
    request.admin = admin;
    request.token = token;
    return true;
  }
}

export const CurrentAdmin = createParamDecorator((_: unknown, context: ExecutionContext): Admin => context.switchToHttp().getRequest().admin);

@Controller('admin')
export class AdminAuthController {
  constructor(private readonly db: Db) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown) {
    const input = parse(z.object({ email: z.string().trim().toLowerCase().max(200), password: z.string().min(1).max(200) }), body);
    // Count the attempt first, so parallel guesses cannot get past the limit.
    const [admin] = await this.db.query<Admin & { password_hash: string; failed: number }>(
      `UPDATE admins SET failed = CASE WHEN locked_until < now() THEN 1 ELSE failed + 1 END,
         locked_until = CASE WHEN locked_until IS NULL OR locked_until < now() THEN now() + interval '5 minutes' ELSE locked_until END
       WHERE email = $1 RETURNING id, name, email, role, password_hash, failed`, [input.email],
    );
    if (admin && admin.failed > 8) throw new HttpException('Too many tries. Wait 5 minutes and try again.', 429);
    // Do the same work for an unknown email, so the answer time does not give it away.
    const right = await matches(input.password, admin?.password_hash ?? `${'00'.repeat(16)}:${'00'.repeat(64)}`);
    if (!admin || !right) throw new UnauthorizedException('That email or password is not right');
    const token = randomBytes(32).toString('hex');
    await this.db.query('UPDATE admins SET failed = 0, locked_until = NULL WHERE id = $1', [admin.id]);
    await this.db.query('DELETE FROM admin_sessions WHERE expires_at < now()');
    await this.db.query(`INSERT INTO admin_sessions VALUES ($1, $2, now() + interval '12 hours')`, [sha256(token), admin.id]);
    return { token };
  }

  @Get('me')
  @UseGuards(AdminGuard)
  async me(@CurrentAdmin() admin: Admin) {
    const [store] = await this.db.query<{ name: string; radius: number }>('SELECT name, radius_m AS radius FROM stores ORDER BY id LIMIT 1');
    return { admin, store, demo: config.demo };
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(AdminGuard)
  async logout(@Req() request: { token: string }) {
    await this.db.query('DELETE FROM admin_sessions WHERE token_hash = $1', [sha256(request.token)]);
  }
}
