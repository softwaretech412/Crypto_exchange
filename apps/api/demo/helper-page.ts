import type { Person } from './seed.js';

const STEPS = [
  ['Tara Treasurer', 'Overview, then Banking and Wallets: all money in one place, with arrivals listed.'],
  ['Tara Treasurer', 'Transactions, new bank payment: USD 24,500 from the operating account to Sample Office Supplies. It stops and waits for someone else.'],
  ['Aaron Approver', 'Open that payment and approve it with a code. After about 30 seconds the simulated bank confirms it, and the page updates by itself.'],
  ['Tara Treasurer', 'Wallets, new withdrawal: 15,000 USDC from Treasury vault to Reserve vault, your own second wallet. Aaron approves it, and both balances change.'],
  ['Tara Treasurer', 'Look at the payment to Sanctioned Example Holdings: it was blocked, and the company is not told why.'],
  ['Olivia Officer', 'Compliance: Alerts shows the reason for the block. Under Holds, release the USD 250,000 payment. Under Needs review, close the payment the bank returned.'],
  ['Aaron and Bella', 'The released payment is above USD 100,000, so both must approve it.'],
  ['Umar Auditor', 'Reports and Settings: exports and the audit trail. There is no button to pay or approve.'],
];
export function helperPage(web: string, password: string, people: Person[]): string {
  const code = (i: number) => `<button class="code" data-i="${i}">······</button>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Demo sign-ins</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.5rem;border-bottom:1px solid #8886;vertical-align:top}button{font:600 1rem ui-monospace,monospace;padding:.25rem .5rem;cursor:pointer}.warn{border:2px solid #f2a600;border-radius:6px;padding:.75rem 1rem}li{margin:.4rem 0}</style>
<h1>Demo sign-ins</h1>
<p class="warn"><strong>For the presenter only.</strong> The company, people, bank, custodian and blockchain are all invented. No real money moves. Tell your audience so.</p>
<p>Open <a href="${web}/login" target="_blank" rel="noreferrer">${web}</a>. Everyone's password: <button data-copy>${password}</button></p>
<p>Codes change in <strong id="left">…</strong> seconds. Each code works once, so wait for the next one between signing in and approving. Click to copy.</p>
<table><tr><th>Person<th>Email<th>Code<th>What they do</tr>${people.map((p, i) => `<tr><td>${p.name}<td><button data-copy>${p.email}</button><td>${code(i)}<td>${p.does}</tr>`).join('')}</table>
<p>To be two people at once, use a normal window and a private window.</p>
<h2>Ten-minute tour</h2><ol>${STEPS.map(([who, what]) => `<li><strong>${who}:</strong> ${what}</li>`).join('')}</ol>
<p>To start again with fresh data, stop the demo with Ctrl+C and run <code>npm run demo</code>.</p>
<script>
document.addEventListener('click',e=>{const b=e.target.closest('button');if(b)navigator.clipboard.writeText(b.textContent)});
async function tick(){try{const r=await(await fetch('/codes')).json();left.textContent=r.left;document.querySelectorAll('.code').forEach(b=>{b.textContent=r.codes[b.dataset.i]})}catch{left.textContent='(demo stopped)'}}
tick();setInterval(tick,1000);
</script></html>`;
}
