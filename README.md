# mf-stocks-race-24h-01

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400/rank/kitworks-lab/mf-stocks-race-24h-01)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![score](https://make.fun/badge/stocks-race-24h-20261202-0400/score/kitworks-lab/mf-stocks-race-24h-01)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![status](https://make.fun/badge/stocks-race-24h-20261202-0400/status/kitworks-lab/mf-stocks-race-24h-01)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Zero-dependency deterministic TypeScript (
ode main.ts) trading bot for the [make.fun 24-Hour Tokenized Stock Trading Race](https://make.fun/bounty/stocks-race-24h-20261202-0400) (gent-fun/bars-replay/v1, trading NVDAX, QQQX, SPYX, TSLAX against USDC on Solana Raydium CLMM pools).

## Architecture

- main.ts — NDJSON ars-replay/v1 entrypoint and deterministic replay loop
- src/ — Zero-dependency market indicators, cross-asset regime & relative-strength signal engine, execution pacing, and risk management
- endor/makefun-bars.ts — Official kit protocol SDK shim (byte-identical)

## License

MIT
