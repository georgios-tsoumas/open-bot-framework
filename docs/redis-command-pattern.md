# Atomic Redis command pattern

Business services call named, typed operations in `RedisCommands`, for example
`RedisCommands.commitModel.execute(redis, key, previous, next, retentionMs)`.
Tuple argument labels document key order and value order at the call site.
The Lua remains in focused script modules for admission, activity publication,
delivery, endpoint pacing and adaptation. Adaptive decision math remains in
TypeScript, where it can be tested independently.

`RedisScript` registers each operation once on an existing ioredis client through
`defineCommand`. The command name includes a hash of the script text. ioredis owns
script caching and `NOSCRIPT` recovery; the wrapper does not introduce new
connections, retries, or non-atomic read/modify/write sequences. This reuses the
existing library rather than adding a Lua builder dependency.

The refactor was completed and verified before recovery behavior changed:

| Check | Before | Refactor only |
| --- | ---: | ---: |
| Passing Jest tests, real Redis and Kafka | 367 | 370 |
| Skipped tests | 1 | 1 |
| Atomic operations audited | 16 | 16 |

All 16 operations retained identical Lua text, key counts, argument expressions
and argument order in the refactor-only commit. Existing tests cover delivery
ordering, retries, ownership, lost acknowledgements, publication and multi-replica
coordination. Three additional command-layer tests cover one-time registration,
error forwarding, concurrent compare-and-set behavior and script-cache loss.

Baseline: `9ef25b1`. Refactor-only: `170d792`. Subsequent recovery changes are
separate and intentionally change adaptive observations and policy. Do not use
byte equality with the old adaptive script as a test of those new behaviors.

Run the integration suite with a disposable Redis and a test Kafka broker:

```sh
OBF_TEST_REDIS_URI=redis://127.0.0.1:26389 \
OBF_TEST_KAFKA_BROKERS=127.0.0.1:19092 \
npm test -- --runInBand
```

The cache-recovery test invokes `SCRIPT FLUSH`, so never point this suite at a
shared production Redis. Kafka fixtures create and delete their own test topics.
