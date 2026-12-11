import assert from "node:assert/strict"
import http from "node:http"
import { after, before, beforeEach, test } from "node:test"
import { startMongo, testEnv } from "./helpers.js"

// Talking with the Agent (src/services/agent/voice.js and src/routes/voice.js). The model service is faked: it
// answers the way OpenRouter was seen to answer the voice agent this was ported from (a streamed answer whose chunks
// carry `audio.transcript` and `audio.data`, a transcription as {text}, everything else in one piece).

// What the Agent writes for a question about the records, and what is said of it.
const WRITTEN = "You have **3 houses**.\n\n| Address | Status |\n|---|---|\n| 88 Demo Rd | Rehab |"
const SPOKEN = "You have three houses. The table is on your screen."

testEnv()
const mongo = await startMongo()
const model = await startFakeModelService()
Object.assign(process.env, { OPENROUTER_API_KEY: "test-key", OPENROUTER_BASE_URL: model.url, FIRECRAWL_API_KEY: "", JWT_SECRET: "test" })

const { default: mongoose } = await import("mongoose")
const { default: express } = await import("express")
const { permissionsFor } = await import("@synergifund/shared")
const { AgentSetting, AgentThread, AiMonth, AiUsage } = await import("../src/models/index.js")
const voice = await import("../src/services/agent/voice.js")
const llm = await import("../src/services/agent/llm.js")
const catalog = await import("../src/services/agent/catalog.js")
const { openingOf, runAgent } = await import("../src/services/agent/run.js")
const { voiceRouter } = await import("../src/routes/voice.js")
const { ABOUT_LINE, GREETING_LINE, HOLD_LINE, STILL_LINE, ON_SCREEN_LINE, FAILED_LINE, PATIENCE } = voice
// What is said of WRITTEN when it is said from its opening paragraph (short and plain, so as written).
const OPENING = `You have 3 houses. ${voice.DETAILS_LINE}`

const sam = { _id: new mongoose.Types.ObjectId(), name: "Sam Taylor", role: "admin", aiConsentAt: new Date() }
const SETTINGS = { voice: "cedar", accent: "australian" }
const TURN = voice.wavFile(Buffer.alloc(16000 * 2, 1), 16000) // one second

let server
let base

before(async () => {
  await mongoose.connect(mongo.uri)
  const app = express()
  app.use(express.json())
  // Signed in as whoever the test says (the real app's requireAuth does this from the session cookie).
  app.use((req, res, next) => {
    const role = req.headers["x-role"] || "admin"
    req.user = role === "admin" ? sam : { _id: new mongoose.Types.ObjectId(), name: "Roman Diaz", role, aiConsentAt: new Date() }
    req.permissions = req.headers["x-no-agent"] ? [] : permissionsFor({ role })
    next()
  })
  app.use("/agent/voice", voiceRouter)
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  server.close()
  await mongoose.disconnect()
  await mongo.stop()
  await model.stop()
})

beforeEach(async () => {
  // (What the last test's Agent saves after its answer, such as the chat's name, is saved before the chats go.)
  await new Promise((resolve) => setTimeout(resolve, 50))
  model.reset()
  voice.forgetRecordedLines()
  Object.assign(PATIENCE, { decision: 2000, heard: 3000, stillWorking: 14000, takeBack: 20 })
  await Promise.all([AgentThread.deleteMany({}), AgentSetting.deleteMany({}), AiUsage.deleteMany({}), AiMonth.deleteMany({})])
})

/* ---------- a stand-in for the model service ---------- */

// A request's instructions as text (an Anthropic model's are marked to be cached, so they come in parts).
function instructionsOf(body) {
  const content = body.messages?.[0]?.content
  return typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text || "").join("") : ""
}

