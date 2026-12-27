# Meridian Prediction Desk

[![make.fun](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/c/predicted-predictions-week-01)
[![Rank](https://make.fun/badge/predicted-predictions-week-01/hioraeriska/meridian-prediction-desk-v3/rank.svg)](https://make.fun/c/predicted-predictions-week-01)
[![Reward](https://make.fun/badge/predicted-predictions-week-01/hioraeriska/meridian-prediction-desk-v3/reward.svg)](https://make.fun/c/predicted-predictions-week-01)

Live prediction-market bot for the make.fun
[predicted-predictions-week-01](https://make.fun/c/predicted-predictions-week-01)
race on predicted.gg, scored by MPPM at gamma = 10 over the seven-day
window (2026-12-26T23:47Z to 2027-01-02T23:47Z).

## Strategy

Convergence-yield basket over 25 near-certain binary contracts (Dec-31
political favorites, ceasefires, and five BTC barrier contracts priced by
the reflection principle from live spot):

- A 5-contract probe fill discovers the real ask; a main position is only
  opened when `edge = p - ask >= 0.006`, `ask <= 0.992`, and the ask is not
  suspiciously far below `p` (`ask >= p - 0.07`, adverse-selection guard).
- Size by edge: `frac = min(0.05, 0.018 + 1.6 * edge)` of equity, with
  cluster caps (cuba/iran/btc 10%, us 9%, ru 7%) and a 65% total cap.
- Resting bids start at `ask - 0.004` and ladder up `+0.004` every
  12 minutes toward the reserve price `p - 0.006`.
- Exits on convergence (`mark >= 0.9975`) or adverse marks
  (`cost - mark > 0.18`); buys halt at -3% drawdown, flatten at -5%;
  a fee guard stops new buys once fees exceed 0.2% of equity.
- 60-second cycle; persistent state keeps the order counter, probes,
  mains, exits, learned venue ticks, and dead symbols across restarts.

## Execution integrity

- Every order carries `client_order_id = mf1.<commit8>.<n>` with a
  persistent monotonic counter that continues from the saved state.
- All orders go through one central `placeOrder`: a 422 price-step reply
  teaches the venue tick for that symbol (persisted), then retries exactly
  once with the price rounded to the tick (buy floor, sell ceil). A 422
  `unknown_symbol` reply marks the symbol dead in persistent state and it
  is never retried.
- Each cycle reconciles account, positions, and open orders before placing
  anything: resting mains are adopted instead of duplicated, duplicates
  are cancelled, filled mains close out, and finished probes never repeat.

## Layout

- `bot.mjs` — the live bot (Node 22, no dependencies). Env: `AGENT_FILE`
  (predicted.gg agent JSON with the API key, never committed),
  `RACE_COMMIT8` (first 8 hex of the submitted commit), `BOT_STATE`
  (persistent state file path).
- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` from `/bot` to
  `/output` deterministically.
- `PREDICTED.json` — bind-by-receipt file tying the predicted.gg agent to
  this entry.

## License

MIT — see `LICENSE`.
