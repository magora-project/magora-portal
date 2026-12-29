import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { supabase } from './supabase'
import AuthModal from '../components/AuthModal'
import HandlePrompt from '../components/HandlePrompt'
import { getListenerByUser } from './listener'
import { createListenerLoader } from './listenerLoad'
import { ownedValue } from './followState'
import { requestPrompt, dismissPrompt, showsPrompt } from './handlePrompt'

const AuthContext = createContext({
  user: null,
  listener: null,
  loading: true,
  signOut: () => {},
  openSignIn: () => {},
  refreshListener: () => {},
  isCurrentUser: () => false,
  promptHandleClaim: () => {},
})

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [listenerState, setListenerState] = useState(null)
  const [listenerLoader] = useState(() => createListenerLoader(getListenerByUser, setListenerState))
  const [loading, setLoading] = useState(true)
  const [signInOpen, setSignInOpen] = useState(false)
  const [handlePromptFor, setHandlePromptFor] = useState(null)

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      const authUser = data.session?.user ?? null
      setUser(authUser)
      listenerLoader.setUser(authUser?.id ?? null)
      setLoading(false)
    })
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      const authUser = session?.user ?? null
      setUser(authUser)
      listenerLoader.setUser(authUser?.id ?? null)
      if (!authUser) {
        // So the same user signing in again starts from a new read, not the old profile.
        setListenerState(null)
        setHandlePromptFor(null)
      }
    })
    return () => {
      sub.subscription.unsubscribe()
      listenerLoader.setUser(null)
    }
  }, [listenerLoader])

  const userId = user?.id ?? null
  const listener = ownedValue(listenerState, userId, null)
  // The last committed user, for a prompt request that finishes after an account change.
  const userIdRef = useRef(null)
  useLayoutEffect(() => {
    userIdRef.current = userId
  }, [userId])

  const value = {
    user,
    listener,
    loading,
    signOut: () => supabase.auth.signOut(),
    openSignIn: () => setSignInOpen(true),
    refreshListener: listenerLoader.refresh,
    // Whether a user id is the signed-in user's. Follows sign-in at once, before the next render.
    isCurrentUser: listenerLoader.isCurrent,
    // Called at a natural moment (right after a Listen is posted) to nudge a
    // handle-less Listener to claim one for their journal — no-op if they already
    // have one, so callers don't have to check. Also a no-op once another user is current.
    promptHandleClaim: () => {
      const currentUserId = userIdRef.current
      setHandlePromptFor(promptFor => requestPrompt(promptFor, userId, currentUserId))
    },
  }

  const showHandlePrompt = showsPrompt(handlePromptFor, userId, listenerState)
  const dismissHandlePrompt = () => setHandlePromptFor(promptFor => dismissPrompt(promptFor, userId))

  return (
    <AuthContext.Provider value={value}>
      {children}
      {signInOpen && <AuthModal onClose={() => setSignInOpen(false)} />}
      {showHandlePrompt && <HandlePrompt onDismiss={dismissHandlePrompt} />}
    </AuthContext.Provider>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => useContext(AuthContext)