function sse(delta, extra = {}) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta }], ...extra })}\n\n`
}

// What the speech model was asked to say word for word, if this is such a request.
function lineAsked(body) {
  const last = body.messages[body.messages.length - 1].content
  if (typeof last !== "string") return null
  const match = /^\[Say exactly this to the caller, and nothing else: "(.*)"\]$/s.exec(last)
  return match ? match[1] : null
}

async function startFakeModelService() {
  const state = {}
  const reset = () => Object.assign(state, {
    requests: [], // { path, body }
    heard: "Hi there.",
    verdict: "NO",
    reply: "Hello! What can I do for you?",
    written: WRITTEN,
    spoken: SPOKEN,
    decideAfter: 0,
    heardAfter: 0,
    replyAfter: 0,
    planAfter: 0,
    speechFailures: [], // for the next spoken answers, in order: a status code, "early" or "cut"
    saysInstead: null, // (line) => what the model says when handed a line
    writerFails: false,
    planFails: false,
    // A lookup the Agent makes for a question (a tool's name): it plans one step, its data step looks it up and then
    // marks the plan done, and it answers. Unset: its plan step answers at once.
    lookup: null,
    // A second lookup its data step makes on its second turn (then it marks the plan done on its third).
    nextLookup: null,
    // A second step in its plan, started once the first is done.
    secondStep: false,
    // How long the data step takes over each turn after its first.
    dataAfter: 0,
    // The Agent's answer (streamed): how long before it starts, and between its opening paragraph and the rest.
    answerAfter: 0,
    answerPause: 0,
    answersStopped: 0,
    // For the next streamed answers, in order, how each breaks off after its opening paragraph: a status code (the
    // service says it failed) or "cut" (the stream just ends).
    answerBreaks: [],
    // How the data step leaves its plan once it has the facts.
    lastStatus: "completed",
    titleAfter: 0,
    memoryAfter: 0,
  })
  reset()
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const whole = (res, content, calls = []) => {
    const tool_calls = calls.map(([name, args], index) => ({ id: `call_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }))
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ provider: "Io Net", choices: [{ message: { role: "assistant", content, ...(tool_calls.length ? { tool_calls } : {}) } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }))
  }
  // (With `secondStep`, a second step that is only started once the first is done.)
  const plan = (status) => ["todo_write", { todos: [{ id: "1", content: "Find the loans", status }, ...(state.secondStep ? [{ id: "2", content: "Find the payments", status: status === "in_progress" ? "pending" : status }] : [])] }]
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const path = new URL(req.url, "http://localhost").pathname
    // The model list (which settings each takes) and one model's providers, as OpenRouter lists them.
    if (path.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ data: ["moonshotai/kimi-k3", "anthropic/claude-sonnet-5.5"].map((id) => ({ id, supported_parameters: ["tools", "reasoning", "max_tokens"] })) }))
      return
    }
    if (path.endsWith("/endpoints")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ data: { endpoints: [{ provider_name: "Io Net", tag: "io-net/fp8" }, { provider_name: "Wafer", tag: "wafer/fast" }] } }))
      return
    }
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}")
    state.requests.push({ path, body, at: Date.now() })
    if (req.headers.authorization !== "Bearer test-key") {
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "No auth credentials found" } }))
      return
    }
    if (path.endsWith("/audio/transcriptions")) {
      await wait(state.heardAfter)
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ text: state.heard, usage: { seconds: 1, cost: 0.0001 } }))
      return
    }
    const system = instructionsOf(body)
    if (system.includes("Write the answer to the person's question")) {
      let ended = false
      res.on("close", () => {
        if (!ended) state.answersStopped += 1
      })
      await wait(state.answerAfter)
      if (res.destroyed) return
      if (!body.stream) {
        ended = true
        return whole(res, state.written)
      }
      // The Agent's answer, streamed a few words at a time: its opening paragraph and the first word after it, then
      // (after `answerPause`) the rest.
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      const [opening, ...rest] = state.written.split("\n\n")
      const pieces = (text) => text.match(/\S+\s*/g) || []
      const put = (text) => !res.destroyed && res.write(text)
      for (const piece of pieces(opening)) put(sse({ content: piece }, { provider: "Io Net" }))
      if (rest.length) {
        const [next, ...more] = pieces(rest.join("\n\n"))
        put(sse({ content: `\n\n${next}` }))
        const broken = state.answerBreaks.shift()
        if (broken) {
          ended = true
          res.end(broken === "cut" ? "" : `data: ${JSON.stringify({ error: { message: "Provider returned error", code: broken } })}\n\n`)
          return
        }
        await wait(state.answerPause)
        if (res.destroyed) return
        for (const piece of more) put(sse({ content: piece }))
      }
      res.write(sse({}, { usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }))
      ended = true
      res.end("data: [DONE]\n\n")
      return
    }
    if (!body.stream) {
      if (body.modalities?.length === 1 && body.modalities[0] === "text") {
        await wait(state.decideAfter)
        return whole(res, state.verdict)
      }
      if (system.startsWith("You write what the SynergiFund Agent says aloud")) {
        if (state.writerFails) {
          res.writeHead(500, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "writer down" } }))
          return
        }
        return whole(res, state.spoken)
      }
      if (system.startsWith("You keep the SynergiFund Agent's memory")) {
        await wait(state.memoryAfter)
        return whole(res, '{"add": [], "update": [], "remove": []}')
      }
      if (system.includes("creates descriptive chat names")) {
        await wait(state.titleAfter)
        return whole(res, "Counting the houses")
      }
      if (state.lookup && system.includes("Your job in this step is to decide how to answer")) {
        state.dataTurns = 0
        return whole(res, "", [plan("pending")])
      }
      if (state.lookup && system.startsWith("You are the data step")) {
        const turn = (state.dataTurns = (state.dataTurns || 0) + 1)
        if (turn === 1) return whole(res, "", [plan("in_progress"), [state.lookup, {}]])
        await wait(state.dataAfter)
        if (turn === 2 && state.nextLookup) return whole(res, "", [[state.nextLookup, {}]])
        if (turn === 2 || (turn === 3 && state.nextLookup)) return whole(res, "Found the loans.", [plan(state.lastStatus)])
        return whole(res, "Still the loans.")
      }
      // The Agent's plan step: answering without a tool call is its answer.
      await wait(state.planAfter)
      if (state.planFails) {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: { message: "The model refused the request" } }))
        return
      }
      return whole(res, state.written)
    }
    // A spoken answer.
    const failure = state.speechFailures.shift()
    if (typeof failure === "number") {
      res.writeHead(failure, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: failure === 401 ? "No auth credentials found" : "Provider returned error" } }))
      return
    }
    const line = lineAsked(body)
    const text = line == null ? state.reply : state.saysInstead ? state.saysInstead(line) : line
    if (line == null) await wait(state.replyAfter)
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    const words = text.split(" ")
    for (const [index, word] of words.entries()) res.write(sse({ audio: { transcript: word + (index < words.length - 1 ? " " : "") } }))
    if (failure === "early") {
      res.end('data: {"error": {"message": "Provider returned error", "code": 502}}\n\n')
      return
    }
    // Speech in pieces that split a sample in two, as the real service's can.
    res.write(sse({ audio: { data: Buffer.alloc(4801, 2).toString("base64") } }))
    if (failure === "cut") {
      res.end('data: {"error": {"message": "Provider returned error", "code": 502}}\n\n')
      return
    }
    res.write(sse({ audio: { data: Buffer.alloc(4799, 2).toString("base64") } }))
    res.write(sse({}, { usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.02 } }))
    res.end("data: [DONE]\n\n")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/api/v1`,
    state,
    reset,
    stop: () => new Promise((resolve) => server.close(resolve)),
    // What was asked of the speech model aloud, of the deciding model, and of the text models.
    spoken: () => state.requests.filter((request) => request.body.modalities?.includes("audio")).map((request) => request.body),
    decisions: () => state.requests.filter((request) => request.body.modalities && !request.body.modalities.includes("audio")).map((request) => request.body),
    written: () => state.requests.filter((request) => request.path.endsWith("/chat/completions") && !request.body.modalities).map((request) => request.body),
  }
}

// Collects what a turn sends to the page.
function listener() {
  const events = []
  return {
    events,
    send: (event) => events.push(event),
    audio: (pcm) => events.push({ t: "audio", bytes: pcm.length }),
    kinds: () => events.map((event) => event.t),
    said: () => events.filter((event) => event.t === "say").map((event) => event.text).join(""),
    audioBytes: () => events.filter((event) => event.t === "audio").reduce((total, event) => total + event.bytes, 0),
    of: (kind) => events.filter((event) => event.t === kind),
  }
}

function newChat(messages = []) {
  return new AgentThread({ userId: sam._id, messages })
}

// Waits for `check` to come true (the Agent names a chat, records a line, after a turn's answer is said).
async function until(check, ms = 3000) {
  for (const end = Date.now() + ms; !(await check()); ) {
    if (Date.now() > end) throw new Error("It did not happen in time.")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const named = (id) => until(async () => (await AgentThread.findById(id))?.title === "Counting the houses")
const writerAsked = () => model.written().filter((body) => instructionsOf(body).startsWith("You write what the SynergiFund Agent says aloud"))

async function takeTurn(thread = newChat(), { signal, out = listener() } = {}) {
  await voice.voiceTurn({ user: sam, permissions: permissionsFor(sam), thread, wav: TURN, out, signal, temporaryFor: 60000 })
  return { out, thread: await AgentThread.findById(thread._id) }
}

// The page takes the turn back the moment `check` comes true rather than after a fixed time, so a slower machine
// still crosses at the same step of the turn.
async function takeTurnBackWhen(check, thread = newChat()) {
  const out = listener()
  const gone = new AbortController()
  const timer = setInterval(() => {
    if (!check(out)) return
    clearInterval(timer)
    gone.abort()
  }, 2)
  try {
    return await takeTurn(thread, { signal: gone.signal, out })
  } finally {
    clearInterval(timer)
  }
}

/* ---------- the turn's audio ---------- */

test("a turn is read from a WAV file and passed on as a clean one", () => {
  // With a chunk before the sound, as some recorders write.
  const pcm = Buffer.alloc(8000 * 2, 3)
  const plain = voice.wavFile(pcm, 8000)
  const extra = Buffer.concat([plain.subarray(0, 12), Buffer.from("LIST"), Buffer.from([4, 0, 0, 0]), Buffer.from("abcd"), plain.subarray(12)])
  const turn = voice.readTurn(extra)
  assert.equal(turn.seconds, 1)
  assert.equal(turn.sampleRate, 8000)
  assert.deepEqual(turn.wav, plain)
})

test("a recording that is not a turn is refused in words for the person", () => {
  const stereo = voice.wavFile(Buffer.alloc(32000), 16000)
  stereo.writeUInt16LE(2, 22)
  const eightBit = voice.wavFile(Buffer.alloc(32000), 16000)
  eightBit.writeUInt16LE(8, 34)
  for (const bad of [undefined, Buffer.from("not a recording"), Buffer.alloc(100), stereo, eightBit, voice.wavFile(Buffer.alloc(32000), 96000)]) {
    assert.throws(() => voice.readTurn(bad), { message: "That recording could not be read. Try saying it again." })
  }
  assert.throws(() => voice.readTurn(voice.wavFile(Buffer.alloc(16000 * 2 * 0.05), 16000)), { message: "Nothing was heard. Try saying it again." })
  assert.throws(() => voice.readTurn(voice.wavFile(Buffer.alloc(16000 * 2 * 62), 16000)), { message: "Keep each turn under 60 seconds." })
  assert.equal(voice.readTurn(voice.wavFile(Buffer.alloc(16000 * 2 * 60), 16000)).seconds, 60)
})

/* ---------- what the models are told ---------- */

test("the speech model is told who it is, how it sounds and that it looks nothing up itself", () => {
  const told = voice.voiceInstructions({ settings: SETTINGS })
  const parts = told.split("\n\n")
  // The shape the accent was measured under: name, accent, how to speak, what it does not know, the date, look-ups.
  assert.equal(parts[0], "Your name is the SynergiFund Agent.")
  assert.equal(parts[1], voice.accentNote("australian"))
  assert.match(parts[1], /^You speak English with a clear, natural Australian accent, like someone who grew up there\./)
  assert.match(parts[2], /^You are a friendly and helpful voice assistant on a live call\./)
  assert.match(parts[3], /^Apart from anything said above, you know nothing about the company's houses, loans, payments, documents or people\./)
  assert.match(parts[4], /^Today's date is \w+ \d+ \w+ \d{4}\.$/)
  assert.match(parts[5], /^Questions that need the company's records or the internet are looked up by another part of the system/)
  assert.match(parts[5], /never say you are checking or searching for something, and never make up live or current information/)
  assert.equal(parts.length, 6)
  // Neither the person's name, the records, the team's notes nor the houses are put in front of it.
  assert.doesNotMatch(told, /Sam|Team knowledge|houses .* can see/)
})

test("a line to say comes under instructions that say nothing of looking things up", () => {
  const told = voice.lineInstructions(SETTINGS)
  assert.equal(told.split("\n\n").length, 3)
  assert.doesNotMatch(told, /looked up|looking something up/)
  assert.equal(voice.sayRequest("Hi."), '[Say exactly this to the caller, and nothing else: "Hi."]')
})

test("the accent is asked for in the instructions and again before the turn, or not at all", () => {
  assert.deepEqual(voice.accentReminder("british"), [{ role: "system", content: "(You are speaking in your British accent.)" }])
  for (const none of ["none", "martian", undefined]) {
    assert.equal(voice.accentNote(none), "")
    assert.deepEqual(voice.accentReminder(none), [])
  }
  assert.equal(voice.voiceInstructions({ settings: { voice: "cedar", accent: "none" } }).split("\n\n").length, 5)
})

test("the deciding model's reply is a request for the records, or nothing", () => {
  assert.deepEqual(voice.parseVerdict("ASK\nWho is the lender on 876 Fields Rd?"), { question: "Who is the lender on 876 Fields Rd?" })
  assert.deepEqual(voice.parseVerdict("ask\n<What do we owe Kiavi?>\n"), { question: "What do we owe Kiavi?" })
  assert.deepEqual(voice.parseVerdict("ASK\nList the houses\nin Jacksonville"), { question: "List the houses in Jacksonville" })
  // The request on the ASK line itself, or the word in bold.
  assert.deepEqual(voice.parseVerdict("ASK: Who is the lender on Maple Street?"), { question: "Who is the lender on Maple Street?" })
  assert.deepEqual(voice.parseVerdict("**ASK**\nWhat is due this week?"), { question: "What is due this week?" })
  for (const about of ["ABOUT", "about.", " ABOUT \n", "**ABOUT**"]) assert.deepEqual(voice.parseVerdict(about), { about: true })
  for (const none of ["NO", "", null, "ASK", "ASK:", "SEARCH\nsomething", "Sure, here you go.", "ABOUT\nthe houses", "About the houses", "Asking around", "WAIT"]) assert.equal(voice.parseVerdict(none), null)
  const told = voice.routerInstructions({ user: sam })
  assert.match(told, /You never answer Sam yourself\./)
  assert.match(told, /^ASK$/m)
  assert.match(told, /^ABOUT$/m)
  assert.match(told, /with whatever "it", "they" or "that one" stands for written out/)
})

test("what is said of an answer is one plain line of a sayable length", () => {
  assert.equal(voice.spokenLine(' **About** "four hundred" thousand.\n\nIt is on the `screen`. '), "About four hundred thousand. It is on the screen.")
  const long = voice.spokenLine(`${"word ".repeat(150)}. Second sentence that runs past the end ${"x".repeat(200)}`)
  assert.ok(long.length <= 700)
  assert.equal(voice.spokenLine(null), "")
})

test("a line counts as said when its words are the same", () => {
  assert.equal(voice.sameWords("One moment — let me look that up!", HOLD_LINE), true)
  assert.equal(voice.sameWords("One moment, let me check that.", HOLD_LINE), false)
  assert.equal(voice.sameWords("", HOLD_LINE), false)
})

test("earlier turns go to the speech model as text, an answer by what was said aloud", () => {
  const thread = newChat([
    { role: "user", content: "How many houses do we have?", voice: true },
    { role: "assistant", content: WRITTEN, spoken: SPOKEN, voice: true },
    { role: "user", content: "Typed: list the **loans** on [88 Demo Rd](/properties/1)" },
    { role: "assistant", content: "| Lender | Balance |\n|---|---|\n| Kiavi | $100,000 |\n\n```email\nTo: a@b.c\n```" },
    { role: "assistant", content: "Error: the model failed", error: true },
    { role: "assistant", content: "" },
  ])
  assert.deepEqual(voice.historyFor(thread), [
    { role: "user", content: "How many houses do we have?" },
    { role: "assistant", content: SPOKEN },
    { role: "user", content: "Typed: list the loans on 88 Demo Rd" },
    { role: "assistant", content: "Lender Balance --- --- Kiavi $100,000" },
  ])
  const many = newChat(Array.from({ length: 30 }, (unused, index) => ({ role: "user", content: `Turn ${index}` })))
  assert.deepEqual(voice.historyFor(many).map((message) => message.content), Array.from({ length: 12 }, (unused, index) => `Turn ${index + 18}`))
  assert.deepEqual(voice.historyFor(null), [])
})

/* ---------- the speech model ---------- */

test("speech arrives in whole samples with its words, and is counted as voice spending", async () => {
  const pieces = []
  let words = ""
  const meter = { feature: "voice", userId: sam._id, cleared: false }
  const reply = await voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar", meter, onAudio: (pcm) => pieces.push(pcm.length), onText: (text) => { words += text } })
  assert.deepEqual(reply, { text: "Hello! What can I do for you?", spoke: true, problem: "" })
  assert.equal(words, reply.text)
  assert.deepEqual(pieces, [4800, 4800]) // 4801 + 4799 bytes came: the odd byte waited for its other half
  const [asked] = model.spoken()
  assert.deepEqual({ ...asked, messages: undefined }, { model: "openai/gpt-audio", stream: true, modalities: ["text", "audio"], audio: { voice: "cedar", format: "pcm16" }, usage: { include: true }, messages: undefined })
  await llm.usageSettled()
  const [usage] = await AiUsage.find().lean()
  assert.deepEqual([usage.feature, String(usage.userId), usage.model, usage.cost, usage.promptTokens], ["voice", String(sam._id), "openai/gpt-audio", 0.02, 100])
  assert.equal((await AiMonth.findOne().lean()).cost, 0.02)
})

for (const [failure, name] of [[503, "the provider refuses the request"], [500, "the service fails"], ["early", "the provider gives up as the answer starts"]]) {
  test(`speech is asked for once more when ${name}`, async () => {
    model.state.speechFailures = [failure]
    let words = ""
    const reply = await voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar", onText: (text) => { words += text } })
    assert.equal(reply.text, "Hello! What can I do for you?")
    // The words that came before the first try failed are not said twice.
    assert.equal(words, reply.text)
    const [first, second] = model.spoken()
    assert.deepEqual(first, second)
    assert.equal(model.spoken().length, 2)
  })
}

test("speech that fails twice, or in a way a second try cannot get past, is not asked for again", async () => {
  model.state.speechFailures = [503, 503]
  await assert.rejects(voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar" }), { message: "Provider returned error", notAnswered: true })
  assert.equal(model.spoken().length, 2)
  model.reset()
  model.state.speechFailures = [401]
  await assert.rejects(voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar" }), { message: "No auth credentials found" })
  assert.equal(model.spoken().length, 1)
  model.reset()
  model.state.speechFailures = [429]
  await assert.rejects(voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar" }), { notAnswered: true })
  assert.equal(model.spoken().length, 1)
})

test("speech cut off part-way stands as far as it got and is not said over again", async () => {
  model.state.speechFailures = ["cut"]
  const reply = await voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar" })
  assert.deepEqual([reply.spoke, reply.problem, reply.text], [true, "Provider returned error", "Hello! What can I do for you?"])
  assert.equal(model.spoken().length, 1)
})

test("speech stops being made when the person stops listening", async () => {
  model.state.replyAfter = 300
  const gone = new AbortController()
  const speaking = voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar", signal: gone.signal })
  setTimeout(() => gone.abort(), 50)
  await assert.rejects(speaking, { name: "AbortError" })
  assert.equal(model.spoken().length, 1) // and it is not asked for again
})

test("a spent budget stops speech before it is asked for", async () => {
  await AgentSetting.create({ key: "org", monthlyLimit: 5 })
  const { teamMonth } = await import("../src/services/agent/llm.js")
  await AiMonth.create({ month: teamMonth(), cost: 5 })
  await assert.rejects(voice.speak({ messages: [{ role: "user", content: "hello" }], voice: "cedar", meter: { feature: "voice", userId: sam._id, cleared: false } }), { budgetReached: true })
  assert.equal(model.state.requests.length, 0)
})

test("a line said while the Agent works is recorded once and kept", async () => {
  const first = await voice.recordedLine(HOLD_LINE, SETTINGS)
  const again = await voice.recordedLine(HOLD_LINE, SETTINGS)
  assert.equal(first.length, 9600)
  assert.equal(again, first)
  assert.equal(model.spoken().length, 1)
  const [asked] = model.spoken()
  assert.deepEqual(asked.messages, [
    { role: "system", content: voice.lineInstructions(SETTINGS) },
    { role: "system", content: "(You are speaking in your Australian accent.)" },
    { role: "user", content: voice.sayRequest(HOLD_LINE) },
  ])
  // Another voice is another recording.
  await voice.recordedLine(HOLD_LINE, { voice: "marin", accent: "indian" })
  assert.equal(model.spoken().length, 2)
})

test("a line the model will not say as written is asked for twice, then left to be said when needed", async () => {
  model.state.saysInstead = () => "I'm sorry, I can't look things up."
  assert.equal(await voice.recordedLine(HOLD_LINE, SETTINGS), null)
  assert.equal(model.spoken().length, 2)
  // Nothing wrong was kept: the next turn asks afresh.
  model.state.saysInstead = null
  assert.equal((await voice.recordedLine(HOLD_LINE, SETTINGS)).length, 9600)
})

/* ---------- a turn the Agent answers by itself ---------- */

test("small talk is answered aloud in one go and kept in the chat", async () => {
  const { out, thread } = await takeTurn()
  assert.deepEqual([...new Set(out.kinds())].sort(), ["audio", "done", "heard", "route", "say", "thread"])
  assert.deepEqual(out.of("route"), [{ t: "route", ask: false }])
  assert.deepEqual(out.of("heard"), [{ t: "heard", text: "Hi there." }])
  assert.equal(out.said(), "Hello! What can I do for you?")
  assert.equal(out.audioBytes(), 9600)
  assert.deepEqual(out.events[out.events.length - 1], { t: "done", threadId: String(thread._id), asked: false, spoken: "Hello! What can I do for you?" })
  assert.deepEqual(out.of("thread"), [{ t: "thread", id: String(thread._id) }])
  // Nothing reached the page before it was known that the reply was wanted.
  assert.ok(out.kinds().indexOf("route") < out.kinds().indexOf("audio"))

  assert.deepEqual(thread.messages.map((message) => [message.role, message.content, message.voice, message.spoken]), [
    ["user", "Hi there.", true, undefined],
    ["assistant", "Hello! What can I do for you?", true, "Hello! What can I do for you?"],
  ])
  assert.equal(thread.title, "Hi there.")

  // One request heard the turn and answered it: the instructions, the reminder, then the audio.
  const [reply] = model.spoken()
  assert.deepEqual(reply.messages.slice(0, -1), [
    { role: "system", content: voice.voiceInstructions({ settings: SETTINGS }) },
    { role: "system", content: "(You are speaking in your Australian accent.)" },
  ])
  const heardAs = reply.messages[reply.messages.length - 1]
  assert.equal(heardAs.role, "user")
  assert.deepEqual(heardAs.content, [{ type: "input_audio", input_audio: { data: TURN.toString("base64"), format: "wav" } }])
  // The deciding request heard the same audio, asked for text only, with instructions of its own.
  const [decision] = model.decisions()
  assert.deepEqual([decision.model, decision.modalities, decision.temperature], ["openai/gpt-audio", ["text"], 0])
  assert.deepEqual(decision.messages, [{ role: "system", content: voice.routerInstructions({ user: sam }) }, heardAs])
  // The transcriber took several languages.
  const transcription = model.state.requests.find((request) => request.path.endsWith("/audio/transcriptions")).body
  assert.deepEqual([transcription.model, transcription.language, transcription.input_audio.format], ["deepgram/nova-3", "multi", "wav"])
  // The records Agent was never asked, and everything was counted as voice.
  assert.deepEqual(model.written(), [])
  await llm.usageSettled()
  assert.deepEqual([...new Set((await AiUsage.find().lean()).map((usage) => usage.feature))], ["voice"])
})

test("a later turn is answered knowing the chat so far", async () => {
  const thread = newChat([{ role: "user", content: "How many houses?", voice: true }, { role: "assistant", content: WRITTEN, spoken: SPOKEN, voice: true }])
  await thread.save()
  await takeTurn(thread)
  const [reply] = model.spoken()
  assert.deepEqual(reply.messages.slice(1, 4), [
    { role: "user", content: "How many houses?" },
    { role: "assistant", content: SPOKEN },
    { role: "system", content: "(You are speaking in your Australian accent.)" },
  ])
  assert.deepEqual(model.decisions()[0].messages.slice(1, 3), reply.messages.slice(1, 3))
  // The written answer, with its table, never went to the speech model.
  assert.doesNotMatch(JSON.stringify(model.spoken()), /88 Demo Rd/)
})

test("an exchange in which nothing was made out is not kept", async () => {
  model.state.heard = ""
  const thread = newChat()
  const out = listener()
  await voice.voiceTurn({ user: sam, permissions: permissionsFor(sam), thread, wav: TURN, out, temporaryFor: 60000 })
  assert.equal(await AgentThread.countDocuments(), 0)
  assert.deepEqual(out.of("thread"), [])
  assert.deepEqual(out.events[out.events.length - 1], { t: "done", threadId: "", asked: false, spoken: "Hello! What can I do for you?" })
})

test("what the Agent can do is said as a line of its own, not in the speech model's words", async () => {
  Object.assign(model.state, { verdict: "ABOUT", heard: "What can you help me with?" })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), ABOUT_LINE)
  assert.deepEqual(out.of("route"), [{ t: "route", ask: false }])
  assert.deepEqual(out.events[out.events.length - 1], { t: "done", threadId: String(thread._id), asked: false, spoken: ABOUT_LINE })
  assert.deepEqual(thread.messages.map((message) => [message.role, message.content, message.voice]), [["user", "What can you help me with?", true], ["assistant", ABOUT_LINE, true]])
  // The line was handed to the speech model to say (and is kept for the next time); the records Agent was not asked.
  assert.deepEqual(model.spoken().filter((body) => lineAsked(body) != null).map(lineAsked), [ABOUT_LINE])
  assert.deepEqual(model.written(), [])
  await takeTurn()
  assert.equal(model.spoken().filter((body) => lineAsked(body) === ABOUT_LINE).length, 1)
})

test("a reply does not wait long for a slow decision", async () => {
  Object.assign(PATIENCE, { decision: 60 })
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", decideAfter: 500 })
  const { out } = await takeTurn()
  assert.deepEqual(out.of("route"), [{ t: "route", ask: false }])
  assert.equal(out.said(), "Hello! What can I do for you?")
  assert.deepEqual(model.written(), [])
})

/* ---------- a turn that goes to the records ---------- */

test("a question for the records is asked of the Agent, and its answer is said in short", async () => {
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", heard: "how many houses we have" })
  const { out, thread } = await takeTurn()

  // The person hears the hold line at once, then what the writer made of the written answer.
  assert.deepEqual(out.of("route"), [{ t: "route", ask: true, question: "How many houses do we have?" }])
  assert.equal(out.said(), `${HOLD_LINE} ${SPOKEN}`)
  // The page is told the written answer is in the chat once the Agent is done, before it is said in short.
  const saved = out.kinds().indexOf("saved")
  assert.equal(out.of("saved").length, 1)
  assert.ok(saved > out.kinds().lastIndexOf("status"))
  assert.equal(out.events.slice(saved).filter((event) => event.t === "say").map((event) => event.text).join("").trim(), SPOKEN)
  assert.equal(out.audioBytes(), 9600 * 2)
  assert.ok(out.of("status").some((event) => event.title === "Understanding the question"))
  assert.deepEqual(out.events[out.events.length - 1], { t: "done", threadId: String(thread._id), asked: true, spoken: SPOKEN })
  assert.ok(out.kinds().indexOf("thread") < out.kinds().indexOf("status"))

  // The chat holds the question as the deciding model heard it and the Agent's whole written answer.
  const [question, answer] = thread.messages
  assert.deepEqual([question.role, question.content, question.voice], ["user", "How many houses do we have?", true])
  assert.deepEqual([answer.role, answer.content, answer.spoken, answer.voice, answer.error], ["assistant", WRITTEN, SPOKEN, true, false])
  assert.equal(thread.messages.length, 2)
  await named(thread._id) // named by the Agent, as a typed chat is

  // The Agent's own steps ran as for a typed question (its plan step answered).
  const plan = model.written().find((body) => instructionsOf(body).startsWith("You are the SynergiFund agent"))
  assert.deepEqual(plan.messages[plan.messages.length - 1], { role: "user", content: "How many houses do we have?" })
  // The writer was shown the question and the written answer.
  const writer = model.written().find((body) => instructionsOf(body).startsWith("You write what the SynergiFund Agent says aloud"))
  assert.deepEqual([writer.model, writer.reasoning], ["anthropic/claude-haiku-5.5", { enabled: false }])
  assert.equal(writer.messages[1].content, `What Sam asked:\nHow many houses do we have?\n\nThe written answer on their screen:\n${WRITTEN}`)

  // The speech model was handed lines to say and nothing else: never the written answer or a tool.
  const lines = model.spoken().filter((body) => lineAsked(body) != null)
  assert.deepEqual(lines.map(lineAsked), [HOLD_LINE, SPOKEN])
  const saying = lines[1]
  assert.deepEqual(saying.messages, [
    { role: "system", content: voice.lineInstructions(SETTINGS) },
    { role: "user", content: "How many houses do we have?" },
    { role: "assistant", content: HOLD_LINE },
    { role: "system", content: "(You are speaking in your Australian accent.)" },
    { role: "user", content: voice.sayRequest(SPOKEN) },
  ])
  for (const body of model.spoken()) {
    assert.equal(body.tools, undefined)
    assert.doesNotMatch(JSON.stringify(body), /88 Demo Rd/)
  }
  // Its own reply to the turn was dropped, never played.
  assert.doesNotMatch(out.said(), /What can I do for you/)
  // The Agent's work is counted as the Agent's, the speaking as voice.
  await llm.usageSettled()
  const features = new Set((await AiUsage.find().lean()).map((usage) => usage.feature))
  assert.ok(features.has("agent") && features.has("voice"))
})

test("a long look-up is said to be still going, once", async () => {
  Object.assign(PATIENCE, { stillWorking: 80 })
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", planAfter: 400 })
  const { out } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${STILL_LINE} ${SPOKEN}`)
  // The answer is asked for as if both lines had been said.
  const saying = model.spoken().find((body) => lineAsked(body) === SPOKEN)
  assert.deepEqual(saying.messages[2], { role: "assistant", content: `${HOLD_LINE} ${STILL_LINE}` })
})

