import { createSign, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sha256 } from '../../common/crypto.js';
import { ProviderError } from '../../common/errors.js';
import { requestJson } from '../../common/http.js';
import type { Env } from '../../config/env.js';
import { Prisma } from '../../generated/prisma/client.js';
import { network } from '../networks.js';
import type { CustodyPort, ReportedBalance, SubmitRequest, TransferState } from '../ports.js';

const NAME = 'Fireblocks';
interface FbTx { id: string; status: string; subStatus?: string; txHash?: string; feeInfo?: { networkFee?: string }; feeCurrency?: string }
interface FbAsset { id: string; total: string; available: string; blockHeight?: string }
interface FbVault { id: string; name: string; customerRefId?: string }

/**
 * Custody and signing through Fireblocks (developers.fireblocks.com). Keys never leave the custodian.
 * Tenancy: a vault account's customerRefId holds our organization ID.
 */
export class FireblocksAdapter implements CustodyPort {
  readonly info = { key: 'fireblocks', name: NAME, capability: 'custody' as const };
  private readonly base: string;
  private readonly key: string;

  constructor(private readonly env: Env) {
    this.base = env.FIREBLOCKS_BASE_URL!.replace(/\/(v1)?\/?$/, '');
    this.key = readFileSync(env.FIREBLOCKS_SECRET_KEY_PATH!, 'utf8');
  }

  async createWallet(name: string, ownerTag: string, networkId: string) {
    const v = await this.call<FbVault>('POST', '/v1/vault/accounts', { name, customerRefId: ownerTag }, randomUUID());
    const native = this.assetId(networkId, network(networkId).tokens[this.env.APP_ENV][0]!.asset);
    await this.call('POST', `/v1/vault/accounts/${v.id}/${native}`, {}, randomUUID());
    return { externalId: v.id };
  }

  async verifyAccount(externalId: string, networkId: string) {
    const id = vaultId(externalId);
    const native = this.assetId(networkId, network(networkId).tokens[this.env.APP_ENV][0]!.asset);
    const v = await this.call<FbVault>('GET', `/v1/vault/accounts/${id}`);
    const { addresses } = await this.call<{ addresses: { address: string }[] }>('GET', `/v1/vault/accounts/${id}/${native}/addresses_paginated`);
    return { ownerTag: v.customerRefId ?? null, address: addresses[0]?.address, displayName: v.name };
  }

  async getBalances(externalId: string, networkId: string): Promise<ReportedBalance[]> {
    const out: ReportedBalance[] = [];
    for (const t of network(networkId).tokens[this.env.APP_ENV]) {
      const id = this.env.FIREBLOCKS_ASSET_IDS[`${networkId}:${t.asset}`];
      if (!id) continue;
      const a = await this.call<FbAsset | null>('GET', `/v1/vault/accounts/${vaultId(externalId)}/${id}`, undefined, undefined, [404]);
      if (a?.total === undefined) continue; // Asset not activated in this vault: unknown, so not reported as zero.
      out.push({ asset: t.asset, total: new Prisma.Decimal(a.total), available: new Prisma.Decimal(a.available), asOf: new Date(), ref: a.blockHeight });
    }
    return out;
  }

  async submit(req: SubmitRequest) {
    const r = await this.call<{ id: string }>('POST', '/v1/transactions', {
      operation: 'TRANSFER',
      assetId: this.assetId(req.network!, req.asset),
      source: { type: 'VAULT_ACCOUNT', id: vaultId(req.sourceExternalId) },
      destination: { type: 'ONE_TIME_ADDRESS', oneTimeAddress: { address: req.destination } },
      amount: req.amount.toFixed(),
      externalTxId: req.id, // Durable duplicate guard; the idempotency key lasts 24 hours.
      note: req.reference,
    }, req.id);
    return { providerRef: r.id };
  }

  async lookup(id: string): Promise<TransferState | null> {
    const t = await this.call<FbTx | null>('GET', `/v1/transactions/external_tx_id/${encodeURIComponent(id)}`, undefined, undefined, [404]);
    if (!t?.id) return null;
    const state = t.status === 'COMPLETED' ? 'SETTLED' : ['FAILED', 'CANCELLED', 'BLOCKED', 'REJECTED'].includes(t.status) ? 'FAILED' : 'PENDING';
    return { providerRef: t.id, providerStatus: t.status, state, reason: t.subStatus || t.status, reconciled: false, chainTxHash: t.txHash || undefined };
  }

  private assetId(networkId: string, asset: string): string {
    const id = this.env.FIREBLOCKS_ASSET_IDS[`${networkId}:${asset}`];
    if (!id) throw new ProviderError(NAME, 'REJECTED', `no asset ID configured for ${networkId}:${asset}`);
    return id;
  }

  private async call<T>(method: string, path: string, body?: unknown, idempotencyKey?: string, allow?: number[]): Promise<T> {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const res = await requestJson<T>(NAME, this.base + path, {
      method,
      headers: {
        'X-API-Key': this.env.FIREBLOCKS_API_KEY!,
        Authorization: `Bearer ${this.sign(path, raw)}`,
        ...(raw && { 'Content-Type': 'application/json' }),
        ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
      },
      body: raw || undefined,
    }, { allow });
    return res.status >= 400 ? (null as T) : res.body;
  }

  private sign(uri: string, body: string): string {
    const now = Math.floor(Date.now() / 1000);
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ uri, nonce: randomUUID(), iat: now, exp: now + 50, sub: this.env.FIREBLOCKS_API_KEY, bodyHash: sha256(body) })}`;
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(this.key, 'base64url')}`;
  }
}

function vaultId(id: string): string {
  if (!/^\d{1,18}$/.test(id)) throw new ProviderError(NAME, 'REJECTED', 'vault account ID must be numeric');
  return id;
}
