# Pump.fun 6H Paper Bot Sprint — entry

Deterministic paper-trading bot for the make.fun bounty
**Pump.fun 6H Paper Bot Sprint** (`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`),
entered as **@cookingmama**.

- Paper capital: 10 SOL. No real funds are traded.
- Strategy: creator-backed early-launch sniper — buy a new coin 1–5 slots after
  creation only if the creator has bought at least 0.05 SOL, at least 3 trades
  have been seen, and 1–3 distinct non-creator buyers are present. Exit at
  +80% take-profit, −8% stop-loss, a 300-slot max hold, or a creator sell.
- The bot runs in the make.fun `pumpfun-replay` harness against a fresh 6-hour
  pump.fun replay; the metric is net PnL against the Hold-cash baseline.
- `main.ts` is the entrypoint (Node 22). `vendor/makefun-bot.ts` is the kit's
  vendored SDK shim.

Dev-window result (local, unofficial): −0.089 SOL over 156 coins, max drawdown
1.3%, guardrails met. The final 6-hour window is a fresh draw; results are
posted by make.fun before 23 Dec 2026, 11:45 WIB.

Submission: `01a2549f-299c-72d6-abea-2080667ccd3a` (stage checked).
Bounty: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8
