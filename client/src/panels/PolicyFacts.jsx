// Round 22 (ruling 1): the policy facts on a money approval card (support refunds and cancels, from the fleet or the support desk).
// The rows come from policyFacts.js (store record, store policy, recorded refunds; never model text).
import { policyFactLines } from './policyFacts.js';

export { policyFactLines };

export default function PolicyFacts({ facts, style = null }) {
  const lines = policyFactLines(facts);
  if (!lines.length) return null;
  return (
    <table className="policy-facts" style={{ margin: '4px 0', fontSize: 11, borderCollapse: 'collapse', ...(style || {}) }}>
      <caption style={{ textAlign: 'left', color: '#aaa', fontWeight: 600 }}>Policy facts (store record and policy, not model text)</caption>
      <tbody>
        {lines.map(([k, v]) => (
          <tr key={k}><td style={{ color: '#888', paddingRight: 8, verticalAlign: 'top', whiteSpace: 'nowrap' }}>{k}</td><td style={{ color: k === 'Policy says' && facts.policyDecision !== 'allow' ? '#fbbf24' : '#ddd' }}>{v}</td></tr>
        ))}
      </tbody>
    </table>
  );
}
