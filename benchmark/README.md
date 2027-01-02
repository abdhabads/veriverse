# Accuracy test

Compares VeriVerse's verdicts with verdicts that human fact-checkers have already published.

## Two ways of testing

- **Normal (`open`)**: all sources allowed, as people use the site.
- **Hard (`blocked`)**: known fact-checkers and the original publisher are left out. Otherwise VeriVerse could find the original fact-check and copy its answer.

The AI model in use cannot stop its search from reading a site. So the hard test removes those sites afterwards, then counts only sources whose own page was opened and gave an exact quote for or against the claim. This makes it stricter than the live site, because pages that cannot be opened do not count. Two leaks remain: other sites that republish a fact-check, and the search choosing pages after reading one.

## The two methods

- **AI judge** (`lib/claimJudge.ts`): decides verdicts on the live site. It reads the pages together, splits the claim into questions, and names the numbered sentences it relies on. It needs one from a recognised source, or from two separate publishers, before it can say true or false.
- **Source scoring** (`lib/trustAssessment.ts`): scores each source and combines the scores. The live site uses it only when the judge fails or is switched off with `CLAIM_JUDGE_ENABLED=false`.

The judge replaced source scoring after this test on the 44 new claims, 23 December 2026. The rule was set beforehand: more right answers in both tests, with no more wrong ones.

| 40 true or false claims | Normal: right / wrong / no answer | Hard: right / wrong / no answer |
|---|---|---|
| Source scoring | 21 / 2 / 17 | 20 / 4 / 16 |
| AI judge | 31 / 1 / 8 | 31 / 2 / 7 |

The run was split when credit ran out: N01 to N23 from the first part, N24 to N44 from the second. A few judge answers in the hard test mention fact-checks, so that score may be slightly generous.

**These figures are for version 1 of the judge.** Version 2 has not been measured yet. It takes a second look at every clear verdict and withdraws it when its own quotes do not prove it, so expect fewer wrong answers and more "no answer". It also reads a claim in another language in English, and searches in both.

## How verdicts are compared

| VeriVerse says | Counts as |
|---|---|
| Well Supported, Weakly Supported | true |
| Contradicted | false |
| Contested | mixed |
| Insufficient Evidence | no answer |

Human labels are `true` (True, Mostly True, Correct, Mostly Correct), `false` (False, Incorrect) or `mixed` (Misleading). Mixed claims are listed but not scored. Every rate is shown with its 95% range.

## The claims

`pilot-claims.csv` has 24 claims: 10 true, 10 false, 4 mixed. Each was reworded into one neutral sentence, with dates added where the answer depends on them. The verdict and link are the publisher's own.

**The pilot is for fixing the test and the system. Do not publish its score as VeriVerse's accuracy.** The published figure must come from separate claims that were never used to adjust anything.

`new-claims.csv` has 44 claims for comparing methods fairly: 20 true, 20 false, 4 mixed, from Africa Check, FactCheckHub, Dubawa and PesaCheck. **Do not adjust the system to fit them.** Once their results have been used to change anything, they count as pilot claims and a fresh set is needed. Where only the month of publication was known, only the month is given.

`hausa-claims.csv` has 10 of the pilot claims in Hausa: 5 true, 5 false. Compare its score with the same claims in English. Like the pilot, it is for fixing things, not for publishing. On 2 January 2027 six of them were checked by hand on the live site. All six verdicts were right, but the quotes properly showed only one, so **a right verdict is not enough: read the quotes too.**

Some labels can be disputed. In the pilot, P02 (budget deficit) was rated true, but the official pages VeriVerse found give different figures. Labels stay as published, so a "wrong" answer is a reason to look, not proof of a mistake.

Limits: most claims come from three publishers and concern Nigeria, and facts may have changed since the fact-check. The test starts from a clean claim, so it does not measure how well VeriVerse pulls a claim out of a longer post.

## Running it

In GitHub: **Actions > Accuracy test > Run workflow**. It needs two repository secrets, `OPENAI_API_KEY` and `OPENAI_TEXT_MODEL` (the same model the live site uses). Start with 3 claims. If the account runs out of credit, the test stops and says which claim to start from next.
