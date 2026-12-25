"use strict"

// اختبارات بلا إنترنت ولا MySQL: تستعمل data/seed.json (من ملفي CSV للمشروع).
// التشغيل: npm test

const assert = require("assert")

const seed = require("../data/seed.json")
const { createMockRepository } = require("../src/repository/mock")
const { createVoiceTransit } = require("../src/service")
const { normalize, similarity, cleanTranscript, detectLang } = require("../src/text")
const { extractWithRules } = require("../src/extract/rules")
const { isGroundedInText } = require("../src/extract/llm")
const { extractQuery } = require("../src/extract")
const { createVoiceHandler } = require("../src/http")
const { buildNetwork, lineStations, field } = require("../src/network")
const { VoiceError } = require("../src/errors")

// إسكات السجل المنظم أثناء الاختبار
const realLog = console.log
const realErr = console.error
console.log = () => {}
console.error = () => {}

const repo = createMockRepository(seed)
const ask = createVoiceTransit({ repository: repo, env: {} }).handleVoiceTransitQuery

let passed = 0
const failures = []

async function test(name, fn) {
    try {
        await fn()
        passed++
        realLog(`  ok   ${name}`)
    } catch (error) {
        failures.push(name)
        realLog(`  FAIL ${name}\n       ${error && error.stack ? error.stack.split("\n").slice(0, 3).join("\n       ") : error}`)
    }
}

// ---------- الأسماء المعروفة (للتأكد من عدم اختلاق أي اسم) ----------

const KNOWN = new Set()

for (const s of seed.stations) {
    for (const f of ["station_name", "region", "start_point", "end_point", "center"]) {
        if (s[f]) KNOWN.add(s[f])
    }
}

for (const t of seed.translations) {
    for (const f of ["station_name", "region", "start_point", "end_point", "center"]) {
        if (t[f]) KNOWN.add(t[f])
    }
}

function assertGrounded(value, path) {

    if (Array.isArray(value)) {
        value.forEach((v, i) => assertGrounded(v, `${path}[${i}]`))
        return
    }

    if (value && typeof value === "object") {

        for (const [k, v] of Object.entries(value)) {

            if (["name", "label", "region", "start_point", "end_point"].includes(k) && typeof v === "string") {
                assert(KNOWN.has(v), `invented name at ${path}.${k}: ${v}`)
            }

            if (k === "stops" && Array.isArray(v) && v.every((x) => typeof x === "string")) {
                v.forEach((x) => assert(KNOWN.has(x), `invented stop at ${path}.stops: ${x}`))
            }

            if (k !== "query") assertGrounded(v, `${path}.${k}`)
        }
    }
}

// ---------- اختيار خط حقيقي للاختبار ----------

const network = buildNetwork(seed.stations, seed.translations)

let testLine = null

for (const line of network.lines.values()) {

    const withCoords = lineStations(network, line).filter((s) => s.has_coords)

    if (withCoords.length >= 3) {
        testLine = { line, a: withCoords[0], b: withCoords[2] }
        break
    }
}

const nameAr = (s) => field(s, "station_name", "ar")

