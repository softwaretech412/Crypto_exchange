import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import type { CookieOptions, Request, Response } from 'express';
import { AppError } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';
import { AuthService, type Principal } from './auth.service.js';
import { Allow, Caller, MfaExempt, Public } from './guard.js';

export class OtpDto {
  /** Six-digit code from the authenticator app. */
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' }) otp: string;
}
export class LoginDto {
  @IsEmail() email: string;
  @IsString() @MaxLength(200) password: string;
  @IsOptional() @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' }) otp?: string;
}
export class AcceptInviteDto {
  @IsString() @Length(20, 100) token: string;
  @Length(14, 200, { message: 'Use at least 14 characters' }) password: string;
}

export const COOKIE = 'treasury_refresh';
const strict = { default: { limit: 10, ttl: 60_000 } };

export const refreshCookie = (env: Env): CookieOptions => ({ httpOnly: true, sameSite: 'strict', secure: env.WEB_ORIGIN.startsWith('https://'), path: '/api/v1/auth', maxAge: 12 * 3_600_000 });

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService, @Inject(ENV) private readonly env: Env) {}

  @Public() @Throttle(strict) @HttpCode(200) @Post('login')
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { refresh, ...body } = await this.auth.login(dto.email, dto.password, dto.otp, { ip: req.ip, userAgent: req.headers['user-agent'] });
    res.cookie(COOKIE, refresh, this.cookie());
    return body;
  }

  @Public() @Throttle({ default: { limit: 60, ttl: 60_000 } }) @HttpCode(200) @Post('refresh')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = (req.cookies as Record<string, string | undefined>)[COOKIE];
    if (!token) throw new AppError(401, 'SESSION_EXPIRED', 'Sign in again');
    const { refresh, ...body } = await this.auth.refresh(token);
    res.cookie(COOKIE, refresh, this.cookie());
    return body;
  }

  @ApiBearerAuth() @Allow('self') @MfaExempt() @HttpCode(204) @Post('logout')
  async logout(@Caller() p: Principal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(p);
    res.clearCookie(COOKIE, { ...this.cookie(), maxAge: undefined });
  }

  @Public() @Throttle(strict) @HttpCode(204) @Post('invite/accept')
  acceptInvite(@Body() dto: AcceptInviteDto) {
    return this.auth.acceptInvite(dto.token, dto.password);
  }

  @Public() @Throttle(strict) @HttpCode(204) @Post('recover')
  recover(@Body() dto: AcceptInviteDto, @Req() req: Request) {
    return this.auth.recover(dto.token, dto.password, req.ip);
  }

  @ApiBearerAuth() @Allow('self') @MfaExempt() @Get('me')
  me(@Caller() p: Principal) {
    return this.auth.me(p);
  }

  @ApiBearerAuth() @Allow('self') @MfaExempt() @Throttle(strict) @Post('mfa/setup')
  setup(@Caller() p: Principal) {
    return this.auth.setupMfa(p);
  }

  @ApiBearerAuth() @Allow('self') @MfaExempt() @Throttle(strict) @HttpCode(200) @Post('mfa/enable')
  enable(@Caller() p: Principal, @Body() dto: OtpDto) {
    return this.auth.enableMfa(p, dto.otp);
  }

  /** Second step after single sign-on. */
  @ApiBearerAuth() @Allow('self') @MfaExempt() @Throttle(strict) @HttpCode(200) @Post('mfa/verify')
  verify(@Caller() p: Principal, @Body() dto: OtpDto) {
    return this.auth.verifyMfa(p, dto.otp);
  }

  private cookie(): CookieOptions {
    return refreshCookie(this.env);
  }
}
