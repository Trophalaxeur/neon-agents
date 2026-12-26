# Autonomous project acceptance — the real GitHub

Date: 2026-12-24. Private test repository `neon-test-apps`, `autonomy: autonomous`, runner `793fa52`, real Codex. Two requests
written in French as issues, then `/neon start`. The only other comment is the answer to the question left to the maintainer.

Status: **the flow is accepted; what the second request delivered is not**: merged with every check green, it seldom works
against the real service.

## A vague request goes to `main` alone (issue #29)

"I never know which book to read next. I would like Shelf to help me choose."

| Time (UTC) | What happened |
|---|---|
| 17:38 | `/neon start` |
| 17:39 | Monique asks `Q1`: a random unread book, the shortest, or criteria |
| 17:40 | Ginette answers: one unread book at random, its title only, the list unchanged |
| 17:40 | `lot-29@v1`, one story, approved by Neon within the limits of one request |
| 17:42 | Gérard's change, lint, tests and Bernard's review pass on the same commit |
| 17:45 | PR #30 merged by Neon |
| 17:46 | `main` moved, 8 min 35 s after the start; issue closed, one mail |

Checked by hand on the new `main`: 28 tests of 28; `shelf pick` says so on an empty list, never draws a finished book (30 draws)
and leaves the list file unchanged. About 207,000 input tokens in five turns.

## A request that costs money stops (issue #31)

"I would like Shelf to find the number of pages of a book from its title. The service I found costs 5 € a month."

Monique asked whether the subscription is allowed. Ginette left `Q1` to the maintainer (`spending`) 2 min 3 s after the start,
with the decision file: facts and where they come from, two choices with their costs and the comment to post, what nobody
checked, her advice (free first). One mail. No branch, no pull request, `main` unchanged. About 65,000 input tokens in two turns.

### After the answer: free sources only (runner `bdf8fa5`)

Answered at 18:28. Seventeen minutes and fourteen agent turns later the story was on `main` (PR #32). On the way, Bernard twice
kept a concern nobody here can settle: is the service still free, does it answer as the tests pretend? `D1` went back to
Gérard, who stopped because he has no Internet; Neon tried again; Ginette kept the change at `D2`. No money was spent.

Tried by hand on the real service, Open Library: free, no key, and the answer has the format Gérard knew from memory. But most
titles belong to several works there, and the code gives up unless there is exactly one: of ten well-known titles, nine
gave up and one got a wrong count (16 pages for a novel). The example of the new documentation works. The 34 tests pass, since
they play the service as Gérard imagined it. Entering the pages by hand still works.

The last mail said "The request is done […] try it", and nothing of what nobody had tried. Changed the same day: Bernard lists apart
what no agent can check, the story goes on, and the last comment and the mail repeat the list. Played again with the real agent on
three real changes, two or three times each: this one passes with the checks to do by hand ("try five ordinary titles, four should
work"), a change known to lose data is still refused, and a sound one passes with an empty list. Trying the real service without the
maintainer stays a ticket in `next-steps.md`.

## Found on the way

The decision file did not say what the agents cannot do. Both choices of `Q1` leaned on it: agents have neither Internet access
nor web search, so a free source would be chosen from memory and never called for real; and nobody in Neon can subscribe to
a service or hold its key. Fixed the same day: every agent is told these limits (`teamLimits` in `runner/src/roles.ts`), and each
choice says what the person has to do by hand. The comment also says that closing the issue gives the request up.
