# Accuracy test

Compares VeriVerse's verdicts with verdicts that human fact-checkers have already published.

## Two ways of testing

- **Normal (`open`)**: all sources allowed, as people use the site.
- **Hard (`blocked`)**: known fact-checkers and the original publisher are left out. Otherwise VeriVerse could find the original fact-check and copy its answer.

The AI model in use cannot stop its search from reading a site. So the hard test removes those sites afterwards, then counts only sources whose own page was opened and gave an exact quote for or against the claim. This makes it stricter than the live site, because pages that cannot be opened do not count. Two leaks remain: other sites that republish a fact-check, and the search choosing pages after reading one.

## The AI judge (trial)

Every claim is also given to a second method that the live site does not use. The site scores each source and combines the scores. The judge reads the same pages together, splits the claim into questions, and gives one verdict. Sentences are numbered, so it names the ones it relies on and the code copies them. It needs one from a recognised source, or from two separate publishers, before it can say true or false.

It should replace the site's method only if it does better on claims that neither method was adjusted on.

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

Some labels can be disputed. In the pilot, P02 (budget deficit) was rated true, but the official pages VeriVerse found give different figures. Labels stay as published, so a "wrong" answer is a reason to look, not proof of a mistake.

Limits: most claims come from three publishers and concern Nigeria, and facts may have changed since the fact-check. The test starts from a clean claim, so it does not measure how well VeriVerse pulls a claim out of a longer post.

## Running it

In GitHub: **Actions > Accuracy test > Run workflow**. It needs two repository secrets, `OPENAI_API_KEY` and `OPENAI_TEXT_MODEL` (the same model the live site uses). Start with 3 claims. If the account runs out of credit, the test stops and says which claim to start from next.