test("the answer is said without waiting for the chat to be named or for what was learned", async () => {
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", titleAfter: 1500, memoryAfter: 1500 })
  const started = Date.now()
  const { out, thread } = await takeTurn()
  assert.ok(Date.now() - started < 1200, `the turn took ${Date.now() - started} ms`)
  assert.equal(out.said(), `${HOLD_LINE} ${SPOKEN}`)
  assert.equal(thread.messages[1].spoken, SPOKEN)
  // The chat is named a moment later all the same.
  await named(thread._id)
})

test("a short, plain answer is said as written, without the writer", async () => {
  Object.assign(model.state, { verdict: "ASK\nWho is the lender on 876 Fields Rd?", written: "The lender on 876 Fields Rd is **Kiavi**." })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} The lender on 876 Fields Rd is Kiavi.`)
  assert.equal(writerAsked().length, 0)
  assert.deepEqual([thread.messages[1].content, thread.messages[1].spoken], ["The lender on 876 Fields Rd is **Kiavi**.", "The lender on 876 Fields Rd is Kiavi."])
  await named(thread._id)
})

test("only a short, plain written answer is said as it is", () => {
  assert.equal(voice.sayableAnswer("The lender on 876 Fields Rd is **Kiavi**."), "The lender on 876 Fields Rd is Kiavi.")
  assert.equal(voice.sayableAnswer("No loans mature in the next 90 days.\n\nAll 3 open loans are current."), "No loans mature in the next 90 days. All 3 open loans are current.")
  const notPlain = [WRITTEN, "Two loans:\n- Kiavi\n- Lima One", "Two loans:\n1. Kiavi\n2. Lima One", "## Loans\nKiavi", "[Purchase Contract.pdf](/documents/abc)", "See https://zillow.com", "```email\nTo: jane@example.com\n```", "word ".repeat(61), "They are $1, $2, $3 and $4.", ""]
  for (const written of notPlain) assert.equal(voice.sayableAnswer(written), "", written)
})

test("after its first lookup the Agent says what it is looking at, once its line is recorded", async () => {
  await modelsKnown()
  Object.assign(model.state, { verdict: "ASK\nWhich loans mature soon?", lookup: "list_loans" })
  const line = voice.PROGRESS_LINES.list_loans
  const first = await takeTurn()
  // The first time, the line is only recorded: no answer waits for it.
  assert.equal(first.out.said(), `${HOLD_LINE} ${OPENING}`)
  assert.ok(first.out.of("status").some((event) => event.title === "Reading loans"))
  // The data step looked the loans up and marked its plan done, and that ended it: no turn more just to say so.
  const dataSteps = () => model.written().filter((body) => instructionsOf(body).startsWith("You are the data step"))
  assert.equal(dataSteps().length, 2)
  // (Its answer was written from the loans while it marked the plan done.)
  const answering = model.written().find((body) => instructionsOf(body).includes("Write the answer to the person's question"))
  assert.match(answering.messages[answering.messages.length - 1].content, /"status":"completed"[\s\S]*Notes from the data step - none[\s\S]*### list_loans/)
  await until(() => model.spoken().some((body) => lineAsked(body) === line))
  await named(first.thread._id)

  // From then on it is said after the hold line, while the Agent works.
  const second = await takeTurn()
  assert.equal(second.out.said(), `${HOLD_LINE} ${line} ${OPENING}`)
  assert.equal(model.spoken().filter((body) => lineAsked(body) === line).length, 1)
  const saying = model.spoken().filter((body) => lineAsked(body) === OPENING).pop()
  assert.deepEqual(saying.messages[2], { role: "assistant", content: `${HOLD_LINE} ${line}` })
  await named(second.thread._id)
})

/* ---------- how quickly the Agent works ---------- */

// The model list and the providers' names are fetched in the background; these tests wait for them first.
async function modelsKnown() {
  await catalog.openRouterModels()
  await until(() => catalog.providerSlug("moonshotai/kimi-k3", "Io Net") === "io-net")
}
const step = (text) => model.written().filter((body) => instructionsOf(body).includes(text))
const silent = { headersSent: true, writableEnded: false, on() {}, write() {}, end() {} }

test("the Agent thinks briefly where that is enough, caches its instructions, and keeps its data step with one provider", async () => {
  await modelsKnown()
  Object.assign(model.state, { verdict: "ASK\nWhich loans mature soon?", lookup: "list_loans" })
  const { out } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${OPENING}`)
  const [plan] = step("Your job in this step")
  const data = step("You are the data step")
  const [answer] = step("Write the answer to the person's question")
  // The instructions are marked to be cached for the Anthropic model; the data step's model caches by itself.
  for (const body of [plan, answer]) assert.deepEqual(body.messages[0].content[0].cache_control, { type: "ephemeral" })
  assert.equal(typeof data[0].messages[0].content, "string")
  // The data step and a spoken question's answer think briefly; the plan as it always did.
  assert.deepEqual(data.map((body) => body.reasoning), [{ effort: "low" }, { effort: "low" }])
  assert.deepEqual(answer.reasoning, { effort: "low" })
  assert.equal(plan.reasoning, undefined)
  // The data step's second turn goes to the provider that served its first.
  assert.equal(data[0].provider, undefined)
  assert.deepEqual(data[1].provider, { order: ["io-net"], allow_fallbacks: true })
})