;(async () => {

    realLog("\nالمطابقة والتنظيف")

    await test("normalize unifies Arabic letters and Latin accents", () => {
        assert.strictEqual(normalize("أقرب"), normalize("اقرب"))
        assert.strictEqual(normalize("مَحَطَّة"), normalize("محطه"))
        assert.strictEqual(normalize("L’Université"), "l universite")
        assert.strictEqual(normalize("٢٠٢٦"), "2026")
    })

    await test("numbers must match exactly (1300 != 1500)", () => {
        assert(similarity("حي 1300 مسكن", "حي 1500 مسكن") < 0.6)
        assert(similarity("الحي 1300 مسكن", "حي 1300 مسكن") >= 0.9)
    })

    await test("tolerates a small speech-recognition typo", () => {
        assert(similarity("القصر القدم", "القصر القديم") >= 0.6)
    })

    await test("cleanTranscript removes fillers and repeats", () => {
        assert.strictEqual(cleanTranscript("ممم أقرب أقرب محطة لو سمحت"), "اقرب محطه")
        assert.strictEqual(cleanTranscript("euh the nearest nearest stop please"), "the nearest stop")
    })

    await test("detectLang", () => {
        assert.strictEqual(detectLang("أين أقرب محطة"), "ar")
        assert.strictEqual(detectLang("où est l'arrêt le plus proche"), "fr")
        assert.strictEqual(detectLang("where is the nearest stop"), "en")
    })

    realLog("\nالاستخلاص (قواعد)")

    await test("nearest in ar/fr/en", () => {
        assert.strictEqual(extractWithRules("أين أقرب محطة؟", "ar").intent, "nearest_station")
        assert.strictEqual(extractWithRules("Où est l'arrêt le plus proche ?", "fr").intent, "nearest_station")
        assert.strictEqual(extractWithRules("Where is the nearest stop?", "en").intent, "nearest_station")
    })

    await test("from X to Y in ar/fr/en", () => {
        const ar = extractWithRules("من حي 1300 مسكن إلى القطب", "ar")
        assert.strictEqual(ar.intent, "route_between")
        assert.strictEqual(ar.origin_text, "حي 1300 مسكن")
        assert.strictEqual(ar.destination_text, "قطب".length ? "القطب" : "")
        const fr = extractWithRules("Je veux aller de la gare à l'université", "fr")
        assert.strictEqual(fr.intent, "route_between")
        assert.strictEqual(fr.origin_text, "gare")
        assert.strictEqual(fr.destination_text, "universite")
        const en = extractWithRules("How do I get from the old palace to the center", "en")
        assert.strictEqual(en.intent, "route_between")
        assert.strictEqual(en.origin_text, "old palace")
    })

    await test("'from here' leaves origin empty (uses coordinates)", () => {
        const q = extractWithRules("من هنا إلى القطب", "ar")
        assert.strictEqual(q.intent, "route_between")
        assert.strictEqual(q.origin_text, null)
    })

    await test("destination only needs a route verb", () => {
        const q = extractWithRules("كيف أصل إلى جامعة طاهري", "ar")
        assert.strictEqual(q.intent, "route_between")
        assert.strictEqual(q.destination_text, normalize("جامعة طاهري"))
        assert.strictEqual(extractWithRules("متى تصل الحافلة إلى حي 1300 مسكن", "ar").intent, "next_bus")
    })

    await test("time questions and line numbers", () => {
        const t1 = extractWithRules("متى تصل الحافلة إلى حي 1300 مسكن", "ar")
        assert.strictEqual(t1.station_text, "حي 1300 مسكن")
        const l1 = extractWithRules("خط 2 بشار الجديد", "ar")
        assert.strictEqual(l1.intent, "find_line")
        assert.strictEqual(l1.route_number, 2)
        assert.strictEqual(extractWithRules("la ligne deux", "fr").route_number, 2)
        assert.strictEqual(extractWithRules("when is the next bus at the old palace", "en").intent, "next_bus")
    })

    await test("a bare place name becomes station_info", () => {
        const q = extractWithRules("القصر القديم", "ar")
        assert.strictEqual(q.intent, "station_info")
        assert.strictEqual(q.station_text, "قصر قديم".length ? "القصر القديم" : "")
    })

    realLog("\nالمحرك مع بيانات المشروع")

    const outputs = []

    const run = async (input) => {
        const out = await ask(input)
        outputs.push(out)
        return out
    }

    await test("nearest station from coordinates", async () => {
        const a = testLine.a
        const out = await run({ audioOrText: "أقرب محطة", lang: "ar", coords: { lat: a.lat, lng: a.lng } })
        assert.strictEqual(out.ok, true)
        assert.strictEqual(out.query.intent, "nearest_station")
        assert.strictEqual(out.results[0].station.distance_m, 0)
        assert.strictEqual(out.results[0].station.name, nameAr(a))
        assert(out.results[0].station.lines.length >= 1)
        assert(out.sources.some((s) => s.table === "bus_network_data__1_"))
    })

    await test("nearest without coordinates asks for location", async () => {
        const out = await run({ audioOrText: "أقرب محطة", lang: "ar" })
        assert.strictEqual(out.ok, true)
        assert.strictEqual(out.needs_location, true)
        assert.strictEqual(out.results.length, 0)
    })

    await test("nearest in French and English", async () => {
        const c = { lat: testLine.a.lat, lng: testLine.a.lng }
        const fr = await run({ audioOrText: "Où est l'arrêt le plus proche ?", lang: "auto", coords: c })
        assert.strictEqual(fr.lang, "fr")
        assert(fr.message.startsWith("L'arrêt le plus proche"))
        const en = await run({ audioOrText: "Where is the nearest stop?", lang: "auto", coords: c })
        assert.strictEqual(en.lang, "en")
        assert(en.message.startsWith("The nearest stop"))
    })

    await test("route between two real stops (outbound and inbound)", async () => {
        const { line, a, b } = testLine
        const fwd = await run({ audioOrText: `من ${nameAr(a)} إلى ${nameAr(b)}`, lang: "ar" })
        assert.strictEqual(fwd.query.intent, "route_between")
        const opt = fwd.results.find((r) => r.line.line_key === line.line_key)
        assert(opt, "expected the test line in the options")
        assert.strictEqual(opt.direction, "outbound")
        assert(opt.stops_count >= 2)
        assert.strictEqual(opt.estimate.is_estimate, true)

        const back = await run({ audioOrText: `من ${nameAr(b)} إلى ${nameAr(a)}`, lang: "ar" })
        const opt2 = back.results.find((r) => r.line.line_key === line.line_key)
        assert(opt2 && opt2.direction === "inbound")

        const filtered = await run({ audioOrText: `من ${nameAr(a)} إلى ${nameAr(b)} اياب`, lang: "ar" })
        assert(filtered.results.every((r) => r.direction === "inbound"))
    })

    await test("route with origin from coordinates", async () => {
        const { a, b } = testLine
        const out = await run({
            audioOrText: `كيف أصل إلى ${nameAr(b)}`,
            lang: "ar",
            coords: { lat: a.lat, lng: a.lng }
        })
        assert.strictEqual(out.origin_resolved_from, "coords")
        assert(out.results.length >= 1)
    })

    await test("destination that is only a line terminal (not a station)", async () => {
        const out = await run({ audioOrText: "كيف أصل إلى جامعة طاهري", lang: "ar", coords: { lat: testLine.a.lat, lng: testLine.a.lng } })
        assert.strictEqual(out.ok, true)
        assert.strictEqual(out.query.intent, "route_between")
        assert(out.no_match === true || out.results.every((r) => r.alight.name))
    })

    await test("station info with a typo", async () => {
        const name = nameAr(testLine.a)
        const typo = name.length > 6 ? name.slice(0, 3) + name.slice(4) : name
        const out = await run({ audioOrText: typo, lang: "ar" })
        assert.strictEqual(out.query.intent, "station_info")
        assert.strictEqual(out.no_match, false)
        assert.strictEqual(out.results[0].station.name, name)
    })

    await test("find line by number and region", async () => {
        const out = await run({ audioOrText: "خط 2 بشار الجديد", lang: "ar" })
        assert.strictEqual(out.query.intent, "find_line")
        assert.strictEqual(out.results.length, 1)
        assert.strictEqual(out.results[0].line.line_key, "بشار الجديد|2")
        assert(out.results[0].line.stops.length >= 3)
        const none = await run({ audioOrText: "خط 99", lang: "ar" })
        assert.strictEqual(none.no_match, true)
    })

    await test("next bus without live data falls back to DB schedule text", async () => {
        const out = await run({ audioOrText: `متى تصل الحافلة إلى ${nameAr(testLine.a)}`, lang: "ar" })
        assert.strictEqual(out.query.intent, "next_bus")
        assert.strictEqual(out.results[0].live_available, false)
        assert(out.warnings.includes("LIVE_TRACKING_UNAVAILABLE"))
        assert(out.message.includes("7:15"))
    })

    await test("next bus with live arrivals from the repository", async () => {
        const a = testLine.a
        const fake = {
            ...repo,
            getUpcomingArrivals: async (ids) => ({
                available: true,
                arrivals: [{
                    station_id: a.id, trip_id: 77, bus_number: "B-12",
                    line_region: a.region, route_number: Number(a.route_number),
                    road_distance_m: 900, estimated_arrival_at: "2026-12-22 10:00:00", minutes_remaining: 6
                }]
            })
        }
        const askLive = createVoiceTransit({ repository: fake, env: {} }).handleVoiceTransitQuery
        const out = await askLive({ audioOrText: `متى تصل الحافلة إلى ${nameAr(a)}`, lang: "ar" })
        outputs.push(out)
        assert.strictEqual(out.results[0].upcoming_buses[0].minutes_remaining, 6)
        assert(out.message.includes("6"))
        assert(out.sources.some((s) => s.table === "trip_station_estimates" && s.ids.includes(77)))
    })

    await test("unknown place is reported, never invented", async () => {
        const out = await run({ audioOrText: "من مطار باريس إلى قصر الإليزيه", lang: "ar" })
        assert.strictEqual(out.ok, true)
        assert.strictEqual(out.no_match, true)
        assert.strictEqual(out.results.length, 0)
        const gib = await run({ audioOrText: "blorp zzz qqq", lang: "en" })
        assert.strictEqual(gib.results.length, 0)
    })

    await test("every returned name exists in the database (no hallucination)", () => {
        assert(outputs.length > 10)
        outputs.forEach((o, i) => { if (o.ok) assertGrounded(o, `out${i}`) })
    })

    realLog("\nالأخطاء والحدود")

    await test("empty / too long / bad coordinates", async () => {
        assert.strictEqual((await ask({ audioOrText: "   " })).error.code, "EMPTY_INPUT")
        assert.strictEqual((await ask({ audioOrText: "ممم" })).error.code, "EMPTY_INPUT")
        assert.strictEqual((await ask({ audioOrText: "ا".repeat(600) })).error.code, "INPUT_TOO_LONG")
        const bad = await ask({ audioOrText: "أقرب محطة", lang: "ar", coords: { lat: 400, lng: 0 } })
        assert(bad.warnings.includes("INVALID_COORDS_IGNORED"))
        assert.strictEqual(bad.needs_location, true)
    })

    await test("database failure returns a clean localized error", async () => {
        const broken = {
            name: "mysql",
            loadNetwork: async () => { throw new VoiceError("DB_TIMEOUT", "timeout") },
            getUpcomingArrivals: async () => ({ available: true, arrivals: [] })
        }
        const out = await createVoiceTransit({ repository: broken, env: {} })
            .handleVoiceTransitQuery({ audioOrText: "أقرب محطة", lang: "fr" })
        assert.strictEqual(out.ok, false)
        assert.strictEqual(out.error.code, "DB_TIMEOUT")
        assert(out.error.message.includes("trop de temps"))
    })

    await test("audio without STT configuration", async () => {
        const out = await ask({ audioOrText: Buffer.from([1, 2, 3]), mimeType: "audio/webm", lang: "ar" })
        assert.strictEqual(out.error.code, "STT_NOT_CONFIGURED")
    })

    await test("STT: success, service error, timeout, empty speech", async () => {
        const env = { STT_PROVIDER: "openai", STT_API_KEY: "test" }
        const mk = (fetchImpl) => createVoiceTransit({ repository: repo, env, fetchImpl }).handleVoiceTransitQuery

        const ok = await mk(async () => ({ ok: true, json: async () => ({ text: "أقرب محطة" }) }))(
            { audioOrText: Buffer.from([1, 2, 3]), mimeType: "audio/webm", lang: "ar", coords: { lat: testLine.a.lat, lng: testLine.a.lng } })
        assert.strictEqual(ok.ok, true)
        assert.strictEqual(ok.transcript, "أقرب محطة")

        const bad = await mk(async () => ({ ok: false, status: 500 }))({ audioOrText: Buffer.from([1]), lang: "ar" })
        assert.strictEqual(bad.error.code, "STT_FAILED")

        const slow = await mk(async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e })({ audioOrText: Buffer.from([1]), lang: "ar" })
        assert.strictEqual(slow.error.code, "STT_TIMEOUT")

        const empty = await mk(async () => ({ ok: true, json: async () => ({ text: "  " }) }))({ audioOrText: Buffer.from([1]), lang: "ar" })
        assert.strictEqual(empty.error.code, "STT_EMPTY")
    })

    realLog("\nحماية الاستخلاص بالنموذج اللغوي")

    await test("LLM output is validated and must be grounded in what was said", async () => {
        const cfg = { EXTRACTOR: "llm", ANTHROPIC_API_KEY: "test" }
        const reply = (obj) => async () => ({ ok: true, json: async () => ({ content: [{ text: JSON.stringify(obj) }] }) })

        assert(isGroundedInText("حي 1300 مسكن", "متى تصل الحافلة الي حي 1300 مسكن"))
        assert(!isGroundedInText("مطار باريس", "متى تصل الحافلة الي حي 1300 مسكن"))

        const good = await extractQuery("متى تصل الحافلة إلى حي 1300 مسكن", "ar", cfg,
            reply({ intent: "next_bus", station_text: "حي 1300 مسكن", confidence: 0.9 }))
        assert.strictEqual(good.query.extractor, "llm")

        const invented = await extractQuery("متى تصل الحافلة إلى حي 1300 مسكن", "ar", cfg,
            reply({ intent: "next_bus", station_text: "محطة وهمية في باريس" }))
        assert.strictEqual(invented.query.extractor, "rules")
        assert(invented.warnings.includes("LLM_EXTRACTOR_FALLBACK_TO_RULES"))

        const injected = await extractQuery("أقرب محطة", "ar", cfg, reply({ intent: "DROP TABLE users", station_text: "x" }))
        assert.strictEqual(injected.query.intent, "nearest_station")

        const down = await extractQuery("أقرب محطة", "ar", cfg, async () => { throw new Error("network down") })
        assert.strictEqual(down.query.extractor, "rules")
    })

    realLog("\nواجهة HTTP")

    await test("HTTP handler: JSON text, DB-down, and audio", async () => {
        const service = createVoiceTransit({ repository: repo, env: {} })

        const call = async (getService, req) => {
            let status = 200, body = null
            const res = { status(s) { status = s; return this }, json(b) { body = b; return this } }
            await createVoiceHandler(getService)(req, res)
            return { status, body }
        }

        const okRes = await call(async () => service, {
            body: { text: "أقرب محطة", lang: "ar", lat: testLine.a.lat, lng: testLine.a.lng }, query: {}, headers: {}
        })
        assert.strictEqual(okRes.status, 200)
        assert.strictEqual(okRes.body.query.intent, "nearest_station")
        assert(okRes.body.results.length >= 1)

        const empty = await call(async () => service, { body: {}, query: {}, headers: {} })
        assert.strictEqual(empty.status, 400)

        const down = await call(async () => { throw new VoiceError("DB_ERROR") }, { body: { text: "x" }, query: {}, headers: {} })
        assert.strictEqual(down.status, 503)

        const audio = await call(async () => service, {
            body: Buffer.from([1, 2, 3]), query: { lang: "ar" }, headers: { "content-type": "audio/webm" }
        })
        assert.strictEqual(audio.status, 501)
    })

    realLog(`\n${passed} passed, ${failures.length} failed`)

    console.log = realLog
    console.error = realErr

    process.exit(failures.length ? 1 : 0)
})()
