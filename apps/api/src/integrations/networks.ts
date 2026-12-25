import '../common/decimal.js';
import { bech32, bech32m, base58, createBase58check } from '@scure/base';
import { createHash } from 'node:crypto';
import { getAddress, isAddress } from 'viem';
import { invalid } from '../common/errors.js';
import { Prisma } from '../generated/prisma/client.js';

type AppEnv = 'sandbox' | 'production';
export interface Token { asset: string; decimals: number; contract?: string }
export interface NetworkDef {
  id: string;
  name: string;
  family: 'evm' | 'bitcoin' | 'solana';
  confirmations: number;
  /** Chain ID or genesis hash, checked against the node so sandbox can never point at mainnet. */
  identity: Record<AppEnv, string[]>;
  label: Record<AppEnv, string>;
  tokens: Record<AppEnv, Token[]>;
}

const MAINNET_BTC = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const TESTNET3_BTC = '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943';
const TESTNET4_BTC = '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043';

/** Token contracts are the issuers' published addresses. `npm run check:networks` tests them against the chain. */
export const NETWORKS: NetworkDef[] = [
  {
    id: 'ethereum', name: 'Ethereum', family: 'evm', confirmations: 64,
    identity: { sandbox: ['11155111'], production: ['1'] }, label: { sandbox: 'Sepolia', production: 'Mainnet' },
    tokens: {
      sandbox: [{ asset: 'ETH', decimals: 18 }, { asset: 'USDC', decimals: 6, contract: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' }],
      production: [{ asset: 'ETH', decimals: 18 }, { asset: 'USDC', decimals: 6, contract: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' }, { asset: 'USDT', decimals: 6, contract: '0xdAC17F958D2ee523a2206206994597C13D831ec7' }],
    },
  },
  {
    id: 'polygon', name: 'Polygon', family: 'evm', confirmations: 128,
    identity: { sandbox: ['80002'], production: ['137'] }, label: { sandbox: 'Amoy', production: 'Mainnet' },
    tokens: {
      sandbox: [{ asset: 'POL', decimals: 18 }, { asset: 'USDC', decimals: 6, contract: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582' }],
      production: [{ asset: 'POL', decimals: 18 }, { asset: 'USDC', decimals: 6, contract: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' }, { asset: 'USDT', decimals: 6, contract: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F' }],
    },
  },
  {
    // Stablecoins here are Binance-issued pegged tokens with 18 decimals, not native Circle or Tether issues.
    id: 'bsc', name: 'BNB Smart Chain', family: 'evm', confirmations: 20,
    identity: { sandbox: ['97'], production: ['56'] }, label: { sandbox: 'Testnet', production: 'Mainnet' },
    tokens: {
      sandbox: [{ asset: 'BNB', decimals: 18 }],
      production: [{ asset: 'BNB', decimals: 18 }, { asset: 'USDC', decimals: 18, contract: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d' }, { asset: 'USDT', decimals: 18, contract: '0x55d398326f99059fF775485246999027B3197955' }],
    },
  },
  {
    id: 'bitcoin', name: 'Bitcoin', family: 'bitcoin', confirmations: 6,
    identity: { sandbox: [TESTNET3_BTC, TESTNET4_BTC], production: [MAINNET_BTC] }, label: { sandbox: 'Testnet', production: 'Mainnet' },
    tokens: { sandbox: [{ asset: 'BTC', decimals: 8 }], production: [{ asset: 'BTC', decimals: 8 }] },
  },
  {
    id: 'solana', name: 'Solana', family: 'solana', confirmations: 32,
    identity: { sandbox: ['EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'], production: ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'] },
    label: { sandbox: 'Devnet', production: 'Mainnet' },
    tokens: {
      sandbox: [{ asset: 'SOL', decimals: 9 }, { asset: 'USDC', decimals: 6, contract: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' }],
      production: [{ asset: 'SOL', decimals: 9 }, { asset: 'USDC', decimals: 6, contract: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }, { asset: 'USDT', decimals: 6, contract: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' }],
    },
  },
];

export const FIAT = ['USD', 'EUR'] as const;
export const isFiat = (a: string) => (FIAT as readonly string[]).includes(a);
export const networkIds = NETWORKS.map((n) => n.id);

export function network(id: string): NetworkDef {
  const n = NETWORKS.find((x) => x.id === id);
  if (!n) throw invalid(`Unsupported network: ${id}`, 'UNSUPPORTED_NETWORK');
  return n;
}
export function token(networkId: string, env: AppEnv, asset: string): Token {
  const t = network(networkId).tokens[env].find((x) => x.asset === asset);
  if (!t) throw invalid(`${asset} is not supported on ${network(networkId).name} in ${env}`, 'UNSUPPORTED_ASSET');
  return t;
}

/** Parses a positive decimal string and refuses more precision than the asset has. */
export function parseAmount(value: string, decimals: number): Prisma.Decimal {
  if (!/^\d{1,18}(\.\d{1,18})?$/.test(value)) throw invalid('Amount must be a plain positive number', 'INVALID_AMOUNT');
  const d = new Prisma.Decimal(value);
  if (d.lte(0)) throw invalid('Amount must be greater than zero', 'INVALID_AMOUNT');
  if (d.decimalPlaces() > decimals) throw invalid(`Amount can have at most ${decimals} decimal places`, 'INVALID_AMOUNT');
  return d;
}

const b58check = createBase58check((d) => new Uint8Array(createHash('sha256').update(d).digest()));
const attempt = (f: () => boolean) => { try { return f(); } catch { return false; } };

/** One spelling per address, because some networks accept several. Expects a valid address. */
export function normalizeAddress(networkId: string, address: string): string {
  const { family } = network(networkId);
  if (family === 'evm') return getAddress(address);
  return family === 'bitcoin' && /^(bc|tb)1/i.test(address) ? address.toLowerCase() : address;
}

export function isValidAddress(networkId: string, env: AppEnv, address: string): boolean {
  const { family } = network(networkId);
  if (family === 'evm') return isAddress(address); // Mixed case must match the EIP-55 checksum.
  if (family === 'solana') return attempt(() => base58.decode(address).length === 32);
  const versions = env === 'production' ? [0x00, 0x05] : [0x6f, 0xc4];
  if (attempt(() => { const b = b58check.decode(address); return b.length === 21 && versions.includes(b[0]!); })) return true;
  return attempt(() => {
    const a = address as `${string}1${string}`;
    const v0 = attempt(() => bech32.decode(a).words[0] === 0);
    const { prefix, words } = (v0 ? bech32 : bech32m).decode(a);
    const size = bech32.fromWords(words.slice(1)).length;
    const version = words[0]!;
    return prefix === (env === 'production' ? 'bc' : 'tb') && (version === 0 ? size === 20 || size === 32 : version === 1 && size === 32);
  });
}
