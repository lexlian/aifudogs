/* SPDX-License-Identifier: Apache-2.0 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { router } from './router.tsx'
import { applyStoredAppearance } from './app/appearance.ts'
import { UiLocaleProvider } from './app/locale-context.tsx'
import { bootstrapSession } from './lib/api.ts'
import { bootstrapFromFragment } from './lib/bootstrap.ts'
import { ToastProvider } from './components/ui/Toast.tsx'
import './styles/console.css'

applyStoredAppearance()

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A 401 is a state, not a transient failure. Retrying it would just
      // hammer the session oracle while the login card is on screen.
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
})

const root = document.getElementById('root')
if (root === null) throw new Error('the console has no #root element')

/**
 * Sign in from `#token=…` before the first render.
 *
 * Waiting matters: rendering first would let the session query answer 401 and
 * flash the login card before the cookie the fragment is about to mint exists.
 * @returns nothing.
 */
async function start(): Promise<void> {
  await bootstrapFromFragment({
    hash: window.location.hash,
    location: window.location,
    history: window.history,
    bootstrap: token => bootstrapSession(token),
  })
  createRoot(root!).render(
    <StrictMode>
      <UiLocaleProvider>
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </QueryClientProvider>
      </UiLocaleProvider>
    </StrictMode>,
  )
}

void start()
