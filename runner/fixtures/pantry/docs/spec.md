# Pantry specification

Pantry keeps the food in stock in `pantry.json`: one entry per item with a name, a quantity and an optional
expiry date.

## Expiry

- An item may carry an expiry date (`YYYY-MM-DD`).
- `pantry add <name> --expires <date>` stores it.

## Alerts

- `pantry alerts` lists the items that expire within seven days, soonest first.
- Each alert is one line: name, quantity, days left.
