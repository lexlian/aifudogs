/* SPDX-License-Identifier: Apache-2.0 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AlertTriangle, Check } from 'lucide-react'

interface ToastMessage {
  readonly id: number
  readonly message: string
  readonly kind: 'ok' | 'warn' | 'danger'
}

interface ToastApi {
  readonly toast: (message: string, kind?: 'ok' | 'warn' | 'danger') => void
}

const ToastContext = createContext<ToastApi>({ toast: () => undefined })

/** Show a confirmation that does not need a dialog. */
export function useToast(): ToastApi {
  return useContext(ToastContext)
}

/** The toast surface. */
export function ToastProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const [messages, setMessages] = useState<readonly ToastMessage[]>([])
  const next = useRef(0)
  // The provider owns the auto-dismiss timers, so it also owns their teardown.
  // A timer that outlives the tree fires against a torn-down environment: the
  // state update then reaches React, whose update path reads `window`, and
  // the suite dies with `ReferenceError: window is not defined` in a file
  // that has nothing to do with the toast. Same rule as the other console
  // timers (Overview, UnitSearch, live, Pricing): clear on unmount.
  const timers = useRef(new Map<number, number>())
  const toast = useCallback((message: string, kind: 'ok' | 'warn' | 'danger' = 'ok') => {
    const id = next.current++
    setMessages(current => [...current, { id, message, kind }])
    const handle = window.setTimeout(() => {
      timers.current.delete(id)
      setMessages(current => current.filter(entry => entry.id !== id))
    }, 3600)
    timers.current.set(id, handle)
  }, [])
  useEffect(() => {
    const pending = timers.current
    return () => {
      for (const handle of pending.values()) window.clearTimeout(handle)
      pending.clear()
    }
  }, [])
  const api = useMemo(() => ({ toast }), [toast])
  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toasts" aria-live="polite" aria-atomic="false">
        {messages.map(entry => (
          <div key={entry.id} className={`toast toast--${entry.kind}`}>
            {entry.kind === 'ok' ? <Check aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}
            <span>{entry.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}
