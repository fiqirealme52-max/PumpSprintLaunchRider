[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/fiqirealme52-max/PumpSprintLaunchRider/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/fiqirealme52-max/PumpSprintLaunchRider/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

# Launch Rider: early-curve entries, fast mechanical exits

A deterministic pump.fun bonding-curve bot for the `agent-fun/replay/v2`
paper-trading harness (10 SOL paper capital, at most 5 open positions, one
batch's buys on a mint capped at 1% of its real SOL reserve, 2-slot latency).

## Idea

The cheapest seat on a pump.fun coin is the first handful of slots after its
CreateEvent, before a crowd reprices the curve. Buying into an already
crowded curve means buying somebody else's exit, so this bot only enters
while the price is still close to the create price and only a few distinct
non-creator wallets have bought. A strict rug filter — a small creator buy
and a creator who has never sold — is what separates a small, fee-sized loss
from a catastrophic one. Because a fresh curve has almost no real reserve,
the 1%-of-reserve order cap makes any single early order tiny, so the bot
accumulates toward a target stake over consecutive batches while the coin
keeps passing the entry filter. Exits are fast and mechanical; selling back
into the curve is always possible before completion, so a coin that does
nothing costs roughly the round-trip fees instead of the whole stake.

## Entry filter (all must hold)

- Mint age at most 20 slots since its CreateEvent.
- Between 2 and 5 distinct non-creator buyers so far.
- Creator's total buy at most 1.25 SOL, and the creator has never sold.
- Price between 1.00x and 1.27x the create price.
- Real SOL reserve at least 2.35 SOL (proven demand, and the order cap is
  then large enough to matter).
- Candidates are ranked by price ratio plus a small crowd penalty; the
  thinnest, cheapest curves are taken first.

## Position building

- Accumulate toward a 0.21 SOL stake, one capped order per batch, while the
  mint is at most 60 slots old, the price is at most 1.8x create, at most 14
  distinct buyers have appeared, and the creator still has not sold.
- Add-ons beyond the target stake to already-winning positions were tested
  and disabled: in the dev window they reliably hurt, because the blended
  cost basis rises and positions then sit to their maximum age instead of
  hitting take-profit, tying up one of the five position slots.

## Exits (first trigger wins, whole position)

- Creator sells: exit immediately.
- Take-profit at an estimated +18% return (constant-product sell proceeds,
  less protocol+creator fees, over recorded cost).
- Trailing exit: once the peak estimated return reaches +12%, exit if it
  falls 8 points below the peak.
- Stop-loss at an estimated -12% return.
- Maximum holding age of 50 slots from the first buy order.
- Stale curve: no trade for 25 slots and the position is not up 10%.

Buy orders tolerate 1200 bps of slippage (a price that ran away during the
2-slot latency is skipped); sell orders tolerate 10000 bps so an exit is
never refused for price movement. A mint is never re-entered after exit.

## Dev-window result (grade-local, process driver)

Exact figures from `grade-local` on the published dev window:

- Net PnL: **+0.228302785 SOL** (return +0.022830278)
- 90% interval: -0.201365022 .. +0.747709317 SOL
- 305 fills over 56 coins, 56 round trips, win rate 0.214285714
- Max drawdown: 0.012911852
- Fees: 0.192639506 SOL curve + 0.033285000 SOL tx; net PnL at 2x fees
  +0.111427726 SOL
- Top 3 coins made 74% of the gains; without them net PnL is -0.22 SOL
- Guardrails met: 56 coins hold a round trip of at least 0.01 SOL
  (minimum 20), drawdown far below the 50% cap

The interval crossing zero and the top-3 concentration are stated plainly:
most of the edge comes from a few coins, which is the nature of launch
riding, and the final window is unseen data.

## Tuning notes

Parameters were tuned one dimension at a time on the dev window, and the
chosen values sit in the middle of plateaus rather than on spikes:

- Price-ratio ceiling is the sharpest filter: 1.22 / 1.26 / 1.27 / 1.28 /
  1.30 gave +0.202 / +0.246 / +0.239 / +0.216 / +0.128 SOL, while 1.40
  collapsed to -0.116 SOL (buying an already-pumped curve).
- Target stake 0.15 / 0.18 / 0.21 / 0.25 SOL gave +0.184 / +0.208 /
  +0.228 / +0.232 SOL; 0.30 SOL fell off a cliff to -0.062 SOL, so 0.21
  was chosen over the peak.
- Real-reserve floor 2.2 / 2.35 / 2.5 SOL gave +0.199 (60 coins) /
  +0.184 (56) / +0.239 (48); the middle value keeps the coin count high.
- Take-profit 14% / 18% / 25% gave +0.074 / +0.139 / +0.106 SOL at an
  earlier configuration; holding-age caps of 35 / 50 / 65 slots all stayed
  between +0.111 and +0.139 SOL.
- Looser early versions lost heavily: the first build (30-slot entry age,
  up to 7 buyers, 1.45x price ceiling, 180-slot holds, 60% take-profit)
  finished at -1.104 SOL over 245 coins. Selectivity and fast exits, not
  trade count, produced the positive result.

## Running

No build step and no dependencies beyond the vendored harness shim:

```
node main.ts
```

The bot speaks the replay protocol on stdin/stdout (diagnostics, if any, go
to stderr). It is deterministic: decisions depend only on batch slots,
events and account state — no clock, no randomness, no network — so two
executions produce identical action logs. This was verified directly: two
consecutive `grade-local` runs of the final build both finished at
+0.228302785 SOL with the same action-log SHA-256
(`1b3b00af6d00056b67cd37b579f2edbd699cb592d4be841b615961b5c7ec1e10`), and
the grader's own L1 regrade reproduced the result byte for byte.

## Layout

- `main.ts` — entry point wiring the strategy to the harness shim.
- `strategy.ts` — the launch-rider strategy and its parameters.
- `vendor/makefun-bot.ts` — vendored harness shim (not authored here).
- `LICENSE` — MIT.
