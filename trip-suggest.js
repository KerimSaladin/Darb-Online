const { forecastFor } = require("./forecast")

const SEATS = { R32: 150, R01: 250, R41: 50 }
const SLOTS = [["09:00", "7:30 - 9:00"], ["13:30", "12:30 - 13:30"], ["17:00", "15:30 - 17:00"]]

const PERIODS = [
    { period: "morning_peak", start: "07:15", end: "08:30", interval: 15 },
    { period: "off_peak", start: "08:30", end: "11:00", interval: null },
    { period: "midday_peak", start: "11:00", end: "13:15", interval: 15 },
    { period: "off_peak", start: "13:15", end: "15:30", interval: null },
    { period: "evening_peak", start: "15:30", end: "18:15", interval: 30 }
]

const SQL = `
    SELECT
        b.region AS region_key,
        b.route_number,
        COALESCE(t.region, b.region) AS region,
        COALESCE(t.start_point, b.start_point) AS start_point,
        COALESCE(t.station_name, b.station_name) AS station_name,
        COALESCE(t.end_point, b.end_point) AS end_point
    FROM bus_network_data__1_ AS b
    LEFT JOIN bus_network_translations AS t
        ON b.id = t.bus_network_id
        AND t.language = ?
    ORDER BY b.id
`

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim()

const UNIVERSITY = {
    "جامعة طاهري": "جامعة طاهري محمد بشار",
    "جامعة طاهري محمد": "جامعة طاهري محمد بشار",
    "Tahri University": "Tahri Mohamed University",
    "Tahri Mohamed": "Tahri Mohamed University",
    "طاهري محمد": "جامعة طاهري محمد بشار",
    "Université Tahri": "Université Tahri Mohamed",
    "حي االبناء التطوري": "حي البناء التطوري"
}

const station = (value, language) => {
    const name = clean(value)
    if (language === "fr" && name === "Tahri Mohamed") return "Université Tahri Mohamed"
    return UNIVERSITY[name] || name
}

function forecastId(key) {
    const [region, number] = key.split("|").map(clean)
    if (/^R\d+$/.test(number)) return number
    if (region === "القنادسة" && Number(number) === 1) return "R01"
    if (region === "الدبدابة" && Number(number) === 2) return "R32"
    if (region.startsWith("واكدة") && Number(number) === 1) return "R41"
    return null
}

function buildRoutes(rows, language) {
    const groups = new Map()

    for (const row of rows) {
        const key = `${row.region_key}|${row.route_number}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(row)
    }

    return [...groups].map(([key, list]) => {
        const start = list.map((r) => station(r.start_point, language)).find(Boolean)
        const end = list.map((r) => station(r.end_point, language)).filter(Boolean).pop()
        const stops = [start, ...list.map((r) => station(r.station_name, language)), end].filter(Boolean)

        return {
            line_key: key,
            region: list[0].region,
            route_number: list[0].route_number,
            stops: stops.filter((name, i) => name !== stops[i - 1])
        }
    })
}

function leg(route, from, to) {
    const j = route.stops.findIndex((name, k) => name === to && route.stops.lastIndexOf(from, k - 1) >= 0 && k > 0)
    if (j < 0) return null
    const i = route.stops.lastIndexOf(from, j - 1)

    return {
        line_key: route.line_key,
        region: route.region,
        route_number: route.route_number,
        stops: route.stops.slice(i, j + 1)
    }
}

function suggest(routes, from, to) {
    const direct = routes
        .map((route) => leg(route, from, to))
        .filter(Boolean)
        .sort((a, b) => a.stops.length - b.stops.length)

    if (direct.length) return { type: "direct", options: direct.map((l) => ({ legs: [l] })) }

    const options = []

    for (const first of routes) {
        for (const second of routes) {
            if (first === second) continue
            for (const transfer of first.stops) {
                const a = leg(first, from, transfer)
                const b = a && leg(second, transfer, to)
                if (b) options.push({ transfer, legs: [a, b] })
            }
        }
    }

    const size = (option) => option.legs[0].stops.length + option.legs[1].stops.length
    options.sort((a, b) => size(a) - size(b))

    return { type: options.length ? "transfer" : "none", options: options.slice(0, 3) }
}

function serviceStatus(now = new Date()) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-GB", {
            timeZone: "Africa/Algiers",
            weekday: "short",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23"
        }).formatToParts(now).map((p) => [p.type, p.value])
    )

    const time = `${parts.hour}:${parts.minute}`
    const current = parts.weekday === "Fri"
        ? undefined
        : PERIODS.find((p) => time >= p.start && (time < p.end || time === "18:15"))

    return {
        time,
        running: Boolean(current),
        period: current?.period ?? null,
        interval_minutes: current?.interval ?? null
    }
}

const cache = new Map()

async function addCrowding(db, result, now = new Date()) {
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Algiers" }).format(now)
    const { time } = serviceStatus(now)
    const friday = new Date(`${date}T00:00:00Z`).getUTCDay() === 5
    const slot = friday ? undefined : SLOTS.find(([end]) => time < end)?.[1]

    let rows = []

    if (slot) {
        try {
            if (!cache.has(date) || Date.now() - cache.get(date).at > 600000) {
                cache.set(date, { at: Date.now(), rows: await forecastFor(db, date) })
            }
            rows = cache.get(date).rows
        } catch (error) {
            console.error("Crowding forecast error:", error.message)
        }
    }

    for (const option of result.options) {
        for (const item of option.legs) {
            const row = rows.find((r) => r.route_id === forecastId(item.line_key) && r.time_slot === slot)
            const percent = row && SEATS[row.route_id]
                ? Math.round((row.predicted_students / SEATS[row.route_id]) * 100)
                : null

            item.crowding = percent === null ? null : {
                time_slot: slot,
                predicted_students: row.predicted_students,
                level: percent < 70 ? "low" : percent <= 100 ? "high" : "overcrowded"
            }
        }
    }

    return result
}

function registerTripSuggestRoutes(app, db, getLanguage) {

    async function loadRoutes(request) {
        const [rows] = await db.query(SQL, [getLanguage(request)])
        return buildRoutes(rows, getLanguage(request))
    }

    function fail(response, error) {
        console.error("Trip suggest error:", error)
        response.status(500).json({ message: "حدث خطأ في الخادم" })
    }

    app.get("/api/trip/stations", async (request, response) => {
        try {
            const routes = await loadRoutes(request)
            response.json({ data: [...new Set(routes.flatMap((r) => r.stops))].sort() })
        } catch (error) {
            fail(response, error)
        }
    })

    app.get("/api/trip/suggest", async (request, response) => {
        const from = station(request.query.from, getLanguage(request))
        const to = station(request.query.to, getLanguage(request))

        if (!from || !to || from === to) {
            return response.status(400).json({ message: "from و to مطلوبان ومختلفان" })
        }

        try {
            const routes = await loadRoutes(request)
            const known = new Set(routes.flatMap((r) => r.stops))

            if (!known.has(from) || !known.has(to)) {
                return response.status(404).json({ message: "المحطة غير موجودة" })
            }

            const result = await addCrowding(db, suggest(routes, from, to))

            response.json({ from, to, ...result, service: serviceStatus() })
        } catch (error) {
            fail(response, error)
        }
    })
}

module.exports = { registerTripSuggestRoutes, addCrowding, buildRoutes, suggest, serviceStatus }
