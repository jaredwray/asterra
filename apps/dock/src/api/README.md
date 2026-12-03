# `api` module

> Status: **started**. Routes come from the operation registry. OpenAPI generation and pagination
> helpers are not built yet. Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | REST adapter: generates Hono routes and the OpenAPI 3.1 document from the operation registry; request validation, error mapping, pagination and idempotency middleware. |
| **Owns** | No data. |
| **Depends on** | `platform`, `identity` (auth). Domain handlers are injected by the composition root (`src/index.ts`); this adapter never imports product domains. |
| **Operations** | Serves every operation under `/api/v1`. |
| **Data inventory** | None (stateless). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## How a request runs

1. `mountRestApi()` mounts one route for each operation, from its `http.method` and `http.path`.
   `{name}` path segments become path parameters.
2. The route authenticates the request: a bearer API token, or the session cookie.
3. A change (not GET) with the session cookie must have an `Origin` header equal to the origin.
4. The input is the JSON body (or the query string for GET), plus the path parameters. The
   `Idempotency-Key` header fills `idempotency_key` when the operation has that field.
5. The shared invoker (`platform`) checks the caller kind and the scopes (an operation with `itemGrant`
   is open to an agent without them, see `platform`), validates the input,
   runs the handler and validates the output. For a token of a service account, the call context
   records each call in the activity log of the account, with the surface `rest`.
6. Errors are `application/problem+json` (RFC 9457) with the `code` from the error catalogue.
   A missing or bad credential gets `401` with `WWW-Authenticate: Bearer`.

## The call routes of Meet

`/api/v1/meet/calls/{code}/…` are not operations, and the REST adapter does not mount them: the `meet` module does
(`mountMeetCalls`). A guest of a meeting is not a principal, and an agent sends no media, so these routes carry only
the join, the state and the media of a browser, and the in-call messages of a guest (`…/chat/messages`, mounted by
the `chat` module with `mountMeetingGuestChat`). They take a participant token in the header `x-asterra-meet-token`,
never in `Authorization`. Each capability of a host is an operation (`meet.*`). See the
[`meet`](../meet/README.md#routes-of-a-browser) module.

## The call of a request outside the registry

`callOf()` gives the call of a request for a path that is a second transport of one operation, without
JSON: the raw parts of a Drive upload (`/blob/drive/…`, `drive.upload_part`) and the streams of Drive
and Chat downloads (`/dl/drive/…`, `drive.download_file`; `/dl/chat/…`, `chat.download_file` and
`chat.download_link_image`). The route then runs the operation through the shared invoker, with a copy of
the operation whose input has no bytes and whose output is the `Response`. So the callers, the scopes,
the validation of the ids and the audit of a refusal are the same as for REST and MCP.

- A change with the session cookie must have the `Origin` of this host, as for REST.
- A read with the session cookie (`ownSiteRead`) must not come from a page of a different site: a
  request whose `Sec-Fetch-Site` is `cross-site` or `same-site` gets `forbidden`. A browser sends the
  cookie with a link or an image of a different site. A REST read does not need this rule: its answer is
  JSON, which a page of a different site cannot read.
