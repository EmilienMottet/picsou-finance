# ADR: Hand-entered weights for a fund no provider covers

> Date: 2026-12-04
> Status: ✅ Active

## Context

A holding no provider covers is classified by hand with one sector and one country
(`holding_classification`), and [diversification](../features/portfolio-diversification.md) files
the whole line under that bucket. That is right for an unlisted company and wrong for a fund,
and the lines that need the manual route are mostly funds: employee-savings FCPEs, unlisted
funds, funds of funds.

The only honest single label for a world equity fund is its largest bucket. A sleeve made of such
funds then reads "technology 93 %, United States 93 %" at 100 % coverage, when a look-through
done from the funds' factsheets gives about a quarter and a third. The scores were computed on
labels, and nothing on the page said so.

## Decision

Per axis, a member's override is one key **or a list of weights**: a hand-made look-through,
stored in `holding_classification_slice` and spread by the same `spread()` as a provider's slices.

- **Remainder.** What the weights leave below 100 % is the classified `other` slice, whatever the
  sum. The whole line is placed; nothing stays unclassified.
- **Basis.** Weights are an exposure and do not set `basis` to `MIXED`. A single key still does.
  This narrows the sentence of the [domicile-vs-exposure ADR](./2026-08-13-equity-domicile-vs-etf-exposure.md)
  that sets `MIXED` "as soon as one share or one manual override contributes".
- **Precedence.** Per axis: single key, then weights, then the provider's slices. Weights mask a
  later provider answer exactly as a single key does; clearing them restores it.
- **One line, one tier.** The weights describe the equity axes only. The bond or cash part of a
  multi-asset fund is not moved to another tier: the member weighs the equity part and the rest
  is `other`.

## Alternatives considered

### A JSON column on `holding_classification`

- **Pros**: one `ALTER TABLE` per engine, no join.
- **Cons**: the project uses no JSONB, and slices as rows can be asserted on, the reason
  [persisted security profiles](./2026-08-13-persisted-security-profiles.md) are relational.

### Member-scoped rows in `security_composition_slice`

- **Pros**: the read path already spreads those rows.
- **Cons**: profiles are global by decision ("a security's sector is nobody's private data") and
  the weekly refresh rewrites their slices. One member's figures would reach every member, then
  be erased.

### The provider floor for the remainder

Below 50 % of named weights, leave the rest unclassified, as for a published composition.

- **Pros**: one rule for every source; coverage never credits what nobody named.
- **Cons**: the floor exists so that a broken scrape cannot hide inside `other`, and a member's
  figures are a statement, not a scrape. A multi-asset fund weighed at 20 % equities could never
  leave the "to classify" list, the dead end `private_equity` and `XU` were added to remove.

### Declaring the fund's inventory

The member lists the underlying ISINs and their weights; the existing profiles do the rest.

- **Pros**: stays current as the underlying funds are refreshed.
- **Cons**: works only when every underlying fund is itself covered, which funds of funds built
  on unlisted share classes are not. It can come later, on top of these weights.

## Reasoning

A composition is the same quantity whoever publishes it, so it goes through the same code and
lands in the same buckets. What differs is trust in its completeness: a scrape can silently lose
rows, a member cannot "lose" what they chose not to type.

## Trade-offs accepted

- Weights are a snapshot. A fund's composition drifts and nothing refreshes them.
- A weight typed by hand cannot be verified, and the score reads as rigorous as one computed
  from published slices. A slice's contributors still show which lines feed it.
- Coverage counts a weighed line whole, even when most of it is `other`. The score does not: it
  is computed over named slices only.

## Consequences

- `holding_classification_slice` (PostgreSQL `V167`, SQLite `V14`), deleted with its override.
- `GET` and `PUT /api/accounts/{id}/holdings/{ticker}/classification` carry `sectorWeights` and
  `countryWeights`, omitted when unset.
- `diversification.rs` gains `spread_weights`; `spread()` and its thresholds are unchanged.
