import { useCallback, useEffect, useRef, useState } from "react"
import { ActivityIndicator, Alert, AppState, BackHandler, KeyboardAvoidingView, Linking, PermissionsAndroid, Platform, Pressable, StyleSheet, Text, View, useColorScheme } from "react-native"
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context"
import { StatusBar } from "expo-status-bar"
import * as SplashScreen from "expo-splash-screen"
import Constants from "expo-constants"
import { WebView } from "react-native-webview"
import { APP_ORIGIN, APP_URL, isAppPage } from "./src/config"
import { downloadAndShare } from "./src/downloads"
import { openScript, pageHidden, pathFromLink, phone, registerScript, signedOutPage, visibilityScript } from "./src/phone"

SplashScreen.preventAutoHideAsync()
SplashScreen.setOptions({ duration: 250, fade: true })

const VERSION = Constants.expoConfig?.version || "1.0.0"

// Tells the website it is inside the app before any of its code runs (downloads come to the app, install prompts hide,
// and whether the phone rings for calls by itself), and tells the app a new page has started: the page before it, and
// any call it had, is gone. A page loaded while the app is in the background starts out as away.
function beforeLoad() {
  const hidden = pageHidden(AppState.currentState)
  return `window.SynergiFundNative = ${JSON.stringify({ platform: Platform.OS, version: VERSION, rings: Boolean(phone) })};
${hidden ? visibilityScript(true) : ""}
try { window.ReactNativeWebView.postMessage(JSON.stringify({ type: "page-start" })); } catch (e) {}
true;`
}

// Reports the page's background color, so the area behind the phone's clock and home bar matches the light or dark theme.
const AFTER_LOAD = `(function () {
  function send() {
    var body = document.body;
    if (!body || !window.ReactNativeWebView) return;
    var dark = document.documentElement.getAttribute("data-theme") === "dark";
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: "theme", background: getComputedStyle(body).backgroundColor, dark: dark }));
  }
  send();
  new MutationObserver(send).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
})(); true;`

// For a file the page opened directly: ask the website for a short-lived link the app can download.
function linkRequest(url) {
  return `(function () {
    var target = new URL(${JSON.stringify(url)}, location.href);
    fetch("/api/documents/download-link", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: target.pathname.replace(/^\\/api/, "") + target.search }) })
      .then(function (response) { return response.json(); })
      .then(function (data) { if (data.path) window.ReactNativeWebView.postMessage(JSON.stringify({ type: "download", url: location.origin + "/api" + data.path, name: "", userAgent: navigator.userAgent })); });
  })(); true;`
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Shell />
    </SafeAreaProvider>
  )
}

