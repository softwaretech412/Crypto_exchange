import type { AlertSeverity, CheckOutcome } from '../generated/prisma/client.js';
import type { ScreeningMatch } from '../integrations/ports.js';

/** Everything the rules look at, gathered beforehand. The engine itself does no I/O, so every rule is testable. */
export interface EvaluationInput {
  now: Date;
  accountVerified: boolean;
  environmentMatches: boolean;
  fundsApprovedUntil: Date | null;
  /** Null when the provider gave no fresh balance. */
  spendable: number | null;
  sufficient: boolean;
  usdValue: number | null;
  /** Other party. Null for movements between the institution's own accounts. */
  counterparty: { country: string; approvedAt: Date } | null;
  /** Null when screening could not be performed. */
  matches: ScreeningMatch[] | null;
  /** This institution's other transactions in the last 24 hours. */
  recent: { usdValue: number | null; createdAt: Date }[];
}
export interface Policy { reportingThresholdUsd: number; riskHoldScore: number; prohibited: string[]; highRisk: string[] }

export type Stage = 'ACCOUNT' | 'FUNDS' | 'COMPLIANCE';
export interface CheckResult { stage: Stage; check: string; outcome: CheckOutcome; detail: string; evidence?: unknown }
export interface AlertDraft { rule: string; severity: AlertSeverity; detail: string }
export interface Evaluation { checks: CheckResult[]; alerts: AlertDraft[]; riskScore: number; outcome: CheckOutcome; stage: Stage }

const HOUR = 3_600_000;
const STAGES: Stage[] = ['ACCOUNT', 'FUNDS', 'COMPLIANCE'];
/** Name matches at or above this are treated as the listed party. Anything lower needs a person to decide. */
const EXACT_MATCH = 0.95;

