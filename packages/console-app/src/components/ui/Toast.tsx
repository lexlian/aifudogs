/* SPDX-License-Identifier: Apache-2.0 */
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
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
  const toast = useCallback((message: string, kind: 'ok' | 'warn' | 'danger' = 'ok') => {
    const id = next.current++
    setMessages(current => [...current, { id, message, kind }])
    window.setTimeout(() => setMessages(current => current.filter(entry => entry.id !== id)), 3600)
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