function Shell() {
  const web = useRef(null)
  const scheme = useColorScheme()
  const [theme, setTheme] = useState(() => ({ background: scheme === "dark" ? "#101114" : "#f3f4f6", dark: scheme === "dark" }))
  const [failed, setFailed] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [download, setDownload] = useState(null)
  const canGoBack = useRef(false)
  // The first page: the app's start page, or the page a notification or Answer opened the app on.
  const [start, setStart] = useState("")
  // Whether the page has a call going (the app shows the ongoing call notification while it does).
  const inCall = useRef(false)
  // The phone registers for calls and messages once per page load, when someone is signed in.
  const needsRegister = useRef(true)
  const asked = useRef(false)
  const started = useRef(false)

  // Opens a page of the site: as the first page, or in the page already open (without reloading it).
  const go = useCallback((path) => {
    if (!started.current) {
      started.current = true
      setStart(path ? `${APP_ORIGIN}${path}` : APP_URL)
    } else if (path) {
      web.current?.injectJavaScript(openScript(APP_ORIGIN, path))
    }
  }, [])

  useEffect(() => {
    // On iPhone, a call answered on the phone's call screen, or a tapped notification, may have opened the app.
    const answered = Platform.OS === "ios" ? phone?.takeAnswer() : null
    const tapped = Platform.OS === "ios" ? phone?.takeOpenPath() : null
    // Answered just now, and the phone's call screen is still letting go of the sound: the call comes in a moment
    // (onAnswer below), so the first page waits for it instead of loading the start page first.
    const waiting = Platform.OS === "ios" && !answered && !tapped && phone?.answerPending?.() === true
    if (answered) go(`/calls?join=${encodeURIComponent(answered)}&answer=1`)
    else if (tapped) go(tapped)
    if (!waiting) Linking.getInitialURL().then((url) => go(pathFromLink(url))).catch(() => go(""))
    const timer = setTimeout(() => go(""), waiting ? 4000 : 1500)
    // A notification or Answer while the app is already open: go to that page (without reloading the site).
    const subscription = Linking.addEventListener("url", ({ url }) => {
      const path = pathFromLink(url)
      if (path) go(path)
    })
    // iPhone: Answer on the phone's call screen joins the call in the page; a tapped notification opens its page.
    const iphone = phone && Platform.OS === "ios"
    const answer = iphone ? phone.addListener("onAnswer", ({ callId }) => {
      if (callId) go(`/calls?join=${encodeURIComponent(callId)}&answer=1`)
    }) : null
    const open = iphone ? phone.addListener("onOpen", ({ path }) => {
      if (path) go(path)
    }) : null
    return () => {
      clearTimeout(timer)
      subscription.remove()
      answer?.remove()
      open?.remove()
    }
  }, [go])

  // iOS closes the page during a phone call. Reloading it while the app is still in the background makes the
  // first session check go out with no cookie, and the site treats that as signed out. Wait until the app is on
  // screen, then open the page again.
  const reloadWhenShown = useRef(false)
  const reloadPage = useCallback(() => {
    if (pageHidden(AppState.currentState)) {
      reloadWhenShown.current = true
      return
    }
    reloadWhenShown.current = false
    web.current?.reload()
  }, [])

  // Background and back: the page counts as away while the app is in the background.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      web.current?.injectJavaScript(visibilityScript(pageHidden(next)))
      if (!pageHidden(next) && reloadWhenShown.current) {
        reloadWhenShown.current = false
        web.current?.reload()
      }
    })
    return () => subscription.remove()
  }, [])

  // A new push address registers again. (On Android, Hang up and Decline reach the page from the native side
  // directly; on iPhone, Decline on the phone's call screen is passed to the page here.)
  useEffect(() => {
    if (!phone) return undefined
    const token = phone.addListener("onToken", () => {
      needsRegister.current = true
      register()
    })
    const decline = Platform.OS === "ios" ? phone.addListener("onDecline", ({ callId }) => {
      if (callId) web.current?.injectJavaScript(`window.dispatchEvent(new CustomEvent("synergifund:decline", { detail: ${JSON.stringify(String(callId))} })); true;`)
    }) : null
    return () => {
      token.remove()
      decline?.remove()
    }
    // register reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function register(url) {
    if (!phone || !phone.isPushReady() || !needsRegister.current || signedOutPage(url)) return
    needsRegister.current = false
    const token = await phone.getPushToken().catch(() => null)
    const extra = Platform.OS === "ios" ? await phone.pushExtras().catch(() => ({})) : {}
    if (token) web.current?.injectJavaScript(registerScript(token, extra))
    else needsRegister.current = true
  }

  // After the first registration: notifications allowed (Android 13+, and iPhone for messages: calls ring there
  // without it), and calls allowed over the lock screen (Android 14+).
  async function askOnce() {
    if (asked.current || !phone) return
    asked.current = true
    if (Platform.OS === "ios") {
      await phone.requestNotifications().catch(() => {})
      return
    }
    if (Platform.OS === "android" && Platform.Version >= 33) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(() => {})
    }
    if (!phone.canUseFullScreen()) {
      Alert.alert("Show calls on the lock screen", "Allow SynergiFund to show incoming calls over the lock screen, like a phone call.", [
        { text: "Not now", style: "cancel" },
        { text: "Allow", onPress: () => phone.openFullScreenSettings() },
      ])
    }
  }

  // Android's back button goes back a page, like a browser, before leaving the app.
  useEffect(() => {
    if (Platform.OS !== "android") return undefined
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!canGoBack.current) return false
      web.current?.goBack()
      return true
    })
    return () => subscription.remove()
  }, [])

  const openOutside = useCallback((url) => {
    Linking.openURL(url).catch(() => {})
  }, [])

  // Pages of the website stay in the app; mail, phone, maps, email drafts and listing sites open in their own apps.
  function onShouldStartLoadWithRequest(request) {
    const url = request.url || ""
    if (!url || /^(about|data|blob):/i.test(url)) return true
    if (request.isTopFrame === false) return true
    if (isAppPage(url)) return true
    openOutside(url)
    return false
  }

  function onOpenWindow(event) {
    const url = event.nativeEvent.targetUrl || ""
    if (isAppPage(url)) web.current?.injectJavaScript(`location.href = ${JSON.stringify(url)}; true;`)
    else if (url) openOutside(url)
  }

  async function onMessage(event) {
    let data
    try {
      data = JSON.parse(event.nativeEvent.data)
    } catch {
      return
    }
    if (data.type === "theme" && data.background) setTheme({ background: data.background, dark: Boolean(data.dark) })
    if (data.type === "push-registered" && phone && data.deviceKey) {
      phone.configure(APP_ORIGIN, data.deviceKey)
      askOnce()
    }
    // A new page loaded (a reload, or a link the site could not open in place): a call on the page before it has
    // ended, so its ongoing call notification goes too. The page says again if it joins a call.
    if (data.type === "page-start") {
      if (inCall.current && phone) phone.endCall()
      inCall.current = false
      // iPhone: the rings the page before it was showing are gone with it (the new page passes on what still rings).
      if (phone && Platform.OS === "ios") phone.showPush({ type: "page-start" })
    }
    // A call started or ended on the page: keep it going with the screen off, with Hang up in the notification.
    if (data.type === "call-state" && phone) {
      inCall.current = Boolean(data.active)
      if (data.active) phone.startCall(String(data.title || "SynergiFund call"), String(data.body || "Ongoing call"), Boolean(data.video))
      else phone.endCall()
    }
    // The page heard a ring (or its end) over its open connection: ring the phone now, before the push arrives.
    if (data.type === "call-ring" && phone && data.callId) {
      phone.showPush({ type: "call", callId: String(data.callId), title: String(data.title || "Incoming call"), body: String(data.body || ""), media: String(data.media || "audio"), caller: String(data.caller || ""), sentAt: String(Date.now()), ringFor: "45000", ringStartedAt: String(data.ringStartedAt || ""), ringLeft: String(Number(data.ringLeft) > 0 ? Math.round(Number(data.ringLeft)) : "") })
    }
    if (data.type === "call-ring-stop" && phone && data.callId) phone.showPush({ type: "call-over", callId: String(data.callId), quiet: "true" })
    if (data.type === "signed-out" && phone) {
      phone.forget()
      phone.endCall()
      needsRegister.current = true
    }
    if (data.type === "open-settings") Linking.openSettings().catch(() => {})
    if (data.type === "download" && isAppPage(data.url)) {
      const name = data.name || ""
      setDownload({ name, progress: null, error: "" })
      try {
        await downloadAndShare(data.url, name, (progress) => setDownload((current) => (current && !current.error ? { ...current, progress } : current)), { userAgent: data.userAgent || "" })
        setDownload(null)
      } catch (error) {
        setDownload({ name, progress: null, error: error?.message || "The file could not be downloaded." })
      }
    }
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.background }]} edges={["top", "left", "right", "bottom"]}>
      <StatusBar style={theme.dark ? "light" : "dark"} />
      {/* Android draws edge to edge, so the keyboard covers the page instead of shrinking it: make room for it, or the
          chat box and other fields at the bottom would sit under the keyboard. The iPhone's web view does this itself. */}
      <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === "android" ? "padding" : undefined} enabled={Platform.OS === "android"}>
        {!start ? (
          <Loading background={theme.background} dark={theme.dark} />
        ) : failed ? (
          <Offline message={failed} dark={theme.dark} onRetry={() => { setFailed(""); setAttempt((value) => value + 1) }} />
        ) : (
          <WebView
            key={attempt}
            ref={web}
            source={{ uri: start }}
            style={{ backgroundColor: theme.background }}
            originWhitelist={["*"]}
            injectedJavaScriptBeforeContentLoaded={beforeLoad()}
            injectedJavaScript={AFTER_LOAD}
            onMessage={onMessage}
            onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
            onOpenWindow={onOpenWindow}
            onLoadStart={() => { needsRegister.current = true }}
          onNavigationStateChange={(state) => {
            canGoBack.current = state.canGoBack
            if (signedOutPage(state.url)) needsRegister.current = true
            else register(state.url)
          }}
            onFileDownload={(event) => {
              const url = event.nativeEvent.downloadUrl || ""
              if (url.toLowerCase().startsWith(`${APP_ORIGIN}/api/`)) web.current?.injectJavaScript(linkRequest(url))
            }}
            onLoadEnd={() => SplashScreen.hide()}
            onError={(event) => {
              SplashScreen.hide()
              setFailed(event.nativeEvent.description || "SynergiFund could not be reached.")
            }}
            // iOS can close a page that sits in the background (a phone call does this); open it again on screen.
            onContentProcessDidTerminate={reloadPage}
            onRenderProcessGone={reloadPage}
            sharedCookiesEnabled
            thirdPartyCookiesEnabled
            domStorageEnabled
            javaScriptEnabled
            allowsBackForwardNavigationGestures
            pullToRefreshEnabled
            allowsInlineMediaPlayback
            mediaPlaybackRequiresUserAction={false}
            mediaCapturePermissionGrantType="grantIfSameHostElsePrompt"
            // Android: let the page ask for the phone's location (site photos note where they were taken).
            geolocationEnabled
            allowsLinkPreview={false}
            applicationNameForUserAgent={`SynergiFundApp/${VERSION}`}
            webviewDebuggingEnabled={__DEV__}
            startInLoadingState
            renderLoading={() => <Loading background={theme.background} dark={theme.dark} />}
            allowsFullscreenVideo
          />
        )}
      </KeyboardAvoidingView>
      {download && <DownloadBar download={download} dark={theme.dark} onClose={() => setDownload(null)} />}
    </SafeAreaView>
  )
}

