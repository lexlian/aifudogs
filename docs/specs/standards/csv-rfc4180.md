# CSV — RFC 4180

**Status:** implemented
**Version:** RFC 4180, October 2006
**Canonical URL:** <https://www.rfc-editor.org/rfc/rfc4180.html>
**Licence:** IETF Trust; this page is our summary.

## What it defines

RFC 4180 defines the `text/csv` format:

- Records are separated by **CRLF** (`\r\n`), though a parser should accept a
  bare LF.
- Fields are separated by commas.
- A field containing a comma, a double quote, CR, or LF **must** be quoted with
  `"`.
- A double quote inside a quoted field is escaped by doubling it (`""`).
- The first record may be a header row with the same number of fields as the
  data records.
- A trailing CRLF at the end of the last record is allowed.

There is no null type and no type system: every field is text. An empty field
and an absent field are indistinguishable.

## How aifudogs uses it

| Concern | File |
|---|---|
| FOCUS v1.4 CSV exporter | `packages/chargeback/src/focus.ts` |
| RFC 4180 parser used by the validator | `packages/chargeback/src/focus-validate.ts` |
| Tests | `packages/chargeback/tests/focus-validate.spec.ts` |
| FOCUS null handling note | `docs/specs/focus/README.md` |

The exporter writes the 18-column FOCUS subset with CRLF and RFC 4180 quoting.
A field containing a comma, quote, or newline is quoted; a quote is doubled.
The validator parses the produced file back with the same rules, so the export
and the check cannot disagree about quoting.

## Conformance notes

- **Null is encoded as an empty, unquoted field**, not the string `"null"`.
  FOCUS null handling forbids a placeholder string.
- The exporter emits a header row; the column order is fixed by
  `FOCUS_COLUMNS`.
- The parser accepts LF as well as CRLF on input, because a file that travelled
  through a text editor may have lost the CR. The exporter always writes CRLF.
- A quoted empty field (`""`) is an empty string; an unquoted empty field is
  null. The validator distinguishes them.

## References

- RFC 4180: <https://www.rfc-editor.org/rfc/rfc4180.html>
- FOCUS v1.4 null handling: `docs/specs/focus/v1.4/specification/attributes/null_handling.md`
- Local: `packages/chargeback/src/focus.ts`,
  `packages/chargeback/src/focus-validate.ts`
