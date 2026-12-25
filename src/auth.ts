import {
  Body, CanActivate, Controller, createParamDecorator, ExecutionContext, Get, HttpCode, Injectable, Patch, Post, Req, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Db } from './db.js';
import { phone, phoneAndCode, sendCode, useCode } from './otp.js';
import { parse, sha256 } from './util.js';

export type User = { id: number; phone: string; name: string };

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly db: Db) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('Please log in');
    const [user] = await this.db.query<User>(
      'SELECT u.id, u.phone, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()',
      [sha256(token)],
    );
    if (!user) throw new UnauthorizedException('Please log in again');
    request.user = user;
    request.token = token;
    return true;
  }
}

export const CurrentUser = createParamDecorator((_: unknown, context: ExecutionContext): User => context.switchToHttp().getRequest().user);

@Controller('auth')
export class AuthController {
  constructor(private readonly db: Db) {}

  @Post('otp')
  @HttpCode(200)
  async sendCode(@Body() body: unknown) {
    return sendCode(this.db, parse(z.object({ phone }), body).phone);
  }

  @Post('verify')
  @HttpCode(200)
  async verify(@Body() body: unknown) {
    const input = parse(phoneAndCode, body);
    const token = randomBytes(32).toString('hex');
    const user = await useCode(this.db, input.phone, input.code, async (query) => {
      const [row] = await query<User>(
        'INSERT INTO users (phone) VALUES ($1) ON CONFLICT (phone) DO UPDATE SET phone = $1 RETURNING id, phone, name',
        [input.phone],
      );
      await query(`INSERT INTO sessions VALUES ($1, $2, now() + interval '90 days')`, [sha256(token), row.id]);
      return row;
    });
    return { token, user };
  }

  @Get('me')
  @UseGuards(AuthGuard)
  me(@CurrentUser() user: User) {
    return user;
  }

  @Patch('me')
  @UseGuards(AuthGuard)
  async rename(@CurrentUser() user: User, @Body() body: unknown) {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(60) }), body);
    await this.db.query('UPDATE users SET name = $1 WHERE id = $2', [name, user.id]);
    return { ...user, name };
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async logout(@Req() request: { token: string }) {
    await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(request.token)]);
  }
}
