import {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
} from 'react'

import { useQueryClient } from '@tanstack/react-query'
import { Session, User } from 'next-auth'
import { useSession } from 'next-auth/react'

import { setAccessToken } from '../api/auth'
import { redirectToLogin, recoverOrLogin } from '../api/session-expiry'
import { browserFamily, isBrowserSignedOut } from '../api/session-marker'
import { tokenIdentity } from '../api/session-retry'

export interface UserContextValue {
  logout: () => void
  user: User['user'] | null
  isAuthenticated: boolean
  isAdmin: boolean
  clearCache: () => void
}
export interface UserProviderProps {
  session: Session
  children?: ReactNode
}

const UserContext = createContext<UserContextValue>({} as UserContextValue)
export const useUserContext = () => useContext(UserContext)
export const UserContextProvider = (props: UserProviderProps) => {
  useSyncAccessToken()
  const { data: session } = useSession()
  const family = browserFamily()
  const mismatched = !!family && !!session && tokenIdentity(session.accessToken)?.sid !== family
  const user = isBrowserSignedOut() || mismatched || (session as any)?.error === 'RefreshAccessTokenError' ? null : session?.user ?? null
  const isAuthenticated = !!user
  const isAdmin = user?.role === 'admin'

  const queryClient = useQueryClient()
  const clearCache = useCallback(() => {
    queryClient.clear()
  }, [queryClient])
  const logout = useCallback(async () => {
    if (await redirectToLogin()) clearCache()
  }, [clearCache])

  useEffect(() => {
    if (mismatched || (session as any)?.error === 'RefreshAccessTokenError') {
      void recoverOrLogin()
    }
  }, [session, mismatched])

  const value = { user, isAuthenticated, isAdmin, logout, clearCache }
  return (
    <UserContext.Provider value={value}>{props.children}</UserContext.Provider>
  )
}

// NextAuth is the only refresh coordinator; never inject a browser token into it.
const useSyncAccessToken = () => {
  const { data: session, status } = useSession()
  useEffect(() => {
    if (status === 'unauthenticated') return // A stale response must not clear a newer token.
    if (session === null || (session as any)?.error === 'RefreshAccessTokenError') return
    if (!(session as any)?.error && session.accessToken) setAccessToken(session.accessToken as string)
  }, [session, status])
}
