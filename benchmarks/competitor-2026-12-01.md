# Competitor benchmark

- Date: 2026-12-01T05:22:56.299413+00:00
- Host: DESKTOP-Q3JG30O (Linux-6.18.58.1-microsoft-standard-WSL2-x86_64-with-glibc2.44, 8 logical CPUs)
- CPU: AMD Ryzen 7 5700U with Radeon Graphics
- Shrike: 0c71c3c236026769c49c9bddb16be55089c1682f
- Node: v24.21.0
- fallow: fallow 3.46.0
- knip: 6.47.0
- depcheck: 1.4.7
- ts-prune: 0.10.3
- ts-unused-exports: 11.0.1
- Rounds: 5 measured, 2 warmups
- Load average at start: (3.857421875, 4.302734375, 5.0595703125)

## Full scans

Median wall seconds. Ratios are competitor ÷ Shrike; above 1 means Shrike is faster.

| Fixture | Files | Shrike cold | Fallow cold | Knip cold | S/F cold | S/K cold | Shrike warm | Fallow warm | Knip cache | S/F warm | S/K warm | Shrike RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| portfolio | 23 | 0.325 | 0.538 | 1.700 | 1.65× | 5.23× | 0.224 | 0.451 | 1.266 | 2.02× | 5.66× | 71.3 |
| next-portfolio | 32 | 0.321 | 0.492 | 1.790 | 1.53× | 5.57× | 0.268 | 0.505 | 1.379 | 1.89× | 5.15× | 68.5 |
| markalvarez | 50 | 0.382 | 0.483 | 1.764 | 1.27× | 4.62× | 0.256 | 0.516 | 1.429 | 2.02× | 5.59× | 74.2 |
| accounteer | 676 | 1.390 | 1.064 | 5.588 | 0.77× | 4.02× | 0.697 | 1.077 | 2.179 | 1.55× | 3.13× | 146.8 |
| requo | 1680 | 3.358 | 2.124 | 10.566 | 0.63× | 3.15× | 1.182 | 1.624 | 2.910 | 1.37× | 2.46× | 283.8 |
| preact | 244 | 0.913 | 0.839 | 12.585 | 0.92× | 13.79× | 0.463 | 0.812 | 2.291 | 1.75× | 4.94× | 87.4 |
| fastify | 286 | 0.838 | 0.795 | 3.337 | 0.95× | 3.98× | 0.346 | 0.552 | 1.694 | 1.60× | 4.90× | 92.9 |
| zod | 174 | 0.706 | 0.642 | 3.040 | 0.91× | 4.31× | 0.302 | 0.544 | 1.437 | 1.80× | 4.76× | 86.9 |
| query | 993 | 2.920 | 7.211 | 10.549 | 2.47× | 3.61× | 1.330 | 7.245 | 2.633 | 5.45× | 1.98× | 135.7 |
| vite | 1451 | 5.449 | 5.462 | — | 1.00× | — | 2.417 | 5.062 | — | 2.09× | — | 144.1 |
| synthetic-1k | 1000 | 1.295 | 1.125 | 2.938 | 0.87× | 2.27× | 0.523 | 0.892 | 1.877 | 1.71× | 3.59× | 121.2 |
| synthetic-5k | 5000 | 6.857 | 3.691 | 10.835 | 0.54× | 1.58× | 1.918 | 2.424 | 4.150 | 1.26× | 2.16× | 360.3 |
| gt-overload | 4 | 0.362 | 0.654 | 1.979 | 1.81× | 5.47× | 0.304 | 0.557 | 1.994 | 1.83× | 6.55× | 65.6 |
| gt-sfc-monorepo | 17 | 0.396 | 0.844 | 2.790 | 2.13× | 7.05× | 0.239 | 0.566 | 1.659 | 2.37× | 6.94× | 65.8 |
| gt-delta-base | 3 | 0.253 | 0.442 | 1.379 | 1.75× | 5.46× | 0.230 | 0.444 | 1.344 | 1.93× | 5.84× | 65.3 |

A dash means the tool exited outside its finding convention or produced no
parseable report; that configuration is not compared.

## Engine