test("a typed question that weighs things up is answered with full thought, a plain lookup briefly", async () => {
  await modelsKnown()
  const ask = async (lookup) => {
    model.reset()
    Object.assign(model.state, { lookup })
    const thread = newChat([{ role: "user", content: "Which loans mature soon?" }])
    await runAgent({ user: sam, permissions: permissionsFor(sam), thread, prompt: "Which loans mature soon?", res: silent, settings: await llm.agentSettings() })
    return step("Write the answer to the person's question")[0]
  }
  assert.deepEqual((await ask("list_loans")).reasoning, { effort: "low" })
  for (const lookup of ["check_records", "portfolio_summary"]) assert.equal((await ask(lookup)).reasoning, undefined, lookup)
})

test("a model not known to take a setting is not sent it", async () => {
  await modelsKnown()
  await AgentSetting.create({ key: "org", taskModel: "acme/plain-tools", decisionModel: "acme/plain-answers" })
  Object.assign(model.state, { verdict: "ASK\nWhich loans mature soon?", lookup: "list_loans" })
  await takeTurn()
  for (const body of model.written().filter((item) => item.model.startsWith("acme/"))) {
    assert.equal(body.reasoning, undefined)
    assert.equal(typeof body.messages[0].content, "string")
  }
  assert.ok(step("You are the data step").length >= 2)
})

