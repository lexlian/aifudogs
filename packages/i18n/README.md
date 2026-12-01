# @aifudogs/gateway-i18n

Locale-driven message bundles. Every user-facing string is selected by locale;
**English (`en`)** and **Simplified Chinese (`zh`)** ship today. `en` remains the
fallback for an unknown locale or a missing translation.

Keys are **stable IDs**, not source text: callers pass `cli.next` or
`error.unauthorized`, never the English sentence. Renaming a translation must
not require touching call sites, and every locale must contain the same keys
with the same `{name}` placeholders (`tests/zh-parity.spec.ts` enforces this).

## Use (CLI / Node)

```ts
import { createTranslator } from '@aifudogs/gateway-i18n'

const { t, locale } = await createTranslator('zh-CN') // locale === 'zh'
t('cli.next', { next: 'aifudogs doctor' }) // "下一步：aifudogs doctor"
```

The root entry uses dynamic `import()` and resolves the locale from the
environment (`AIFUDOGS_LOCALE`, `LC_ALL`, `LANG`) or an `Accept-Language`
header. The CLI initializes the process-wide translator once with
`initI18n()`; `t()` then uses that translator. Locale tags are normalized by
base language, so `zh`, `zh-CN`, `zh_Hans` and `zh_CN.UTF-8` all select `zh`.

## Use (browser / console SPA)

The console cannot wait for a dynamic import on first paint. Use the
synchronous entry, which statically bundles both locales and does no I/O:

```ts
import { createTranslatorSync } from '@aifudogs/gateway-i18n/sync'

const { t, locale } = createTranslatorSync(navigator.language)
t('cli.next', { next: 'aifudogs doctor' })
```

`@aifudogs/gateway-i18n/sync` exports `createTranslatorSync`, `interpolate`,
and the `Locale` / `TranslatorSync` types. It never imports Node-only modules.

## Adding a locale

1. Add `src/locales/<locale>.ts` with a translation for **every** key in
   `en.ts`, preserving each `{name}` placeholder exactly. Type it as
   `satisfies Record<keyof typeof en, string>` so parity is compile-checked.
2. Register the loader in `src/index.ts`, add the locale to `SUPPORTED_LOCALES`,
   widen `Locale`, and teach `normalizeLocale` its base tag.
3. Add the locale to the bundles in `src/sync.ts`.

A missing or failed bundle falls back to English, never to a raw key.

See [`docs/architecture.md`](../../docs/architecture.md) for how the package
fits the whole.