| Fixture | Files | Engine cold | Fallow cold | Ratio | Engine warm | Fallow warm | Ratio | Engine RSS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| portfolio | 23 | 0.107 | 0.538 | 5.01× | 0.019 | 0.451 | 24.22× | 15.0 |
| next-portfolio | 32 | 0.104 | 0.492 | 4.75× | 0.022 | 0.505 | 23.45× | 12.1 |
| markalvarez | 50 | 0.158 | 0.483 | 3.06× | 0.030 | 0.516 | 17.24× | 17.9 |
| accounteer | 676 | 1.102 | 1.064 | 0.97× | 0.225 | 1.077 | 4.79× | 84.6 |
| requo | 1680 | 2.660 | 2.124 | 0.80× | 0.517 | 1.624 | 3.14× | 205.2 |
| preact | 244 | 0.532 | 0.839 | 1.58× | 0.081 | 0.812 | 10.04× | 30.5 |
| fastify | 286 | 0.582 | 0.795 | 1.37× | 0.060 | 0.552 | 9.23× | 35.7 |
| zod | 174 | 0.464 | 0.642 | 1.38× | 0.053 | 0.544 | 10.36× | 29.8 |
| query | 993 | 1.927 | 7.211 | 3.74× | 0.314 | 7.245 | 23.11× | 73.0 |
| vite | 1451 | 3.355 | 5.462 | 1.63× | 0.380 | 5.062 | 13.32× | 79.7 |
| synthetic-1k | 1000 | 1.005 | 1.125 | 1.12× | 0.193 | 0.892 | 4.61× | 59.4 |
| synthetic-5k | 5000 | 5.018 | 3.691 | 0.74× | 0.879 | 2.424 | 2.76× | 264.7 |
| gt-overload | 4 | 0.041 | 0.654 | 15.86× | 0.016 | 0.557 | 35.49× | 9.2 |
| gt-sfc-monorepo | 17 | 0.080 | 0.844 | 10.54× | 0.017 | 0.566 | 32.80× | 9.6 |
| gt-delta-base | 3 | 0.030 | 0.442 | 14.53× | 0.013 | 0.444 | 33.83× | 9.0 |

## Narrow-scope tools

These tools do less work than a full scan: depcheck checks dependencies only; ts-prune and ts-unused-exports check exports only. Their times are context, not head-to-head full-scan results.

| Fixture | Files | Depcheck | ts-prune | ts-unused-exports |
|---|---:|---:|---:|---:|
| portfolio | 23 | 2.752 | 3.386 | 1.264 |
| next-portfolio | 32 | 2.573 | 5.984 | 1.177 |
| markalvarez | 50 | 3.325 | 6.467 | 1.344 |
| accounteer | 676 | 17.484 | 23.109 | 7.487 |
| requo | 1680 | 38.767 | 46.769 | 14.372 |
| preact | 244 | 6.027 | 0.984 | — |
| fastify | 286 | 9.621 | 0.940 | — |
| zod | 174 | 7.731 | 13.629 | 1.323 |
| query | 993 | 4.050 | 1.783 | 0.754 |
| vite | 1451 | 4.206 | 0.979 | — |
| synthetic-1k | 1000 | 1.892 | 1.080 | 0.715 |
| synthetic-5k | 5000 | 2.807 | 1.420 | 1.085 |
| gt-overload | 4 | 2.787 | 2.748 | 1.058 |
| gt-sfc-monorepo | 17 | 2.589 | 1.399 | — |
| gt-delta-base | 3 | 1.961 | 1.914 | 0.834 |

## PR delta (`--base`)

Only Shrike implements a base-commit delta. This measures the CLI pipeline on the committed base in the Git object database, the edited working tree, and the graph diff; `exact` requires the reported newly-dead symbols and files to equal the planted truth.

| Fixture | Base commit | Cold | Warm median | Warm p95 | RSS | Newly dead | Exact |
|---|---|---:|---:|---:|---:|---:|---:|
| gt-delta-base | 2c6de6286316 | 0.517 | 0.396 | 0.441 | 66.9 | 2 | yes |

## Validation

