# Staging run, 18 December 2026 (Milestone 4 delivery)

Direct application test (`adapters/nexus-app/run_app_test.py`, test package commit after `e1fb4a1` with the
runner reading the app's per-line `check` field) against the team's staging API, test organization "Test org".
130 open documents x 3 runs = 390 uploads, 4 in parallel.

| | Result |
|---|---|
| Verdict by the kit's rules | FAIL: 15 failed jobs, accuracy 85.61% (interval 69.7-98.4) |
| Cause of every failed job | Five plain-text files (`documents/holdout/*.txt`) refused at upload as an unsupported type |
| On the 124 documents the app accepts | 99.21% (interval 98.4-99.9), 8 wrong lines, all flagged |
| Unflagged errors | 0 |
| Lines offering a choice | 27 of 27 flagged |
| Lines flagged for review | 14.0% |
| Long packet (840 amounts) | 96.5% found, no wrong line |
| Non-documents | refused in 27 of 27 jobs |
| Time per upload | median 19.5 s, 95th percentile 83 s |
| Model that read them | `claude-opus-5-5`, prompt version `2026-11-16.1` (the team's report says the acceptance result was obtained with Gemini 3.8 Flash) |
| Tokens per upload | mean 4,289 in / 1,215 out; median 2,768 in / 501 out; the long packet 127,000 in / 50,000 out |

The team's claim of 99.24% with no unflagged error is reproduced for every file type the app accepts. The team
measured it through the code-level adapter, which reads `.txt` files directly; the deployed app refuses them.

- `score.txt`: output of `nexus_test.py score`. `score-details.txt`: every wrong line.
- `results.tar.gz`: the 390 result files.
