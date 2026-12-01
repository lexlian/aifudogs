# `@aifudogs/gateway-console-app`

The React admin console. It is built by Vite into
`packages/console-app/dist` and served by the control plane at
`/console` (D22, D-C10-6).

```bash
pnpm run build:console        # emit console-app/dist
pnpm run typecheck:console    # tsc --noEmit
pnpm run dev:console          # Vite on :5173, proxying /admin to :9080
```

The visual language is carried by the `--afd-*` CSS custom properties in
`src/styles/console.css`; a screen must not hard-code a colour, radius or type
size.

The app never holds a credential. A loopback control plane exchanges its
bootstrap token for an HttpOnly, SameSite=Lax cookie; a mutation echoes the
non-HttpOnly CSRF cookie in `X-CSRF-Token`. `GET /admin/api/admin/session` is
the authority oracle: the rail is generated from the screen manifest and a
route whose capability is absent is hidden, not disabled.

Screens: Overview, Audit, Organization, Keys, Budgets, Plugins, Routing,
Pricing, Cache, Spend and Settings. Plugins renders the runtime's own plan
(`runtime.inventory()`) from the catalog snapshot (D60); the audit verification
panel calls `POST /admin/api/admin/audit/verify`.

The live channel is `GET /admin/api/admin/events` (D59): a cookie-authenticated
SSE notification stream. An event invalidates the queries and each panel
refetches from its own route; a lost event costs freshness, not correctness.

The panels obey the rule that makes the console honest: **it never displays a
value it did not receive**. A missing source renders a named state that says
what is absent and what to do next; a stale panel keeps its data and adds the
age.
