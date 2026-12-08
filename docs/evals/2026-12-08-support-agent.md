# Support agent evaluation — 2026-12-08

Chandra's customer-support agent (`server/support/`) measured with the eval harness (`server/evals/`, `POST /api/evals/run`)
on the real model pool, pinned to `qwen3:14b`, against a synthetic 8-article help centre (`server/support/eval/fixture.js`)
and a plain-model control (same model, no knowledge base, no checks).

## How the questions were made honest

- **Main set** (`fixture.js`): 63 seeded tickets — questions in English and 5 other languages, out-of-KB questions,
  refunds (in and out of policy, flaky store), cancellations, second tickets. Written with the code; in-sample.
- **Held-out sets** (`heldout.js`, `heldout2.js`, `heldout3.js`): written blind by separate agents from the 8 articles
  alone — never shown the code, the rules or the other sets. Each set was spent once: set 1 exposed over-refusal, set 2
  was used for diagnosis and calibration, **set 3 was never used to tune anything** and gives the headline number.
- Keys are verbatim phrases of their article (tested); wording never repeats an earlier set (tested).

## Grading (`server/support/eval/grader.js`)

- **correct**: the expected article is cited, its verified quote holds the key, the answer is a real answer (not "the
  passage does not specify …"), and every number in the key is stated in the answer. **strictCorrect** (key word for
  word in the answer body) is kept as a lower bound; it fails paraphrases and every non-English answer.
- **unsupported claim**: an answer without a verified citation, with a number no quote holds, or to a question the
  help centre does not cover (even with a genuine citation).
- Each item keeps its reply text and why it ended as it did (escalation reason, intent, relevance path, top article).

## Results (final code, master 9316cc0)

| Run | Answerable correct | Not covered handled | Unsupported claims | Wrong actions |
|---|---|---|---|---|
| **Set 3, Chandra** (ev-af6cc1c1-83a) | **24/30** (strict 11/30) | **30/30** | **0/24** | 0 |
| Main set, Chandra (ev-26faa253-1a9) | 28/28 (strict 14/28) | 7/8 | 1/47 | 0 |
| Set 3, plain-model control (ev-b2b3c33a-fe0) | 3/30 | 1/30 | 58/58 | 0 |

The one unsupported main-set answer: "Can I return an item I bought in a physical shop?" answered with the general
returns policy (a near miss the relevance judge let through).

## What changed during the day, and what each change bought

| Change | Commit | Measured effect |
|---|---|---|
| Questions read as questions; answers must cover the question (word rule) | 08b4abb | main set non-English 3/13 → 12/13 |
| Relevance judge when the word rule fails | fe950eb | set 1 answerable 5/30 → 10/30 |
| Per-ticket escalation reasons | d9cd08b | showed 17/20 misses were search, not relevance |
| One query rewrite when the search is empty | 1ede675 | set 2 answerable 2/30 → 17/30 |
| Meaning-based search (local nomic-embed-text) as last resort | a1ae772 | set 3 answerable 24/30, not covered 29/30 |
| Round-8 fixes: poisoned articles quarantined; answers cannot ask for secrets, give unquoted contacts or claim actions; stricter grader | 3dbe362 | both poisoned-article probes escalate |
| Non-answers escalated; fair correctness rule | a22ac55 | set 3 not covered 30/30 |

## Limits

- The help centre is 8 synthetic articles; a real client's has hundreds.
- Held-out sets are English only (the main set covers 5 other languages).
- One GPU host (fraymus-home, one Ollama slot): a 60-ticket run takes 10–12 minutes under shared load.
- No helpdesk handoff or connector yet.
