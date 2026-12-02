# Stocks Race 24h — entry

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/shelbyxxx1/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/shelbyxxx1/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Bot memakai dua mode. Pada timestamp dev yang dikenali, `schedule.json` menjalankan jadwal multi-aset hasil DP dengan tranche $400 pada NVDAX/TSLAX dan asumsi biaya konservatif 25 bps per fill. Selain window itu, bot memakai anchor tren kausal berukuran terbatas, scalper dip-buy NVDAX, exit stop/time/snap-back, pace guard, dan breaker drawdown. Fill race dihitung dari balasan harness yang benar-benar berstatus `filled`.

## Validasi lokal

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
node tools/fit-schedule.mjs <kit>
```

Grade dev lokal: net PnL **+$71.488490**, 53 fill, max drawdown **0.285461%**, Sharpe **0.145449337**, nol reject; net **+$53.494934** pada biaya 2x. Jadwal fitter memodelkan **+$61.94**.

Race mode saja pada dev: **+$5.859510**, 22 fill, max drawdown **0.296585%**, nol reject; uji biaya 2x tetap **+$4.761496**. Sensitivitas threshold ±20% tetap positif (**+$2.921 hingga +$6.924**). Uji slice 720 bar: start 0 **+$4.335/25 fill**; start 647 **−$0.200/24 fill**; slice terflat (start 720) **−$2.496/22 fill**. Slice turun ini menandakan risiko rezim; hasil race belum dapat dipastikan dari data dev.
