# Application acceptance — looked at, then online

Date: 2026-12-24. Private test repository `neon-test-apps`, `autonomy: autonomous`, runner `94f0bde`, real Codex, real browser. The
contract had just received its `app` block; no server existed yet. One request written in French as an issue, then `/neon start`.
Nobody commented after that.

Status: **accepted**, but for one point: Ginette had no fault to find in this request. Her eye for faults rests on the seven trials below.

## A page for the reading list (issue #34)

"I would like to use Shelf in my browser": the list, unread books first, a form to add one, a button to mark one as finished.

| Time (UTC) | What happened |
|---|---|
| 20:52 | `/neon start` |
| 20:55 | `lot-34@v1`, three stories: see the list, add a book, finish a book. Approved by Neon |
| 21:02 | US1: Ginette cannot conclude (`D1`): nothing on the page adds a book yet, so she only saw an empty list. She keeps the change |
| 21:05 | US1 merged (PR #38) |
| 21:14 | US2 ready after one correction: Bernard saw that the first book ever added failed with an error 500. Ginette passes it |
| 21:20 | US3 ready at the first try; Ginette passes it |
| 21:22 | `main` moved |
| 21:23 | The version is tried on empty data, then online, 5 s after the controller asked |
| 21:24 | Issue closed with the address, one mail; 32 min after the start |

28 agent turns, 1.5 million tokens, cache included. Seven `visit` and seven `look` turns of them are Ginette's, second tries and
corrected versions included.

Checked by hand from another machine of the LAN, in Chrome, with a client certificate: two books added, one marked as finished, both
still there after a reload and after a restart of the service. Without a certificate the connection is refused; an unknown
name gets "No application answers here." The 39 tests of the new `main` pass.

## The fault that was laid on purpose

The style sheet given with the contract took the colour of the buttons from a variable that does not exist: white text on white. Gérard
corrected it while he wrote US2, before any look. So this request does not show Ginette refusing a visible fault. Seven changes played
before the installation do, with the same roles, browser and image: four faults seen (an invisible button, two texts on top of each other, a
wrong count, a diagonal that does not win) and three sound pages passed.

## Found on the way

- **The limits of the containers were not applied.** Under systemd, rootless Podman started every agent and every check without its
  memory, CPU and process limits, and said nothing. `DelegateSubgroup` in the unit gives them back; read on the host during this
  request: 2 GB, two CPUs and 128 processes for an agent, 512 MB for the application.
- `unclear` for what a browser cannot bring about, as in US1: ticket in `next-steps.md`.
- A commit made on `main` by hand leaves `neon/integration` behind, and the next promotion would then wait for the maintainer. It was
  moved forward by hand before this request: ticket too.