export function evaluate(i: EvaluationInput, p: Policy): Evaluation {
  const checks: CheckResult[] = [];
  const alerts: AlertDraft[] = [];
  let risk = 0;
  const add = (stage: Stage, check: string, outcome: CheckOutcome, detail: string, evidence?: unknown) => checks.push({ stage, check, outcome, detail, evidence });
  const usd = (n: number) => `USD ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

  add('ACCOUNT', 'ACCOUNT_VERIFICATION', i.accountVerified ? 'PASS' : 'FAIL', i.accountVerified ? 'Verified with the provider' : 'The source account is not verified with its provider');
  add('ACCOUNT', 'ENVIRONMENT', i.environmentMatches ? 'PASS' : 'FAIL', i.environmentMatches ? 'Environment matches' : 'The account belongs to a different environment');

  const funds = i.fundsApprovedUntil && i.fundsApprovedUntil > i.now;
  add('FUNDS', 'SOURCE_OF_FUNDS', funds ? 'PASS' : 'REVIEW', funds ? 'Approved declaration on file' : 'No approved, unexpired source-of-funds declaration for this account');
  if (i.spendable === null) add('FUNDS', 'BALANCE', 'FAIL', 'The provider did not return a current balance');
  else add('FUNDS', 'BALANCE', i.sufficient ? 'PASS' : 'FAIL', i.sufficient ? 'Balance covers this and all committed outflows' : 'Available balance, less committed outflows, does not cover this amount');

  if (i.counterparty) {
    const c = i.counterparty.country;
    if (p.prohibited.includes(c)) add('COMPLIANCE', 'JURISDICTION', 'FAIL', `${c} is a prohibited jurisdiction`);
    else if (p.highRisk.includes(c)) {
      risk += 40;
      add('COMPLIANCE', 'JURISDICTION', 'REVIEW', `${c} is a high-risk jurisdiction`);
    } else add('COMPLIANCE', 'JURISDICTION', 'PASS', `${c} is permitted`);

    if (i.matches === null) add('COMPLIANCE', 'SANCTIONS_PEP', 'REVIEW', 'Screening was not performed: no provider answered');
    else if (i.matches.length === 0) add('COMPLIANCE', 'SANCTIONS_PEP', 'PASS', 'No matches');
    else {
      const sanctioned = i.matches.filter((m) => m.topics.some((t) => t.startsWith('sanction')));
      const exact = sanctioned.some((m) => m.score >= EXACT_MATCH);
      risk += sanctioned.length ? 80 : 40;
      add('COMPLIANCE', 'SANCTIONS_PEP', exact ? 'FAIL' : 'REVIEW', `Possible matches: ${i.matches.length}, of which sanctions-related: ${sanctioned.length}`, i.matches);
      alerts.push({ rule: sanctioned.length ? 'SANCTIONS_MATCH' : 'PEP_MATCH', severity: exact ? 'CRITICAL' : 'HIGH', detail: i.matches.map((m) => `${m.name} (${m.score.toFixed(2)})`).join('; ') });
    }
  } else add('COMPLIANCE', 'SANCTIONS_PEP', 'PASS', 'Own accounts; the institution is screened at onboarding');

  if (i.usdValue === null) {
    risk += 60;
    add('COMPLIANCE', 'VALUATION', 'REVIEW', 'No reference rate, so thresholds could not be tested');
  } else {
    const T = p.reportingThresholdUsd;
    if (i.usdValue >= T) {
      risk += i.usdValue >= T * 10 ? 40 : 20;
      alerts.push({ rule: 'REPORTING_THRESHOLD', severity: 'LOW', detail: `${usd(i.usdValue)} is at or above ${usd(T)}` });
    }
    // Several sub-threshold amounts that together cross the threshold. The purpose is detection: never relax this quietly.
    const below = i.recent.map((r) => r.usdValue).filter((v): v is number => v !== null && v < T);
    const total = below.reduce((a, b) => a + b, i.usdValue);
    if (i.usdValue < T && below.length >= 1 && total >= T) {
      const structuring = below.length >= 2;
      risk += structuring ? 60 : 20;
      alerts.push({ rule: structuring ? 'POSSIBLE_STRUCTURING' : 'AGGREGATE_THRESHOLD', severity: structuring ? 'HIGH' : 'MEDIUM', detail: `${below.length + 1} sub-threshold transactions total ${usd(total)} in 24 hours` });
      add('COMPLIANCE', 'AGGREGATION', structuring ? 'REVIEW' : 'PASS', `${usd(total)} across ${below.length + 1} sub-threshold transactions`);
    } else add('COMPLIANCE', 'AGGREGATION', 'PASS', 'No aggregation pattern');
  }

  const lastHour = i.recent.filter((r) => i.now.getTime() - r.createdAt.getTime() < HOUR).length;
  if (lastHour >= 10) {
    risk += 40;
    alerts.push({ rule: 'VELOCITY', severity: 'MEDIUM', detail: `${lastHour + 1} transactions within one hour` });
  }
  add('COMPLIANCE', 'VELOCITY', lastHour >= 10 ? 'REVIEW' : 'PASS', `${lastHour + 1} in the last hour`);

  if (i.counterparty && i.now.getTime() - i.counterparty.approvedAt.getTime() < 24 * HOUR && (i.usdValue ?? Infinity) >= p.reportingThresholdUsd) {
    risk += 25;
    alerts.push({ rule: 'NEW_COUNTERPARTY', severity: 'LOW', detail: 'High-value transfer to a counterparty approved less than 24 hours ago' });
  }

  const riskScore = Math.min(risk, 100);
  add('COMPLIANCE', 'RISK_SCORE', riskScore >= p.riskHoldScore ? 'REVIEW' : 'PASS', `${riskScore} of 100; review at ${p.riskHoldScore}`);

  const worst = (o: CheckOutcome) => STAGES.find((s) => checks.some((c) => c.stage === s && c.outcome === o));
  const failed = worst('FAIL');
  const review = worst('REVIEW');
  return { checks, alerts, riskScore, outcome: failed ? 'FAIL' : review ? 'REVIEW' : 'PASS', stage: failed ?? review ?? 'COMPLIANCE' };
}
