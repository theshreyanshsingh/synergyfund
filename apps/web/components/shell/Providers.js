"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { usePathname, useRouter } from "next/navigation"
import { homeFor } from "@synergifund/shared"
import { api, readSession, SIGNED_OUT } from "../../lib/api"
import { disablePush } from "../../lib/pwa"

const SessionContext = createContext(null)
const PUBLIC_PAGES = ["/privacy", "/support", "/forgot-password", "/set-password"]

export function useSession() {
  return useContext(SessionContext)
}

// Where to go after signing in: the page a link (like "Open in SynergiFund" in an email) was opening when sign-in was
// needed, or this person's home page.
export function landingFor(user) {
  if (typeof window === "undefined") return homeFor(user)
  const next = new URLSearchParams(window.location.search).get("next") || ""
  const safe = next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") && !/^\/(login|register)\b/.test(next)
  return safe ? next : homeFor(user)
}

export function Providers({ children }) {
  const [user, setUser] = useState(null)
  const [ready, setReady] = useState(false)
  const pathname = usePathname()
  const router = useRouter()
  const leaving = useRef(false)

  useEffect(() => {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {})
  }, [])

  // Who is signed in. A failed check while the app is coming back from a call is not "signed out": that first
  // request often has no cookie yet, and a network blip is not a logged-out session either. Sign-in shows only
  // when the server says the session is over.
  useEffect(() => {
    let gone = false
    let decided = false
    let timer = null
    let checked = 0
    async function settle(force) {
      // A person already on screen is re-read at most once a minute (an admin may have changed their access).
      if (!force && decided && Date.now() - checked < 60000) return
      checked = Date.now()
      const result = await readSession()
      // Logging out sets `leaving` before this returns. A check that started earlier must not sign them back in.
      if (gone || leaving.current) return
      if (result.offline) {
        // No answer yet: try again. Someone already signed in stays signed in through a blip.
        if (!decided) {
          clearTimeout(timer)
          timer = setTimeout(() => settle(true), 2000)
        }
        return
      }
      decided = true
      setReady(true)
      setUser((current) => (result.user && current && JSON.stringify(current) === JSON.stringify(result.user) ? current : result.user))
    }
    function ended() {
      if (gone) return
      decided = true
      setUser(null)
      setReady(true)
    }
    function onVisible() {
      if (document.visibilityState === "visible") settle(false)
    }
    settle(true)
    window.addEventListener(SIGNED_OUT, ended)
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("online", onVisible)
    return () => {
      gone = true
      clearTimeout(timer)
      window.removeEventListener(SIGNED_OUT, ended)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("online", onVisible)
    }
  }, [])

  useEffect(() => {
    if (!ready) return
    if (user) leaving.current = false
    // Pages anyone can read, signed in or not (the app stores link to the privacy policy).
    if (PUBLIC_PAGES.includes(pathname)) return
    const open = pathname === "/login" || pathname === "/register"
    if (!user && !open) {
      // Keep the page that was asked for, to come back to it once signed in (not after logging out).
      const asked = `${pathname}${window.location.search}`
      router.replace(!leaving.current && pathname && pathname !== "/" ? `/login?next=${encodeURIComponent(asked)}` : "/login")
    }
    if (user && open) router.replace(landingFor(user))
  }, [ready, user, pathname, router])

  // Logging out forgets the signed-in person here too, so the sign-in page does not send them straight back in.
  const signOut = useCallback(async () => {
    // Set before the requests, so a session check already in flight cannot put this person back after they leave.
    leaving.current = true
    // This device's notifications belong to the person signing out: stop them before the session ends, so whoever
    // signs in next does not get their messages and calls (they can turn notifications on for themselves).
    if ("serviceWorker" in navigator) {
      await Promise.race([disablePush(), new Promise((resolve) => setTimeout(resolve, 4000))]).catch(() => {})
    }
    // In the phone app: this phone stops getting their calls and messages.
    const phoneToken = window.SynergiFundNative?.pushToken
    if (phoneToken) await api("/push/native", { method: "DELETE", body: { token: phoneToken } }).catch(() => {})
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify({ type: "signed-out" }))
    await api("/auth/logout", { method: "POST" }).catch(() => {})
    setUser(null)
    router.replace("/login")
  }, [router])

  const value = useMemo(() => ({ user, ready, setUser, signOut }), [user, ready, signOut])
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}