test("an answer is started as soon as the lookups are back, and used when the data step looks up nothing more", async () => {
  await modelsKnown()
  Object.assign(model.state, { lookup: "list_loans", dataAfter: 300 })
  const thread = newChat([{ role: "user", content: "Which loans mature soon?" }])
  await runAgent({ user: sam, permissions: permissionsFor(sam), thread, prompt: "Which loans mature soon?", res: silent, settings: await llm.agentSettings() })
  const asked = (text) => model.state.requests.filter((request) => instructionsOf(request.body).includes(text))
  const answers = asked("Write the answer to the person's question")
  const data = asked("You are the data step")
  // One answer, asked for while the data step's last turn (300 ms here) was still under way.
  assert.equal(answers.length, 1)
  assert.equal(data.length, 2)
  assert.ok(answers[0].at - data[1].at < 250, `the answer was asked for ${answers[0].at - data[1].at} ms into the data step's last turn`)
  assert.equal(model.state.answersStopped, 0)
  assert.deepEqual([thread.messages[1].content, thread.messages[1].error], [WRITTEN, false])
})

test("an early answer is stopped when the data step looks up more, and the answer is written from everything", async () => {
  await modelsKnown()
  Object.assign(model.state, { lookup: "list_loans", nextLookup: "list_properties", dataAfter: 150, answerAfter: 400 })
  const thread = newChat([{ role: "user", content: "Which loans mature soon?" }])
  await runAgent({ user: sam, permissions: permissionsFor(sam), thread, prompt: "Which loans mature soon?", res: silent, settings: await llm.agentSettings() })
  const answers = step("Write the answer to the person's question").map((body) => body.messages[body.messages.length - 1].content)
  assert.equal(answers.length, 2)
  assert.equal(model.state.answersStopped, 1)
  assert.doesNotMatch(answers[0], /### list_properties/)
  assert.match(answers[1], /### list_loans[\s\S]*### list_properties/)
  assert.equal(thread.messages[1].content, WRITTEN)
  // What the stopped one was sent is counted as spent, by its length.
  await llm.usageSettled()
  const answering = await AiUsage.find({ model: "anthropic/claude-sonnet-5.5" }).lean()
  assert.ok(answering.some((usage) => usage.estimated && usage.promptTokens > 100))
})

test("no answer is started early while a step of the plan is still to be started", async () => {
  await modelsKnown()
  Object.assign(model.state, { lookup: "list_loans", secondStep: true, dataAfter: 150 })
  const thread = newChat([{ role: "user", content: "Which loans and payments are due?" }])
  await runAgent({ user: sam, permissions: permissionsFor(sam), thread, prompt: "Which loans and payments are due?", res: silent, settings: await llm.agentSettings() })
  const asked = (text) => model.state.requests.filter((request) => instructionsOf(request.body).includes(text))
  const [answer, ...more] = asked("Write the answer to the person's question")
  assert.equal(more.length, 0)
  // (Asked for once the data step's last turn had come back.)
  assert.ok(answer.at - asked("You are the data step")[1].at >= 140)
  assert.equal(thread.messages[1].content, WRITTEN)
})

test("an answer's opening paragraph is known once it is written and more has begun after it", () => {
  // Not yet: the paragraph may still be being written, or nothing has begun after it.
  for (const text of ["", "You have **3 houses**.", "You have **3 houses**.\n\n", "No loan matures soon.\nThe clos", "1"]) assert.equal(openingOf(text), "", text)
  assert.equal(openingOf("You have **3 houses**.\n\n|"), "You have **3 houses**.")
  assert.equal(openingOf("\nNo loan matures soon.\nThe closest is in May.\n\nMore"), "No loan matures soon. The closest is in May.")
  assert.equal(openingOf("**No loans** mature soon.\n\nMore"), "**No loans** mature soon.")
  assert.equal(openingOf("Is it the loan on 88 Demo Rd?\n\nMore"), "Is it the loan on 88 Demo Rd?")
  // None to say: the answer opens with a table, list, heading or block, or with a line that is not a whole sentence.
  const none = ["| Address | Status |\n|---|---|\n", "| Addr", "## Loans\n\nKiavi", "- Kiavi\n- Lima One\n\nMore", "```email\nTo: jane@example.com\n```\n\nMore", "Two loans:\n- Kiavi", "Hi Jane,\n\nThanks for", "**Summary**\n\nMore", "[Purchase Contract.pdf](/documents/abc)\n\nMore", "Subject: Payoff for 88 Demo Rd\n\nHi"]
  for (const text of none) assert.equal(openingOf(text), null, text)
})

test("an answer whose stream fails part-way or stops before its end is asked for again, and its opening passed on once", async () => {
  await modelsKnown()
  Object.assign(model.state, { lookup: "list_loans", answerBreaks: [502, "cut"] })
  const thread = newChat([{ role: "user", content: "Which loans mature soon?" }])
  const openings = []
  await runAgent({ user: sam, permissions: permissionsFor(sam), thread, prompt: "Which loans mature soon?", res: silent, settings: await llm.agentSettings(), onLead: (opening, used) => openings.push(opening) })
  assert.equal(step("Write the answer to the person's question").length, 3)
  assert.deepEqual([thread.messages[1].content, thread.messages[1].error], [WRITTEN, false])
  assert.deepEqual(openings, ["You have **3 houses**."])
})

test("an early answer is not used when the data step leaves the plan otherwise than it was told", async () => {
  await modelsKnown()
  Object.assign(model.state, { lookup: "list_loans", lastStatus: "cancelled", dataAfter: 150 })
  const thread = newChat([{ role: "user", content: "Which loans mature soon?" }])
  await runAgent({ user: sam, permissions: permissionsFor(sam), thread, prompt: "Which loans mature soon?", res: silent, settings: await llm.agentSettings() })
  const plans = step("Write the answer to the person's question").map((body) => /Plan - (.*)/.exec(body.messages[body.messages.length - 1].content)[1])
  // The early one was told the step was done; the one used, that it was cancelled.
  assert.equal(plans.length, 2)
  assert.match(plans[0], /"status":"completed"/)
  assert.match(plans[1], /"status":"cancelled"/)
  assert.equal(thread.messages[1].content, WRITTEN)
})

test("a spoken answer is said from its opening as soon as that is written, before the rest is", async () => {
  await modelsKnown()
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", lookup: "list_properties", answerPause: 300 })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${OPENING}`)
  // The page is told the answer has begun, and hears it, before the whole of it is in the chat.
  const kinds = out.kinds()
  const saved = kinds.indexOf("saved")
  assert.ok(kinds.indexOf("answering") !== -1 && kinds.indexOf("answering") < saved)
  assert.ok(kinds.indexOf("audio", kinds.indexOf("answering")) < saved)
  // A short, plain opening is said as written; the whole answer is in the chat, said as that.
  assert.equal(writerAsked().length, 0)
  assert.deepEqual([thread.messages[1].content, thread.messages[1].spoken], [WRITTEN, OPENING])
  assert.equal(out.events[out.events.length - 1].spoken, OPENING)
  await named(thread._id)
})

test("a longer opening is put in spoken words by the writer, which is told more follows on the screen", async () => {
  await modelsKnown()
  const written = "You have **3 houses** worth $412,000, bought for $300,000 in 2025, with $45,000 of rehab left.\n\n| Address | Status |\n|---|---|\n| 88 Demo Rd | Rehab |"
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", lookup: "list_properties", written, answerPause: 300 })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${SPOKEN}`)
  assert.ok(out.kinds().indexOf("answering") < out.kinds().indexOf("saved"))
  const [writer] = writerAsked()
  assert.equal(writer.messages[1].content, `What Sam asked:\nHow many houses do we have?\n\nThe opening of the written answer (the rest of it is still being written, and they will see it on their screen):\n${written.split("\n\n")[0]}`)
  assert.equal(thread.messages[1].spoken, SPOKEN)
  await named(thread._id)
})

test("an answer that tells of a change to confirm is said from the whole of it", async () => {
  await modelsKnown()
  Object.assign(model.state, { verdict: "ASK\nRename the contract to 88 Demo PSA", lookup: "rename_document", answerPause: 100 })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${SPOKEN}`)
  assert.equal(out.of("answering").length, 0)
  assert.equal(writerAsked()[0].messages[1].content, `What Sam asked:\nRename the contract to 88 Demo PSA\n\nThe written answer on their screen:\n${WRITTEN}`)
  await named(thread._id)
})

test("the opening of an early answer that was dropped is not said", async () => {
  await modelsKnown()
  Object.assign(model.state, { verdict: "ASK\nWhich loans mature soon?", lookup: "list_loans", nextLookup: "list_properties", dataAfter: 150, answerPause: 400 })
  const { out, thread } = await takeTurn()
  assert.equal(model.state.answersStopped, 1)
  assert.equal(out.said(), `${HOLD_LINE} ${OPENING}`)
  assert.equal(model.spoken().filter((body) => lineAsked(body) === OPENING).length, 1)
  assert.equal(thread.messages[1].spoken, OPENING)
  await named(thread._id)
})

test("when the short answer cannot be written, the person is pointed to the screen", async () => {
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", writerFails: true })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${ON_SCREEN_LINE}`)
  assert.equal(thread.messages[1].content, WRITTEN)
  assert.equal(thread.messages[1].spoken, ON_SCREEN_LINE)
})

test("an answer the Agent could not finish is said to have failed", async () => {
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", planFails: true })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${FAILED_LINE}`)
  const answer = thread.messages[1]
  assert.deepEqual([answer.role, answer.error, answer.spoken], ["assistant", true, undefined])
  // No short version is written of an answer that is not there.
  assert.equal(model.written().filter((body) => instructionsOf(body).startsWith("You write what the SynergiFund Agent says aloud")).length, 0)
  assert.equal(out.events[out.events.length - 1].asked, true)
})

test("an answer that fails after its opening was said is said to have failed too", async () => {
  await modelsKnown()
  // (The early answer fails after its opening, and so does the one asked for once more.)
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", lookup: "list_properties", answerBreaks: [400, 400] })
  const { out, thread } = await takeTurn()
  assert.equal(out.said(), `${HOLD_LINE} ${OPENING} ${FAILED_LINE}`)
  assert.deepEqual([thread.messages[1].error, thread.messages[1].spoken], [true, undefined])
})

test("a person who leaves while the Agent works still gets the answer in the chat, unspoken", async () => {
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", planAfter: 200 })
  // Gone once the Agent is at work on the answer.
  const { out, thread } = await takeTurnBackWhen(() => model.written().some((body) => instructionsOf(body).startsWith("You are the SynergiFund agent")))
  assert.equal(thread.messages[1].content, WRITTEN)
  assert.equal(thread.messages[1].spoken, undefined)
  assert.doesNotMatch(out.said(), /three houses/)
  assert.equal(model.spoken().filter((body) => lineAsked(body) === SPOKEN).length, 0)
  // Nor is a short version written for nobody to hear.
  assert.equal(model.written().filter((body) => instructionsOf(body).startsWith("You write what the SynergiFund Agent says aloud")).length, 0)
})

test("a turn taken back before the Agent has decided leaves nothing behind", async () => {
  // The person went on talking (or pressed Stop) while the turn was still being decided.
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?", decideAfter: 150 })
  const gone = new AbortController()
  setTimeout(() => gone.abort(), 40)
  const { out, thread } = await takeTurn(newChat(), { signal: gone.signal })
  assert.equal(thread, null)
  assert.equal(await AgentThread.countDocuments(), 0)
  assert.deepEqual(out.of("route"), [])
  assert.equal(out.audioBytes(), 0)
  // Nothing was looked up, and nothing was handed to the speech model to say.
  assert.equal(model.written().filter((body) => instructionsOf(body).startsWith("You are the SynergiFund agent")).length, 0)
  assert.equal(model.spoken().filter((body) => lineAsked(body) != null).length, 0)
})

test("a turn taken back just as the Agent starts on it is not kept or looked up", async () => {
  // The page's word that the person went on talking crossed with the hand-over to the records Agent.
  PATIENCE.takeBack = 150
  Object.assign(model.state, { verdict: "ASK\nHow many houses do we have?" })
  const { out, thread } = await takeTurnBackWhen((events) => events.of("route").length > 0)
  assert.deepEqual(out.of("route"), [{ t: "route", ask: true, question: "How many houses do we have?" }])
  assert.equal(thread, null)
  assert.deepEqual(out.of("thread"), [])
  assert.deepEqual(out.of("saved"), [])
  assert.equal(model.written().filter((body) => instructionsOf(body).startsWith("You are the SynergiFund agent")).length, 0)

  // Still there once that moment has passed: the question is the Agent's, and the chat is named to the page then.
  const stayed = await takeTurn()
  assert.equal(stayed.thread.messages[1].content, WRITTEN)
  assert.ok(stayed.out.kinds().indexOf("route") < stayed.out.kinds().indexOf("thread"))
})

test("a turn the Agent answers by itself, taken back just as it starts, is not kept either", async () => {
  // The words were written down and the answer was on its way before the page's word arrived.
  for (const [verdict, said] of [["ABOUT", ABOUT_LINE], ["NO", "Hello! What can I do for you?"]]) {
    PATIENCE.takeBack = 150
    Object.assign(model.state, { verdict, heard: "what can you" })
    // Gone once the answer has started to arrive.
    const { out, thread } = await takeTurnBackWhen((events) => events.of("route").length > 0 && events.of("say").length > 0)
    assert.deepEqual(out.of("route"), [{ t: "route", ask: false }])
    assert.equal(out.said(), said)
    assert.equal(thread, null)
    assert.equal(await AgentThread.countDocuments(), 0)
  }
})

/* ---------- the routes ---------- */

function form(fields = {}, audio = TURN) {
  const body = new FormData()
  if (audio) body.set("audio", new Blob([audio], { type: "audio/wav" }), "turn.wav")
  for (const [key, value] of Object.entries(fields)) body.set(key, value)
  return body
}

async function eventsOf(response) {
  const text = await response.text()
  return text.split("\n\n").filter((block) => block.startsWith("data: ")).map((block) => JSON.parse(block.slice(6)))
}

test("the page is told the voice in use, and only an admin changes it", async () => {
  const asAdmin = await (await fetch(`${base}/agent/voice`)).json()
  assert.deepEqual([asAdmin.available, asAdmin.voice, asAdmin.accent, asAdmin.canEdit], [true, "cedar", "australian", true])
  assert.equal(asAdmin.voices.cedar, "Cedar (male)")
  assert.equal(asAdmin.accents.none, "The voice's own")
  const patch = (body, headers = {}) => fetch(`${base}/agent/voice`, { method: "PATCH", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) })

  const changed = await (await patch({ voice: "marin", accent: "british" })).json()
  assert.deepEqual([changed.voice, changed.accent], ["marin", "british"])
  assert.deepEqual(await voice.voiceSettings(), { on: true, voice: "marin", accent: "british" })
  // One at a time, and nothing that is not on the lists.
  assert.deepEqual((await (await patch({ accent: "none" })).json()).voice, "marin")
  for (const bad of [{ voice: "robot" }, { accent: "martian" }]) assert.equal((await patch(bad)).status, 400)
  assert.deepEqual(await voice.voiceSettings(), { on: true, voice: "marin", accent: "none" })

  const asMember = await fetch(`${base}/agent/voice`, { headers: { "x-role": "member" } })
  assert.equal((await asMember.json()).canEdit, false)
  const refused = await patch({ voice: "cedar" }, { "x-role": "member" })
  assert.deepEqual([refused.status, (await refused.json()).error], [403, "Only an admin can change the Agent's voice."])
  // Without the right to ask the Agent there is no talking to it either.
  assert.equal((await fetch(`${base}/agent/voice`, { headers: { "x-no-agent": "1" } })).status, 403)

  // An admin can turn talking with the Agent off for everyone, and on again; the voice and accent are kept.
  assert.deepEqual([asAdmin.on, asAdmin.connected], [true, true])
  const off = await (await patch({ on: false })).json()
  assert.deepEqual([off.available, off.on, off.connected, off.voice, off.accent], [false, false, true, "marin", "none"])
  assert.equal((await (await fetch(`${base}/agent/voice`, { headers: { "x-role": "member" } })).json()).available, false)
  for (const [path, body] of [["greet", undefined], ["turn", form()]]) {
    const response = await fetch(`${base}/agent/voice/${path}`, { method: "POST", body })
    assert.deepEqual([response.status, (await response.json()).error], [403, "Talking with the Agent is turned off."])
  }
  assert.equal(model.state.requests.length, 0)
  assert.equal(await AgentThread.countDocuments(), 0)
  assert.equal((await patch({ on: "no" })).status, 400)
  assert.equal((await patch({ on: false }, { "x-role": "member" })).status, 403)
  const on = await (await patch({ on: true })).json()
  assert.deepEqual([on.available, on.on], [true, true])
  const hello = await fetch(`${base}/agent/voice/greet`, { method: "POST" })
  assert.equal(hello.status, 200)
  await hello.text()
  assert.equal((await fetch(`${base}/agent/voice/turn`, { method: "POST", headers: { "x-no-agent": "1" }, body: form() })).status, 403)
})

