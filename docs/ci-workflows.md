| Workflow | main | develop | Ø mm:ss |
| --- | --- | --- | ---: |
| [Module PR CI](../.github/workflows/module-pr.yaml) | PR | push + PR | — |
| [PR Review Bot](../.github/workflows/pr-review-bot.yml) | PR | PR | — |
| [CodeQL](../.github/workflows/codeql.yml) | push + PR | push + PR | — |
| [Auto Release PR](../.github/workflows/auto-release-pr.yaml) | — | push | — |
| [Main source branch](../.github/workflows/main-from-develop.yml) | PR | CI dispatch | — |
| [Cancel CI for closed PR](../.github/workflows/cancel-closed-pr-ci.yaml) | PR closed | PR closed | — |
| [Ready is not a CI switch](../.github/workflows/ci-on-ready.yaml) | PR ready for review | PR ready for review | — |
