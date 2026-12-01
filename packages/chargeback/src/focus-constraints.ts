// SPDX-License-Identifier: Apache-2.0
/**
 * The FOCUS v1.4 constraints for the exported subset.
 *
 * This file is a declaration, not a second specification: every entry is
 * transcribed from the `## Content Constraints` table of the column file named
 * in `specFile`, in the vendored specification under `docs/specs/focus/v1.4/`.
 * `pnpm run verify:focus` re-reads those files in CI and fails when this
 * declaration and the published constraints disagree, so the validator cannot
 * drift from the spec by editing this table alone.
 *
 * **This is a subset.** A complete FOCUS Cost and Usage dataset needs columns
 * this file does not declare; see {@link FOCUS_OMITTED_MANDATORY} and
 * `docs/specs/focus/README.md`.
 */

import { FOCUS_COLUMNS } from './focus.ts'
import type { FocusColumn } from './focus.ts'

/** The specification version the constraints are transcribed from. */
export const FOCUS_SPEC_VERSION = '1.4'

/** The upstream tag the vendored files come from. */
export const FOCUS_SPEC_SOURCE = 'https://github.com/FinOps-Open-Cost-and-Usage-Spec/FOCUS_Spec/tree/v1.4'

/** The tag commit recorded when the files were vendored (2026-11-12). */
export const FOCUS_SPEC_COMMIT = 'f1eeb30a78f7c141ef1237d589355296a2761c1c'

/** The logical data type a FOCUS column carries. */
export type FocusDataType = 'String' | 'Decimal' | 'Date/Time' | 'JSON'

/** The value-format attribute a FOCUS column cites. */
export type FocusValueFormat =
  | 'NumericFormat'
  | 'CurrencyFormat'
  | 'DateTimeFormat'
  | 'KeyValueFormat'
  | 'UnitFormat'
  | 'none'

/** The feature level a FOCUS column carries. */
export type FocusFeatureLevel = 'Mandatory' | 'Conditional' | 'Recommended'

/** One column's published constraints. */
export interface FocusColumnConstraint {
  /** The feature level. */
  readonly featureLevel: FocusFeatureLevel
  /** Whether the column may be null. */
  readonly allowsNulls: boolean
  /** The logical data type. */
  readonly dataType: FocusDataType
  /** The value-format attribute, or `none` when the spec does not name one. */
  readonly valueFormat: FocusValueFormat
  /** The vendored column file the constraints were read from. */
  readonly specFile: string
}

/** The repository-relative path of a vendored Cost and Usage column file. */
function columnFile(id: string): string {
  return `docs/specs/focus/v1.4/specification/datasets/cost_and_usage/columns/${id}.md`
}

/**
 * The published constraints for every exported column.
 *
 * `FOCUS_COLUMNS` is the exported order; the record is keyed by it, so adding a
 * column to the export without declaring its constraints is a type error.
 */
export const FOCUS_SUBSET: Readonly<Record<FocusColumn, FocusColumnConstraint>> = {
  BilledCost: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'Decimal',
    valueFormat: 'NumericFormat',
    specFile: columnFile('billedcost'),
  },
  EffectiveCost: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'Decimal',
    valueFormat: 'NumericFormat',
    specFile: columnFile('effectivecost'),
  },
  ListCost: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'Decimal',
    valueFormat: 'NumericFormat',
    specFile: columnFile('listcost'),
  },
  BillingCurrency: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'String',
    valueFormat: 'CurrencyFormat',
    specFile: columnFile('billingcurrency'),
  },
  ChargePeriodStart: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'Date/Time',
    valueFormat: 'DateTimeFormat',
    specFile: columnFile('chargeperiodstart'),
  },
  ChargePeriodEnd: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'Date/Time',
    valueFormat: 'DateTimeFormat',
    specFile: columnFile('chargeperiodend'),
  },
  ResourceId: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'String',
    valueFormat: 'none',
    specFile: columnFile('resourceid'),
  },
  ResourceName: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'String',
    valueFormat: 'none',
    specFile: columnFile('resourcename'),
  },
  ServiceName: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'String',
    valueFormat: 'none',
    specFile: columnFile('servicename'),
  },
  ServiceProviderName: {
    featureLevel: 'Mandatory',
    allowsNulls: false,
    dataType: 'String',
    valueFormat: 'none',
    specFile: columnFile('serviceprovidername'),
  },
  AllocatedMethodID: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'String',
    valueFormat: 'none',
    specFile: columnFile('allocatedmethodid'),
  },
  AllocatedResourceID: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'String',
    valueFormat: 'none',
    specFile: columnFile('allocatedresourceid'),
  },
  AllocatedResourceName: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'String',
    valueFormat: 'none',
    specFile: columnFile('allocatedresourcename'),
  },
  AllocatedTags: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'JSON',
    valueFormat: 'KeyValueFormat',
    specFile: columnFile('allocatedtags'),
  },
  PricingQuantity: {
    featureLevel: 'Mandatory',
    allowsNulls: true,
    dataType: 'Decimal',
    valueFormat: 'NumericFormat',
    specFile: columnFile('pricingquantity'),
  },
  PricingUnit: {
    featureLevel: 'Mandatory',
    allowsNulls: true,
    dataType: 'String',
    valueFormat: 'UnitFormat',
    specFile: columnFile('pricingunit'),
  },
  ConsumedQuantity: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'Decimal',
    valueFormat: 'NumericFormat',
    specFile: columnFile('consumedquantity'),
  },
  ConsumedUnit: {
    featureLevel: 'Conditional',
    allowsNulls: true,
    dataType: 'String',
    valueFormat: 'UnitFormat',
    specFile: columnFile('consumedunit'),
  },
}

/**
 * Mandatory Cost and Usage columns this export does not carry.
 *
 * A consumer must not read their absence as zero. They are omitted because the
 * gateway is not a billing account (D34): it prices token usage and allocates
 * it by path and budget tag, not by cloud invoice.
 */
export const FOCUS_OMITTED_MANDATORY: readonly string[] = [
  'BillingAccountId',
  'BillingAccountName',
  'BillingPeriodStart',
  'BillingPeriodEnd',
  'ChargeCategory',
  'ChargeClass',
  'ChargeDescription',
  'ContractedCost',
  'HostProviderName',
  'InvoiceIssuerName',
  'ServiceCategory',
]

/** Every exported column's constraint, in export order. */
export function focusConstraints(): readonly (FocusColumnConstraint & { readonly name: FocusColumn })[] {
  return FOCUS_COLUMNS.map(name => ({ name, ...FOCUS_SUBSET[name] }))
}
