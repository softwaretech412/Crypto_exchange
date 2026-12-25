import { ProviderError } from '../../common/errors.js';
import { requestJson } from '../../common/http.js';
import type { ScreeningPort, ScreeningSubject } from '../ports.js';

const TOPICS = ['sanction', 'sanction.linked', 'sanction.control', 'debarment', 'role.pep', 'role.rca'];
interface MatchResponse {
  responses: Record<string, { status: number; results: { id: string; caption: string; score: number; match: boolean; properties: { topics?: string[] } }[] }>;
}

/** Sanctions and PEP screening through OpenSanctions (opensanctions.org/docs/api). Commercial use needs a licence. */
export class OpenSanctionsAdapter implements ScreeningPort {
  readonly info = { key: 'opensanctions', name: 'OpenSanctions', capability: 'screening' as const };
  constructor(private readonly apiKey: string, private readonly base = 'https://api.opensanctions.org') {}

  async screen(s: ScreeningSubject) {
    const person = s.partyType === 'PERSON';
    const queries: Record<string, unknown> = {
      party: {
        schema: person ? 'Person' : 'Company',
        properties: { name: [s.name], ...(person ? { nationality: [s.country], ...(s.birthDate && { birthDate: [s.birthDate] }) } : { jurisdiction: [s.country] }) },
      },
    };
    if (s.address) queries.wallet = { schema: 'CryptoWallet', properties: { publicKey: [s.address] } };
    const params = new URLSearchParams([['algorithm', 'logic-v2'], ['threshold', '0.7'], ...TOPICS.map((t) => ['topics', t])]);
    const { body } = await requestJson<MatchResponse>(this.info.name, `${this.base}/match/default?${params}`, {
      method: 'POST',
      headers: { Authorization: `ApiKey ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries }),
    });
    const matches = Object.keys(queries).flatMap((q) => {
      const r = body.responses?.[q];
      // One failed sub-query means the subject was not screened.
      if (!r || r.status !== 200) throw new ProviderError(this.info.name, 'UNKNOWN', `query "${q}" was not answered`);
      return r.results.filter((m) => m.match).map((m) => ({ id: m.id, name: m.caption, score: m.score, topics: m.properties.topics ?? [] }));
    });
    return { matches, checkedAt: new Date() };
  }
}
