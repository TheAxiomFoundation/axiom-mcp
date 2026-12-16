# Public profile (experimental)

The public profile is the server a person reaches by link, with no install
and no API key of their own. It is a prototype for design review: the tool
set, the result format, and the coverage file can all still change.

The developer profile (`axiom-mcp`, stdio, one tool per API route) is
unchanged.

## What it offers

Four tools, each read-only:

| Tool | Someone asks | It returns |
| --- | --- | --- |
| `check_coverage` | "Do you cover SNAP in Colorado?" | Supported programs and the facts an estimate needs |
| `estimate_benefits` | "Family of 3, $2,000 a month. What could we get?" | An estimate, or the facts still needed |
| `explain_calculation` | "Why is it that amount?" | The steps behind an estimate, with citations |
| `look_up_rule` | "Does child care count as a deduction?" | Rule text, citation, and sources |

It has no resources and no prompts, because some clients surface tools only.

## What it will not do

- **Answer outside its coverage.** Only the state and program pairs in the
  coverage file are answered. Everything else is `not_supported`, with a note
  that this says nothing about eligibility. With no coverage file, nothing is
  covered.
- **Give a number while a deciding fact is missing.** `estimate_benefits`
  returns `needs_facts` and the questions to ask. A fact that is truly zero
  must be sent as `0`.
- **Keep anything about a household.** Each request gets its own server,
  there is no session, and no request is logged. The one thing held between
  requests is each state's facts catalog, for five minutes: public reference
  data, the same for every caller.

## Result statuses

Every answer carries `status`:

| Status | Meaning |
| --- | --- |
| `coverage`, `supported` | What is covered, and the facts for a state |
| `not_supported` | Outside the coverage file |
| `needs_facts` | A deciding fact is missing; no number |
| `estimate` | Amounts, `assumed`, `not_used`, `not_computed`, `rules` (version and the month they are as of), `citations`, `next_step`, `disclaimer` |
| `explanation` | Steps per output |
| `rules`, `rule` | Search results, or one rule |
| `invalid_request`, `error` | The request was malformed, or the API failed; no number |

## Coverage file

A JSON array; see `examples/coverage.example.json`. The example shows the
format. It is not a statement that any state is verified.

| Field | Meaning |
| --- | --- |
| `jurisdiction` | Registry spelling, e.g. `us-co` |
| `program` | Short name, e.g. `snap` |
| `program_name` | Name used in answers |
| `outputs` | Output variables to compute |
| `must_ask` | Fact names that must be present before a number is given |
| `agency` | Where a person applies; named in every estimate |

`must_ask` is interim. The API does not yet report which inputs took a
default, so the server cannot tell a real zero from an omitted fact. The
facts that decide the answer are listed per package until it can. For the
same reason, `assumed.defaults` in an estimate names every catalog input the
request did not carry, not only the ones the calculation read.

## Run it locally

```bash
npm run build
AXIOM_API_KEY=... AXIOM_MCP_COVERAGE_FILE=examples/coverage.example.json npm run mcp:http
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `AXIOM_MCP_COVERAGE_FILE` | unset (nothing covered) | Path to the coverage file |
| `AXIOM_MCP_HOST` | `127.0.0.1` | Interface to listen on |
| `AXIOM_MCP_PORT` or `PORT` | `8787` | Port |

The endpoint is `POST /mcp` (Streamable HTTP, stateless, JSON responses).
`GET /healthz` answers liveness.

## Not built yet

- Sign-in, usage limits, and a caller identity passed to the API.
- A limit on which clients may connect.
- Rule version and date in each answer beyond the API version.
- A deployment. Nothing here is hosted.

## Found by the first run against the API (2026-12-16)

`npm run smoke:public` calls the four tools against the real API. Its first
runs found:

- **The API files every input fact under `us`.** `GET /v1/variables` with a
  state and `kind=input` returns nothing, so a state's optional facts and the
  list of what an estimate assumed are both empty. The profile says so in
  `facts_note` and in `assumed.defaults.note` rather than showing an empty
  list. Until the API can say which facts a state reads, or reports
  `defaulted_inputs[]`, the `must_ask` list is the only gate.
- **A legal id is not a rule id.** An estimate's `citations` carry the
  `legal_id` of each output. `GET /v1/rules/{id}` does not resolve it, so
  `look_up_rule` cannot yet open the rule behind a citation; search by words
  works.
- Estimates, the `needs_facts` gate, explanations, rule search and rule
  reads answered in the shapes the tests assume.