| Fixture | Tool | Config | Valid | Findings | Exit | Output bytes |
|---|---|---|---:|---:|---:|---:|
| portfolio | shrike-cli | cold | yes | 3 | 1 | 275501 |
| portfolio | shrike-cli | warm | yes | 3 | 1 | 275501 |
| portfolio | shrike-engine | cold | yes | 3 | 0 | 274081 |
| portfolio | shrike-engine | warm | yes | 3 | 0 | 274081 |
| portfolio | fallow | cold | yes | 2 | 1 | 4874 |
| portfolio | fallow | warm | yes | 2 | 1 | 4873 |
| portfolio | knip | cold | yes | 11 | 1 | 1953 |
| portfolio | knip | warm | yes | 11 | 1 | 1953 |
| portfolio | depcheck | cold | yes | 6 | 255 | 2000 |
| portfolio | ts-prune | cold | yes | 15 | 1 | 730 |
| portfolio | ts-unused-exports | cold | yes | 8 | 1 | 707 |
| next-portfolio | shrike-cli | cold | yes | 13 | 1 | 157556 |
| next-portfolio | shrike-cli | warm | yes | 13 | 1 | 157556 |
| next-portfolio | shrike-engine | cold | yes | 11 | 0 | 154960 |
| next-portfolio | shrike-engine | warm | yes | 11 | 0 | 154960 |
| next-portfolio | fallow | cold | yes | 3 | 1 | 4932 |
| next-portfolio | fallow | warm | yes | 3 | 1 | 4931 |
| next-portfolio | knip | cold | yes | 5 | 1 | 1375 |
| next-portfolio | knip | warm | yes | 5 | 1 | 1375 |
| next-portfolio | depcheck | cold | yes | 3 | 255 | 6814 |
| next-portfolio | ts-prune | cold | yes | 25 | 1 | 1179 |
| next-portfolio | ts-unused-exports | cold | yes | 11 | 1 | 1000 |
| markalvarez | shrike-cli | cold | yes | 45 | 1 | 651132 |
| markalvarez | shrike-cli | warm | yes | 45 | 1 | 651132 |
| markalvarez | shrike-engine | cold | yes | 45 | 0 | 643286 |
| markalvarez | shrike-engine | warm | yes | 45 | 0 | 643286 |
| markalvarez | fallow | cold | yes | 44 | 1 | 26330 |
| markalvarez | fallow | warm | yes | 44 | 1 | 26329 |
| markalvarez | knip | cold | yes | 48 | 1 | 6142 |
| markalvarez | knip | warm | yes | 48 | 1 | 6142 |
| markalvarez | depcheck | cold | yes | 5 | 255 | 9488 |
| markalvarez | ts-prune | cold | yes | 106 | 1 | 5979 |
| markalvarez | ts-unused-exports | cold | yes | 26 | 1 | 2874 |
| accounteer | shrike-cli | cold | yes | 198 | 1 | 7273910 |
| accounteer | shrike-cli | warm | yes | 198 | 1 | 7273910 |
| accounteer | shrike-engine | cold | yes | 197 | 0 | 7241746 |
| accounteer | shrike-engine | warm | yes | 197 | 0 | 7241746 |
| accounteer | fallow | cold | yes | 319 | 1 | 201834 |
| accounteer | fallow | warm | yes | 319 | 1 | 201834 |
| accounteer | knip | cold | yes | 380 | 1 | 63151 |
| accounteer | knip | warm | yes | 380 | 1 | 63151 |
| accounteer | depcheck | cold | yes | 2 | 255 | 120036 |
| accounteer | ts-prune | cold | yes | 736 | 1 | 42774 |
| accounteer | ts-unused-exports | cold | yes | 289 | 1 | 34479 |
| requo | shrike-cli | cold | yes | 800 | 1 | 20923591 |
| requo | shrike-cli | warm | yes | 800 | 1 | 20923591 |
| requo | shrike-engine | cold | yes | 795 | 0 | 20791680 |
| requo | shrike-engine | warm | yes | 795 | 0 | 20791680 |
| requo | fallow | cold | yes | 931 | 1 | 561155 |
| requo | fallow | warm | yes | 931 | 1 | 561154 |
| requo | knip | cold | yes | 1109 | 1 | 184987 |
| requo | knip | warm | yes | 1109 | 1 | 184815 |
| requo | depcheck | cold | yes | 7 | 255 | 381086 |
| requo | ts-prune | cold | yes | 1946 | 1 | 120855 |
| requo | ts-unused-exports | cold | yes | 712 | 1 | 83244 |
| preact | shrike-cli | cold | yes | 67 | 1 | 1359863 |
| preact | shrike-cli | warm | yes | 67 | 1 | 1359863 |
| preact | shrike-engine | cold | yes | 49 | 0 | 1346515 |
| preact | shrike-engine | warm | yes | 49 | 0 | 1346515 |
| preact | fallow | cold | yes | 41 | 1 | 40705 |
| preact | fallow | warm | yes | 41 | 1 | 40705 |
| preact | knip | cold | yes | 177 | 1 | 43723 |
| preact | knip | warm | yes | 177 | 1 | 43723 |
| preact | depcheck | cold | yes | 15 | 255 | 11254 |
| preact | ts-prune | cold | yes | 0 | 1 | 0 |
| preact | ts-unused-exports | cold | no | 0 | 2 | 0 |
| fastify | shrike-cli | cold | yes | 4 | 1 | 2097976 |
| fastify | shrike-cli | warm | yes | 4 | 1 | 2097976 |
| fastify | shrike-engine | cold | yes | 0 | 0 | 2096826 |
| fastify | shrike-engine | warm | yes | 0 | 0 | 2096826 |
| fastify | fallow | cold | yes | 20 | 1 | 27936 |
| fastify | fallow | warm | yes | 20 | 1 | 27936 |
| fastify | knip | cold | yes | 59 | 1 | 15047 |
| fastify | knip | warm | yes | 59 | 1 | 15047 |
| fastify | depcheck | cold | yes | 4 | 255 | 21263 |
| fastify | ts-prune | cold | yes | 0 | 1 | 0 |
| fastify | ts-unused-exports | cold | no | 0 | 2 | 0 |
| zod | shrike-cli | cold | yes | 21 | 1 | 1977444 |
| zod | shrike-cli | warm | yes | 21 | 1 | 1977444 |
| zod | shrike-engine | cold | yes | 17 | 0 | 1970915 |
| zod | shrike-engine | warm | yes | 17 | 0 | 1970915 |
| zod | fallow | cold | yes | 150 | 1 | 93518 |
| zod | fallow | warm | yes | 150 | 1 | 93518 |
| zod | knip | cold | yes | 119 | 1 | 13983 |
| zod | knip | warm | yes | 119 | 1 | 13983 |
| zod | depcheck | cold | yes | 5 | 255 | 8795 |
| zod | ts-prune | cold | yes | 14 | 1 | 915 |
| zod | ts-unused-exports | cold | yes | 2 | 1 | 375 |
| query | shrike-cli | cold | yes | 334 | 1 | 6022171 |
| query | shrike-cli | warm | yes | 334 | 1 | 6022171 |
| query | shrike-engine | cold | yes | 265 | 0 | 5894309 |
| query | shrike-engine | warm | yes | 265 | 0 | 5894309 |
| query | fallow | cold | yes | 151 | 1 | 127878 |
| query | fallow | warm | yes | 151 | 1 | 127878 |
| query | knip | cold | yes | 3 | 1 | 1054 |
| query | knip | warm | yes | 3 | 1 | 1054 |
| query | depcheck | cold | yes | 10 | 255 | 1408 |
| query | ts-prune | cold | yes | 2 | 1 | 61 |
| query | ts-unused-exports | cold | yes | 2 | 1 | 154 |
| vite | shrike-cli | cold | yes | 129 | 1 | 7447781 |
| vite | shrike-cli | warm | yes | 129 | 1 | 7447781 |
| vite | shrike-engine | cold | yes | 0 | 0 | 7417534 |
| vite | shrike-engine | warm | yes | 0 | 0 | 7417534 |
| vite | fallow | cold | yes | 545 | 1 | 611556 |
| vite | fallow | warm | yes | 545 | 1 | 611556 |
| vite | knip | cold | no | 1127 | 2 | 289643 |
| vite | knip | warm | no | 1127 | 2 | 289643 |
| vite | depcheck | cold | yes | 10 | 255 | 1630 |
| vite | ts-prune | cold | yes | 0 | 1 | 0 |
| vite | ts-unused-exports | cold | no | 0 | 2 | 0 |
| synthetic-1k | shrike-cli | cold | yes | 2152 | 1 | 7000743 |
| synthetic-1k | shrike-cli | warm | yes | 2152 | 1 | 7000743 |
| synthetic-1k | shrike-engine | cold | yes | 2151 | 0 | 6676245 |
| synthetic-1k | shrike-engine | warm | yes | 2151 | 0 | 6676245 |
| synthetic-1k | fallow | cold | yes | 2545 | 1 | 1296352 |
| synthetic-1k | fallow | warm | yes | 2545 | 1 | 1295956 |
| synthetic-1k | knip | cold | yes | 2556 | 1 | 429403 |
| synthetic-1k | knip | warm | yes | 2556 | 1 | 429403 |
| synthetic-1k | depcheck | cold | yes | 0 | 0 | 100 |
| synthetic-1k | ts-prune | cold | yes | 0 | 0 | 0 |
| synthetic-1k | ts-unused-exports | cold | yes | 0 | 0 | 30 |
| synthetic-5k | shrike-cli | cold | yes | 10952 | 1 | 38134626 |
| synthetic-5k | shrike-cli | warm | yes | 10952 | 1 | 38134626 |
| synthetic-5k | shrike-engine | cold | yes | 10951 | 0 | 36461060 |
| synthetic-5k | shrike-engine | warm | yes | 10951 | 0 | 36461060 |
| synthetic-5k | fallow | cold | yes | 12945 | 1 | 6598450 |
| synthetic-5k | fallow | warm | yes | 12945 | 1 | 6598054 |
| synthetic-5k | knip | cold | yes | 12956 | 1 | 2187325 |
| synthetic-5k | knip | warm | yes | 12956 | 1 | 2187325 |
| synthetic-5k | depcheck | cold | yes | 0 | 0 | 100 |
| synthetic-5k | ts-prune | cold | yes | 0 | 0 | 0 |
| synthetic-5k | ts-unused-exports | cold | yes | 0 | 0 | 30 |
| gt-overload | shrike-cli | cold | yes | 4 | 1 | 12253 |
| gt-overload | shrike-cli | warm | yes | 4 | 1 | 12253 |
| gt-overload | shrike-engine | cold | yes | 3 | 0 | 11432 |
| gt-overload | shrike-engine | warm | yes | 3 | 0 | 11432 |
| gt-overload | fallow | cold | yes | 3 | 1 | 5121 |
| gt-overload | fallow | warm | yes | 3 | 1 | 5121 |
| gt-overload | knip | cold | yes | 3 | 1 | 959 |
| gt-overload | knip | warm | yes | 3 | 1 | 959 |
| gt-overload | depcheck | cold | yes | 2 | 255 | 119 |
| gt-overload | ts-prune | cold | yes | 5 | 1 | 164 |
| gt-overload | ts-unused-exports | cold | yes | 3 | 1 | 244 |
| gt-sfc-monorepo | shrike-cli | cold | yes | 6 | 1 | 31117 |
| gt-sfc-monorepo | shrike-cli | warm | yes | 6 | 1 | 31117 |
| gt-sfc-monorepo | shrike-engine | cold | yes | 6 | 0 | 30335 |
| gt-sfc-monorepo | shrike-engine | warm | yes | 6 | 0 | 30335 |
| gt-sfc-monorepo | fallow | cold | yes | 4 | 1 | 5605 |
| gt-sfc-monorepo | fallow | warm | yes | 4 | 1 | 5604 |
| gt-sfc-monorepo | knip | cold | yes | 8 | 1 | 1834 |
| gt-sfc-monorepo | knip | warm | yes | 8 | 1 | 1834 |
| gt-sfc-monorepo | depcheck | cold | yes | 0 | 0 | 100 |
| gt-sfc-monorepo | ts-prune | cold | yes | 0 | 1 | 0 |
| gt-sfc-monorepo | ts-unused-exports | cold | no | 0 | 2 | 0 |
| gt-delta-base | shrike-cli | cold | yes | 3 | 1 | 6382 |
| gt-delta-base | shrike-cli | warm | yes | 3 | 1 | 6382 |
| gt-delta-base | shrike-engine | cold | yes | 2 | 0 | 5690 |
| gt-delta-base | shrike-engine | warm | yes | 2 | 0 | 5690 |
| gt-delta-base | fallow | cold | yes | 2 | 1 | 4608 |
| gt-delta-base | fallow | warm | yes | 2 | 1 | 4608 |
| gt-delta-base | knip | cold | yes | 2 | 1 | 639 |
| gt-delta-base | knip | warm | yes | 2 | 1 | 639 |
| gt-delta-base | depcheck | cold | yes | 2 | 255 | 119 |
| gt-delta-base | ts-prune | cold | yes | 2 | 1 | 54 |
| gt-delta-base | ts-unused-exports | cold | yes | 2 | 1 | 164 |
