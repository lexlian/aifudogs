/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useId } from 'react'
import type { ReactNode } from 'react'
import { useSession } from '../../app/session-context.ts'
import { can } from '../../lib/manifest.ts'
import type { OrgUnit } from '../../lib/api.ts'
import { displayPath } from '../../lib/org-path.ts'
import { Dialog } from './Dialog.tsx'
import { StateBlock } from './StateBlock.tsx'
import { SectionSpacer } from './SectionSpacer.tsx'
import { useUiLocale } from '../../app/locale-context.tsx'
import { useUnitSearch, UnitSearchResults, UNIT_SEARCH_LIMIT } from './UnitSearch.tsx'

export interface UnitChoice {
  /** The id to send as a budget target, key org unit or delegation scope. */
  readonly id: string
  /** The operator-facing label assembled from the unit's own fields. */
  readonly label: string
}

export interface UnitPickerProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly onPick: (choice: UnitChoice) => void
  readonly title?: string
}

/**
 * One searchable chooser for an organization unit.
 *
 * The search is the shared keyword endpoint through `useUnitSearch`: below
 * three characters there is no request and no result, so the dialog never
 * pretends to show the whole tree. The dialog is modal (and therefore
 * draggable) through the shared `Dialog` primitive.
 */
export function UnitPicker({ open, onClose, onPick, title }: UnitPickerProps): ReactNode {
  const { t } = useUiLocale()
  const session = useSession()
  const canReadOrg = can(session.capabilities, 'org:read')
  const search = useUnitSearch(open && canReadOrg)
  const id = useId()

  useEffect(() => {
    if (open) search.clear()
  }, [open, search.clear])

  const listId = `${id}-list`
  const captionId = `${id}-caption`
  const choose = (unit: OrgUnit): void => {
    onPick({ id: unit.id, label: labelOf(unit) })
    onClose()
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title ?? t('console.component.unitpicker.chooseAUnit')}
      footer={<button className="btn" type="button" onClick={onClose}>{t('console.common.cancel')}</button>}
    >
      {!open
        ? null
        : !canReadOrg
          ? <StateBlock variant="forbidden" title={t('console.component.unitpicker.organizationUnitsAreNotAvailableToYourSession')} body={t('console.component.unitpicker.aUnitCannotBeChosenWithoutReadingTheOrganizationTree')} capability="org:read" />
          : (
            <>
              <div className="field">
                <label htmlFor={`${id}-search`}>{t('console.component.unitpicker.searchUnits')}</label>
                <input
                  className="input"
                  id={`${id}-search`}
                  type="search"
                  placeholder={t('console.screen.organization.nameOrOrgPath3Characters')}
                  value={search.query}
                  autoComplete="off"
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={listId}
                  aria-autocomplete="list"
                  {...(search.results.length > 0 ? { 'aria-activedescendant': search.optionId(Math.min(search.highlight, search.results.length - 1)) } : {})}
                  onChange={(event) => search.setQuery(event.target.value)}
                  onKeyDown={(event) => search.onKeyDown(event, choose)}
                />
              </div>
              <SectionSpacer />
              <span className="u-label" id={captionId}>{t('console.component.unitpicker.matchingUnits')}</span>
              <UnitSearchResults search={search} onPick={choose} labelId={captionId} listId={listId} />
              <p className="u-label">{t('console.component.unitpicker.upToLimitMatchesByNameOrOrgPath', { limit: UNIT_SEARCH_LIMIT })}</p>
            </>
          )}
    </Dialog>
  )
}

function labelOf(unit: OrgUnit): string {
  const path = displayPath(unit.path)
  return unit.name === path ? unit.name : `${unit.name} · ${path}`
}
