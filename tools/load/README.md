# Load and soak scenarios

> Status: **started**. One scenario exists: many clients in one doc. It runs in Node, against each instance.

## Many clients in one doc

`docs-live.ts` makes a new doc and opens it with many clients. Each client types in its own paragraph, one change each
250 ms. The scenario measures the time from a change until each other client has it. At the end, it puts the doc in the trash.

```sh
ASTERRA_API_KEYS=<key>,<key>,<key> pnpm load:docs --url http://localhost:8787
```

- One principal can have 10 sockets to one doc. Thus 25 clients need the API tokens of 3 principals or more. Each token needs
  `account.read`, `drive.read` and `drive.write`. The first token also needs `drive.share`.
- `--clients` (25), `--seconds` (30) and `--target` (1000) change the scenario.
- The scenario fails in these cases:
  - The 95th percentile is over the target.
  - A change does not arrive.
  - A client gets an error.
  - A client and `docs.get` have different text at the end.

It is not a gate of a pull request. On 2026-12-27, 25 clients against a local `wrangler dev` sent 2,732 changes in 30
seconds. The 95th percentile was 11 ms. A local run has no network, so it shows only the time of the server.

## Planned

Scenario scripts that run **on Cloudflare** (Workers and Durable Objects as virtual users, plus Browser Run for a small number of UI flows) against the development host, to validate the scale targets and SLOs.