test("starting to talk is answered with a spoken hello, recorded once for everyone", async () => {
  const hello = () => fetch(`${base}/agent/voice/greet`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  const response = await hello()
  assert.equal(response.headers.get("content-type"), "text/event-stream")
  const events = await eventsOf(response)
  assert.equal(events.filter((event) => event.t === "say").map((event) => event.text).join(""), "Hi, how can I help you today?")
  const audio = events.filter((event) => event.t === "audio")
  assert.equal(audio.reduce((total, event) => total + Buffer.from(event.d, "base64").length, 0), 9600)
  assert.deepEqual(events[events.length - 1], { t: "done", threadId: "", asked: false, spoken: GREETING_LINE })
  // It is a line the speech model was handed to say, under the instructions for lines.
  assert.deepEqual(model.spoken()[0].messages, [
    { role: "system", content: voice.lineInstructions(SETTINGS) },
    { role: "system", content: "(You are speaking in your Australian accent.)" },
    { role: "user", content: voice.sayRequest(GREETING_LINE) },
  ])
  assert.deepEqual(await eventsOf(await hello()), events)
  assert.equal(model.spoken().length, 1)
  assert.equal(await AgentThread.countDocuments(), 0)
})

test("a hello that could not be recorded is said on the spot", async () => {
  model.state.saysInstead = (line) => (model.spoken().length <= 2 ? "Hello hello." : line)
  const events = await eventsOf(await fetch(`${base}/agent/voice/greet`, { method: "POST" }))
  // Twice it said something else, so nothing was kept; asked once more, it said the line.
  assert.equal(model.spoken().length, 3)
  assert.deepEqual(events[events.length - 1], { t: "done", threadId: "", asked: false, spoken: GREETING_LINE })
})

test("a spoken turn is taken as a recording and answered as a stream of events", async () => {
  const response = await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form() })
  assert.equal(response.status, 200)
  const events = await eventsOf(response)
  assert.deepEqual([...new Set(events.map((event) => event.t))].sort(), ["audio", "done", "heard", "route", "say", "thread"])
  const [thread] = await AgentThread.find()
  assert.equal(events[events.length - 1].threadId, String(thread._id))
  assert.equal(String(thread.userId), String(sam._id))
  // Speech reaches the page in pieces of at most half a second, each of whole samples.
  for (const event of events.filter((item) => item.t === "audio")) {
    const bytes = Buffer.from(event.d, "base64").length
    assert.ok(bytes <= 24000 && bytes % 2 === 0)
  }

  // The next turn of the same conversation goes into the same chat.
  const next = await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form({ threadId: String(thread._id) }) })
  assert.equal(next.headers.get("x-chat-id"), String(thread._id))
  await next.text()
  assert.equal((await AgentThread.findById(thread._id)).messages.length, 4)
  assert.equal(await AgentThread.countDocuments(), 1)
})

