# @aifudogs/gateway-accounting

Usage normalization, effective-dated rate cards, the fixed multiplier order, the append-only ledger, the buffered writer, the pre-flight estimator, the `dsh-token-meter` seam, and the `@pydantic/genai-prices` price catalog.

Part of the [aifudogs](../../README.md) workspace.

## Use

```ts
import { normalizeUsage, JsonlLedger, LedgerWriter } from '@aifudogs/gateway-accounting'
```

## The price catalog

`loadPriceCatalog()` turns the data bundled by
[`@pydantic/genai-prices`](https://www.npmjs.com/package/@pydantic/genai-prices)
(pinned at `0.2.3`, MIT) into the gateway's own `RateCard` shape:

```ts
import { loadPriceCatalog, priceClasses, skuId } from '@aifudogs/gateway-accounting'

const catalog = await loadPriceCatalog()
const sku = skuId({ provider: 'openai', model: 'gpt-4o-mini' })
const card = catalog.cardAt(sku, new Date())   // the card in force now
const priced = priceClasses(classes, sku, card)
```

The package is the ingestion **source**, not the pricing engine: the gateway
keeps `RateCard`/`SkuRate` so a historical statement re-derives under a version
it can name.

- **No network.** The data ships inside the package; the only remote path is
  the opt-in `updatePrices()`, which the gateway never calls. `loadPriceCatalog()`
  reads the packaged copy, and a test fails if a `fetch` happens.
- **Untrusted input.** Every field the mapping reads is validated. A price that
  is not a finite non-negative number — a tier object, a string, a negative — is
  refused, never coerced and never defaulted to zero. A model that cannot be
  priced faithfully is listed in `catalog.skipped` with the reason, and
  `cardAt()` then refuses its SKU.
- **An unknown SKU is refused.** `cardAt()` throws rather than returning an empty
  card, because billing nothing is the one failure a reconciliation target
  cannot survive.
- **Units.** Upstream rates are USD per million tokens, which is numerically
  micro-dollars per token, so a mapped rate is consumed as integer micro-USD
  with no floating-point conversion. Units that are not per-token (web searches,
  audio seconds, storage, image and video tokens) are outside `SkuRate` and are
  not represented.
- **Effective dating.** A `start_date` constraint becomes a card boundary: the
  new card starts there and the previous card's `validTo` is that instant, so a
  past record keeps the rate it was priced with. An unconstrained price applies
  from the epoch. A `time_of_date` (off-peak) constraint has no effective-dated
  representation and therefore refuses the model instead of charging the peak
  rate all day.
- **Versioning.** A card's `version` embeds the pinned source and the model, so a
  data update changes every version and no statement can silently re-price.

## Tests

```bash
pnpm test packages/accounting/tests
```

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
