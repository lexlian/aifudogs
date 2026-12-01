/* SPDX-License-Identifier: Apache-2.0 */
import { createContext, useContext } from 'react'
import type { Session } from '../lib/api.ts'
import { can } from '../lib/manifest.ts'

/** The session oracle's answer, shared by the shell and every screen. */
export const SessionContext = createContext<Session | null>(null)

/** The signed-in session. Only call inside the authenticated shell. */
export function useSession(): Session {
  const session = useContext(SessionContext)
  if (session === null) throw new Error('useSession() is only available inside the authenticated shell')
  return session
}

/** The capabilities the session carries. */
export function useCapabilities(): readonly string[] {
  return useSession().capabilities
}

/** Whether the session covers a capability. The one predicate is `can()`. */
export function useCan(required: string | null): boolean {
  return can(useCapabilities(), required)
}
