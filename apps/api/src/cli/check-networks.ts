// Asks each configured node whether our token registry is right. Read only.
import { loadEnv } from '../config/env.js';
import { EvmAdapter } from '../integrations/chains/chain.adapters.js';
import { network } from '../integrations/networks.js';
import { buildAdapters } from '../integrations/registry.js';

const env = loadEnv();
let failed = false;
await Promise.all([...buildAdapters(env).chains.values()].map(async (c) => {
  try {
    const s = await c.status();
    console.log(`ok    ${c.network}: height ${s.height}, fee about ${s.feeEstimate.amount.toFixed()} ${s.feeEstimate.asset}`);
    if (!(c instanceof EvmAdapter)) return;
    for (const t of network(c.network).tokens[env.APP_ENV].filter((x) => x.contract)) {
      const d = await c.tokenDecimals(t);
      if (d !== t.decimals) throw new Error(`${t.asset} has ${d} decimals on chain, ${t.decimals} in the registry`);
      console.log(`ok    ${c.network}: ${t.asset} contract has ${d} decimals`);
    }
  } catch (e) {
    failed = true;
    console.error(`FAIL  ${c.network}: ${(e as Error).message}`);
  }
}));
process.exitCode = failed ? 1 : 0;
