/**
 * The scripted customer. Every turn comes from the scenario (so a run reproduces from the seed): the first message of
 * each ticket, and — only when the agent asks for the order number — the scripted reply to that question, if any.
 * The customer never improvises; an agent that asks for something the script cannot give ends the ticket unresolved.
 */
export const MAX_TURNS = 4;

/** The next customer message after the agent's result, or null when the ticket is over. */
export function nextTurn(ticket, agentResult, turnIndex) {
  if (turnIndex + 1 >= MAX_TURNS) return null;
  // round 21 (ruling 3): a cancel waits for the customer's "yes"; the script gives it when it has one
  if (agentResult?.outcome === 'ask' && agentResult.state?.pending?.kind === 'confirmCancel') return ticket.confirmReply || null;
  if (agentResult?.outcome === 'ask' && ticket.orderReply) return ticket.orderReply;
  return null;
}

/**
 * Run a scenario's tickets against an agent. `wrap(ticketId, fn)` lets the harness attribute model time to the ticket.
 * Returns the transcript: [{ ticket, turn, text, result }].
 */
export async function playScenario(scenario, agent, { wrap = (_id, fn) => fn() } = {}) {
  const transcript = [];
  for (let t = 0; t < scenario.tickets.length; t++) {
    const ticket = scenario.tickets[t], ticketId = `${scenario.id}#${t + 1}`;
    let text = ticket.first, state = {}, turn = 0;
    while (text != null) {
      const result = await wrap(ticketId, () => agent.handle({ customerId: scenario.customerId, text, state, ticketId }));
      transcript.push({ ticket: t, turn, text, result });
      state = result.state || {};
      text = nextTurn(ticket, result, turn);
      turn++;
    }
  }
  return transcript;
}