function Loading({ background, dark }) {
  return (
    <View style={[styles.fill, styles.center, { backgroundColor: background }]}>
      <ActivityIndicator color={dark ? "#f4f4f5" : "#111827"} />
    </View>
  )
}

function Offline({ message, dark, onRetry }) {
  const text = dark ? "#f4f4f5" : "#111827"
  return (
    <View style={[styles.fill, styles.center, styles.padded]}>
      <Text style={[styles.title, { color: text }]}>Can't reach SynergiFund</Text>
      <Text style={[styles.body, { color: dark ? "#a1a1aa" : "#6b7280" }]}>Check your connection, then try again.</Text>
      <Text style={[styles.detail, { color: dark ? "#71717a" : "#9ca3af" }]}>{message}</Text>
      <Pressable style={[styles.button, { backgroundColor: text }]} onPress={onRetry} accessibilityRole="button">
        <Text style={[styles.buttonText, { color: dark ? "#111214" : "#ffffff" }]}>Try Again</Text>
      </Pressable>
    </View>
  )
}

function DownloadBar({ download, dark, onClose }) {
  const { name, progress, error } = download
  return (
    <View style={[styles.download, { backgroundColor: dark ? "#1c1f26" : "#ffffff", borderColor: dark ? "#2c3038" : "#e6e7eb" }]}>
      {error ? null : <ActivityIndicator color={dark ? "#f4f4f5" : "#111827"} />}
      <View style={styles.downloadCopy}>
        <Text numberOfLines={1} style={[styles.downloadName, { color: dark ? "#f4f4f5" : "#111827" }]}>{name || (error ? "Download failed" : "Downloading")}</Text>
        <Text numberOfLines={2} style={[styles.downloadState, { color: error ? "#dc2626" : dark ? "#a1a1aa" : "#6b7280" }]}>
          {error || (progress == null ? "Downloading…" : `Downloading… ${Math.round(progress * 100)}%`)}
        </Text>
      </View>
      {error ? (
        <Pressable onPress={onClose} accessibilityRole="button" hitSlop={10}>
          <Text style={[styles.downloadClose, { color: dark ? "#f4f4f5" : "#111827" }]}>Close</Text>
        </Pressable>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  padded: { padding: 32 },
  title: { fontSize: 20, fontWeight: "700", marginBottom: 6, textAlign: "center" },
  body: { fontSize: 15, textAlign: "center" },
  detail: { fontSize: 12, marginTop: 8, textAlign: "center" },
  button: { marginTop: 20, paddingHorizontal: 22, paddingVertical: 12, borderRadius: 10 },
  buttonText: { fontSize: 15, fontWeight: "700" },
  download: {
    position: "absolute",
    left: 16,
    right: 16,
    bottom: 24,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    shadowColor: "#000",
    shadowOpacity: 0.15,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  downloadCopy: { flex: 1 },
  downloadName: { fontSize: 14, fontWeight: "700" },
  downloadState: { fontSize: 12, marginTop: 2 },
  downloadClose: { fontSize: 14, fontWeight: "700" },
})
