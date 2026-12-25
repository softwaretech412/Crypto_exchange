import { Body, Controller, Get, Headers, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiTags } from '@nestjs/swagger';
import { AccountsModule } from '../accounts/accounts.controller.js';
import type { OrgPrincipal } from '../auth/auth.service.js';
import { Allow, OrgCaller } from '../auth/guard.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { SettlementWorker } from './settlement.worker.js';
import { ApproveDto, InitiateDto, ListQuery, RejectDto } from './transactions.dto.js';
import { TransactionsService } from './transactions.service.js';

@ApiTags('transactions') @ApiBearerAuth()
@Controller('transactions')
export class TransactionsController {
  constructor(private readonly svc: TransactionsService) {}

  @Allow('transactions:read') @Get() list(@OrgCaller() p: OrgPrincipal, @Query() q: ListQuery) { return this.svc.list(p, q); }
  @Allow('transactions:read') @Get(':id') get(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.get(p, id); }
  /** Starts a transaction and runs every check. It moves no money: that needs approval by someone else. */
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @Allow('transactions:initiate') @Post() initiate(@OrgCaller() p: OrgPrincipal, @Body() d: InitiateDto, @Headers('idempotency-key') key?: string) { return this.svc.initiate(p, d, this.svc.assertKey(key)); }
  @Allow('transactions:approve') @HttpCode(200) @Post(':id/approve') approve(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() d: ApproveDto) { return this.svc.approve(p, id, d.otp, d.note); }
  @Allow('transactions:approve') @HttpCode(200) @Post(':id/reject') reject(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() d: RejectDto) { return this.svc.reject(p, id, d.note); }
  @Allow('transactions:initiate') @HttpCode(200) @Post(':id/cancel') cancel(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.cancel(p, id); }
}

@Module({ imports: [AccountsModule], controllers: [TransactionsController], providers: [TransactionsService, SettlementWorker, LedgerService], exports: [TransactionsService, SettlementWorker] })
export class TransactionsModule {}