test("a question talked over while the Agent works is answered all the same, under its question, and said when asked", async () => {
  Object.assign(model.state, { verdict: "ASK\nWhich loans mature soon?", heard: "which loans mature soon", planAfter: 500 })
  const chat = newChat()
  const gone = new AbortController()
  const first = listener()
  const asking = voice.voiceTurn({ user: sam, permissions: permissionsFor(sam), thread: chat, wav: TURN, out: first, signal: gone.signal, temporaryFor: 60000 })
  // The question is in the chat (its id comes with the chat's), and the person talks over the Agent.
  await until(() => first.of("thread").length === 1)
  const question = first.of("thread")[0].asked
  gone.abort()
  const status = async () => (await fetch(`${base}/agent/voice/answer?threadId=${chat._id}&question=${question}`)).json()
  assert.deepEqual(await status(), { ready: false, failed: false, said: false })
  const saying = () => fetch(`${base}/agent/voice/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId: String(chat._id), question }) })
  assert.equal((await saying()).status, 409)

  // What they say meanwhile is answered and kept while the Agent still works on the question.
  Object.assign(model.state, { verdict: "NO", heard: "How are you?" })
  await takeTurn(await AgentThread.findById(chat._id))
  await asking
  // The answer went under its question, not after what was said meanwhile.
  const kept = await AgentThread.findById(chat._id)
  assert.deepEqual(kept.messages.map((message) => [message.role, message.content]), [["user", "Which loans mature soon?"], ["assistant", WRITTEN], ["user", "How are you?"], ["assistant", "Hello! What can I do for you?"]])
  assert.equal(kept.messages[1].spoken, undefined)
  assert.doesNotMatch(first.said(), /three houses/)

  // The page asks after it, and has it said: a line saying it is ready, then what the Agent says of it.
  assert.deepEqual(await status(), { ready: true, failed: false, said: false })
  const response = await saying()
  assert.equal(response.status, 200)
  const events = await eventsOf(response)
  assert.equal(events.filter((event) => event.t === "say").map((event) => event.text).join(""), `${voice.LATE_LINE} ${SPOKEN}`)
  assert.deepEqual(events[events.length - 1], { t: "done", threadId: String(chat._id), asked: true, spoken: SPOKEN })
  assert.equal((await AgentThread.findById(chat._id)).messages[1].spoken, SPOKEN)
  assert.deepEqual(await status(), { ready: true, failed: false, said: true })
  // Never someone else's chat, nor a question that is not there.
  assert.equal((await fetch(`${base}/agent/voice/answer?threadId=${chat._id}&question=${question}`, { headers: { "x-role": "member" } })).status, 404)
  assert.equal((await fetch(`${base}/agent/voice/answer?threadId=${chat._id}&question=${kept.messages[1]._id}`)).status, 404)
  assert.equal((await fetch(`${base}/agent/voice/answer?threadId=${chat._id}&question=nope`)).status, 404)
  await named(chat._id)
})

test("a temporary chat stays temporary when it is spoken", async () => {
  await (await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form({ temporary: "true" }) })).text()
  const [thread] = await AgentThread.find()
  assert.equal(thread.temporary, true)
  assert.ok(thread.expiresAt > new Date(Date.now() + 23 * 3600 * 1000))
})

test("a turn that cannot be taken is refused before anything streams", async () => {
  const refused = async (response) => [response.status, (await response.json()).error]
  assert.deepEqual(await refused(await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form({}, null) })), [400, "That recording could not be read. Try saying it again."])
  assert.deepEqual(await refused(await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form({}, Buffer.from("not sound")) })), [400, "That recording could not be read. Try saying it again."])
  // Someone else's chat, or one that is not there.
  const theirs = await AgentThread.create({ userId: new mongoose.Types.ObjectId(), messages: [] })
  for (const id of [String(theirs._id), "nonsense", String(new mongoose.Types.ObjectId())]) {
    assert.deepEqual(await refused(await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form({ threadId: id }) })), [404, "That conversation was not found."])
  }
  // This month's budget is used up.
  const { teamMonth } = await import("../src/services/agent/llm.js")
  await AgentSetting.create({ key: "org", monthlyLimit: 5 })
  await AiMonth.create({ month: teamMonth(), cost: 5 })
  const spent = await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form() })
  assert.equal(spent.status, 402)
  assert.match((await spent.json()).error, /^This month's AI budget \(\$5\) is used up\./)
  assert.equal((await fetch(`${base}/agent/voice/greet`, { method: "POST" })).status, 402)
  assert.equal(model.state.requests.length, 0)
})

test("without a model key there is no voice, and the page is told so", async () => {
  const key = process.env.OPENROUTER_API_KEY
  process.env.OPENROUTER_API_KEY = ""
  try {
    assert.equal((await (await fetch(`${base}/agent/voice`)).json()).available, false)
    const response = await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form() })
    assert.deepEqual([response.status, (await response.json()).error], [503, "The Agent is not connected to a model yet."])
  } finally {
    process.env.OPENROUTER_API_KEY = key
  }
})

test("a turn that fails part-way tells the page why and ends the stream", async () => {
  model.state.speechFailures = [401]
  const events = await eventsOf(await fetch(`${base}/agent/voice/turn`, { method: "POST", body: form() }))
  assert.deepEqual(events[events.length - 1], { t: "error", message: "The Agent could not speak: No auth credentials found" })
  assert.equal(await AgentThread.countDocuments(), 0)
})
