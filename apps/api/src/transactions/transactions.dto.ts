import { Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, Min } from 'class-validator';
import { OtpDto } from '../auth/auth.controller.js';
import { Text } from '../common/validation.js';
import { TransactionKind, TransactionStatus } from '../generated/prisma/client.js';

export class InitiateDto {
  @IsEnum(TransactionKind) kind: TransactionKind;
  @IsUUID() sourceAccountId: string;
  /** Payments and withdrawals. */
  @IsOptional() @IsUUID() counterpartyId?: string;
  /** One of your own accounts: conversions, redemptions, and withdrawals to your own wallet (test networks only). */
  @IsOptional() @IsUUID() destinationAccountId?: string;
  @Matches(/^[A-Z0-9]{2,12}$/) asset: string;
  @IsOptional() @IsIn(['USD', 'EUR', 'USDC', 'USDT']) targetAsset?: string;
  /** Decimal string, e.g. "1250.00". Numbers are refused because they lose precision. */
  @IsString() amount: string;
  /** Why the money is moving. Shown to approvers and compliance. */
  @Text(5, 500) purpose: string;
}
export class ApproveDto extends OtpDto {
  @IsOptional() @Text(0, 500) note?: string;
}
export class RejectDto {
  @Text(5, 500) note: string;
}
export class ListQuery {
  @IsOptional() @IsEnum(TransactionStatus) status?: TransactionStatus;
  @IsOptional() @IsEnum(TransactionKind) kind?: TransactionKind;
  @IsOptional() @IsUUID() cursor?: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 50;
}
