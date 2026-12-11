# Pump.fun Paper Sprint — Fresh-Launch Flow Scalp

[![Pump.fun Paper Sprint](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/AndryXSad/pump-fun-paper-sprint-6h/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/AndryXSad/pump-fun-paper-sprint-6h/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) bounty on make.fun. It trades pump.fun bonding-curve tokens on a replay of Solana chain data — no real funds move.

## Strategy

Most pump.fun curves die within minutes of launch, so the bot only ever
buys a curve in its first seconds of life, only when the opening tape shows
real outside buyers stepping in, and only in a small fixed size (0.05 SOL,
capped at 1% of the curve's real SOL reserve). Every position is a scalp:
it leaves on a modest take-profit (+15%), a tight stop (-12%), a trailing
stop once up, immediately when the creator sells, or when it goes stale
(max 10 slots held). One buy per coin, no adds, no pyramiding.

Entry filters (all read off the batch stream):

- age 2–3 slots since the CreateEvent: old enough to have a tape, young
  enough that the launch is still the story;
- real SOL reserve between 0.2 and 30 SOL;
- the creator has not sold, and the creator's own buy in the create slot
  is at most 10 SOL;
- exactly 2 distinct non-creator buyers (a launch bundled across many
  wallets is a dump in disguise; a launch nobody buys is dead);
- net flow over the last 12 slots is positive (+0.01 SOL or more);
- price run-up from the create price is at most +300%;
- no single non-creator sell as large as 50% of the real reserve.

## Layout

- `main.ts` — the bot (entrypoint, run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, copied
  verbatim from the competition kit's SDK.

## Local results (dev window, kit grader)

Status: **HOLD — not submitted.** On the dev window the bot is
approximately break-even (net −0.0013 SOL, max drawdown 0.4%, 49 coins,
~14% win rate), but the kit's 20-copy stress test shows that result does
not reproduce: median −0.068 SOL per copy, 10th percentile −0.093 SOL,
90th percentile +0.032 SOL, only 3 of 20 copies in profit, and the dev
score sits above 17 of the 20 copies. The dev number leaned on this
window's particular coins — the same failure mode as the previous
6-hour paper-sprint round. Per the build brief, a single good dev number
is not a reason to submit; the entry is kept as a tested candidate only.

Full numbers, all variants tried, and the stress tables are in
`BUILD-REPORT.md` in the build directory.

## License

MIT — see [LICENSE](LICENSE).
