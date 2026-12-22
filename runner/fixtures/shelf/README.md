# Shelf

Synthetic project for Neon's lots (fixture A: the backlog lives in a Markdown specification).
Shelf is a fictional reading-list CLI: nothing here is a real product, account or data.

- `docs/spec.md`: the specification the planner works from.
- `src/`, `test/`: TypeScript run by Node.js 24 as is, tested with `node --test`; no dependency to install.
- `scripts/lint.mjs`: the lint check.
- `.neon/config.json`: the repository contract v2; `.neon/roles/planner/ROLE.md` adds project guidance to the planner.
