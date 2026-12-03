const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A check while the app is in the background (a phone call kills the page, then it reloads before the cookie is
// ready) is not a signed-out session. Wait until the page is on screen again. Give up waiting after a few seconds
// so a stuck "hidden" page still gets an answer, and the caller treats that answer as "try again", not "signed out".
function untilVisible() {
  if (typeof document === "undefined" || document.visibilityState !== "hidden") return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", done)
      resolve()
    }
    const done = () => {
      if (document.visibilityState === "hidden") return
      finish()
    }
    const timer = setTimeout(finish, 8000)
    document.addEventListener("visibilitychange", done)
  })
}

function pageVisible() {
  return typeof document === "undefined" || document.visibilityState !== "hidden"
}

// Who is signed in, or { user: null } when the session is really over, or { offline: true } when the server could
// not be reached. A single 401 is not enough: the phone's first request after a call often goes out with no cookie.
let reading = null
export function readSession() {
  if (reading) return reading
  reading = (async () => {
    await untilVisible()
    let rejected = false
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // A 401 while the page is hidden is the cookie not being sent yet, not a signed-out session.
      const visible = pageVisible()
      try {
        const response = await fetch("/api/auth/me", { credentials: "include" })
        if (response.ok) {
          const data = await response.json().catch(() => ({}))
          if (data.user) return { user: data.user }
        }
        if (response.status === 401 && visible) rejected = true
        else if (visible && response.status !== 401 && attempt === 3) return { offline: true }
      } catch {
        if (visible && attempt === 3) return { offline: true }
      }
      if (attempt < 3) await wait(400 * (attempt + 1))
    }
    return rejected ? { user: null } : { offline: true }
  })().finally(() => {
    reading = null
  })
  return reading
}

export async function api(path, options = {}) {
  const body = options.body
  const isForm = typeof FormData !== "undefined" && body instanceof FormData
  const response = await fetch(`/api${path}`, {
    ...options,
    credentials: "include",
    headers: isForm ? options.headers : { "Content-Type": "application/json", ...(options.headers || {}) },
    body: isForm || typeof body === "string" || body == null ? body : JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    // The session ended (expired, or the account was removed): the app goes back to sign-in instead of failing quietly.
    // Sign-in and password checks answer 401 for a wrong password, which is not a lost session. One 401 elsewhere is
    // checked again (readSession) before signing out: coming back from a call, the first request can miss the cookie.
    if (response.status === 401 && !path.startsWith("/auth/") && typeof window !== "undefined") {
      readSession().then((result) => {
        if (!result.offline && !result.user) window.dispatchEvent(new Event(SIGNED_OUT))
      })
    }
    const error = new Error(data.error || "Request failed")
    error.status = response.status
    error.data = data
    throw error
  }
  return data
}

export const SIGNED_OUT = "synergifund:signed-out"

// Uploads a form and reports progress from 0 to 1, for big files such as videos.
export function uploadForm(path, form, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open("POST", `/api${path}`)
    request.withCredentials = true
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total)
    }
    request.onload = () => {
      let data = {}
      try {
        data = JSON.parse(request.responseText || "{}")
      } catch {}
      if (request.status >= 200 && request.status < 300) {
        resolve(data)
        return
      }
      const error = new Error(data.error || (request.status === 413 ? "That file is too large to upload." : "The upload failed."))
      error.status = request.status
      reject(error)
    }
    request.onerror = () => reject(new Error("The upload was interrupted. Check the connection and try again."))
    request.send(form)
  })
}
