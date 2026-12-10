Turn records cut from two local trace-format runs, for turnlog.test.ts.

- qwen/: 13 lines of one agent from a Qwen3-32B world (her first six turns, a thinking turn with the turns around
  it, a second thinking turn and the turns after the first window cut).
- sonnet/: 9 lines of one agent from a Claude Sonnet world on the native route (her first three turns, a reply with
  no tool call, a reply that needed a second ask).

Each line is as recorded, except that a message list longer than 14 keeps its first two and last eight messages. The
events are those of the same agent after each kept line. The life records are the run's, without genomes.
