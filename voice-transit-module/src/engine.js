"use strict"

// ==================================================
// محرك النوايا: يحوّل الاستعلام المنظم إلى نتائج من بيانات الشبكة فقط.
// كل اسم محطة أو خط أو وقت في الرد مصدره الصفوف المحمّلة من المستودع،
// أو حساب صريح موسوم بأنه تقدير. لا يشارك أي نموذج لغوي هنا.
// ==================================================

const { similarity, normalize, haversineM, tokens, tokenScore } = require("./text")
const {
    allNames, allLabels, field, lineStations, lineBrief
} = require("./network")
const { t } = require("./i18n")

const MATCH_THRESHOLD = 0.6
const SUGGESTION_THRESHOLD = 0.35

// نفس ثوابت الحساب المستعملة في live-tracking.js
const SPEED_KMH = 25
const DWELL_SECONDS = 30
const ROAD_FACTOR = 1.3

// ==================================================
// المحطات الفيزيائية (نفس المحطة قد تظهر في عدة خطوط)
// ==================================================

const groupsCache = new WeakMap()

function getGroups(network) {

    if (groupsCache.has(network)) {
        return groupsCache.get(network)
    }

    const map = new Map()

    for (const s of network.stations) {

        const name = normalize(s.base.station_name || "")

        const key = s.has_coords
            ? `${s.lat.toFixed(5)},${s.lng.toFixed(5)}|${name}`
            : `n:${name}`

        if (!map.has(key)) {
            map.set(key, {
                station_ids: [],
                lat: s.has_coords ? s.lat : null,
                lng: s.has_coords ? s.lng : null,
                has_coords: s.has_coords,
                names: new Set()
            })
        }

        const g = map.get(key)

        g.station_ids.push(s.id)

        for (const n of allNames(s)) g.names.add(n)
    }

    const groups = [...map.values()].map((g) => ({ ...g, names: [...g.names] }))

    groupsCache.set(network, groups)

    return groups
}

function findPlace(network, text) {

    const scored = getGroups(network)
        .map((g) => ({
            group: g,
            score: Math.max(...g.names.map((n) => similarity(text, n)))
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)

    // أسماء بداية/نهاية الخطوط (مثل «جامعة طاهري» ليست محطة، بل نقطة وصول لخطوط)
    const terminals = []

    for (const line of network.lines.values()) {

        for (const kind of ["start", "end"]) {

            const fieldName = kind === "start" ? "start_point" : "end_point"

            let best = 0
            let label = null

            for (const s of lineStations(network, line)) {

                for (const l of allLabels(s, fieldName)) {

                    const sc = similarity(text, l)

                    if (sc > best) {
                        best = sc
                        label = l
                    }
                }
            }

            if (best >= MATCH_THRESHOLD) {
                terminals.push({ line_key: line.line_key, kind, score: best, label })
            }
        }
    }

    return { scored, terminals }
}

// دمج المجموعات المتطابقة الاسم في محطة واحدة (مثل «القطب» في خطين)
function pickPlaces(network, scored) {

    if (scored.length === 0 || scored[0].score < MATCH_THRESHOLD) {
        return []
    }

    const floor = Math.max(MATCH_THRESHOLD, scored[0].score - 0.05)

    const merged = new Map()

    for (const x of scored.filter((s) => s.score >= floor)) {

        const key = normalize(x.group.names[0])

        if (!merged.has(key)) {
            merged.set(key, {
                station_ids: [],
                lat: null,
                lng: null,
                has_coords: false,
                names: x.group.names,
                score: x.score
            })
        }

        const m = merged.get(key)

        m.station_ids.push(...x.group.station_ids)

        if (!m.has_coords && x.group.has_coords) {
            m.lat = x.group.lat
            m.lng = x.group.lng
            m.has_coords = true
        }
    }

    return [...merged.values()]
}

function suggestionsFor(network, scored, lang) {

    const seen = new Set()
    const names = []

    for (const x of scored) {

        if (x.score < SUGGESTION_THRESHOLD) break

        const first = network.stationsById.get(x.group.station_ids[0])
        const name = field(first, "station_name", lang)

        if (name && !seen.has(name)) {
            seen.add(name)
            names.push(name)
        }

        if (names.length >= 3) break
    }

    return names
}

// ==================================================
// أدوات بناء النتائج
// ==================================================

function placeName(network, place, lang) {
    return field(network.stationsById.get(place.station_ids[0]), "station_name", lang)
}

function linesFor(ctx, ids) {

    const keys = []

    for (const id of ids) {

        const key = ctx.network.stationsById.get(id).line_key

        if (!keys.includes(key)) keys.push(key)
    }

    return keys.map((k) => lineBrief(ctx.network, ctx.network.lines.get(k), ctx.lang))
}

function markIds(ctx, ids) {
    for (const id of ids) ctx.ids.add(id)
}

async function liveFor(ctx, ids, lineKeys, limit) {

    const { available, arrivals } = await ctx.repo.getUpcomingArrivals(ids, 20)

    const idSet = new Set(ids)

    const items = arrivals
        .filter((a) => idSet.has(a.station_id))
        .map((a) => {

            const key = `${String(a.line_region).trim()}|${String(a.route_number).trim()}`
            const line = ctx.network.lines.get(key)

            return {
                trip_id: a.trip_id,
                bus_number: a.bus_number,
                station_id: a.station_id,
                minutes_remaining: Number(a.minutes_remaining),
                estimated_arrival_at: a.estimated_arrival_at,
                road_distance_m: a.road_distance_m === null ? null : Number(a.road_distance_m),
                line: line
                    ? lineBrief(ctx.network, line, ctx.lang)
                    : { line_key: key }
            }
        })
        .filter((x) => !lineKeys || lineKeys.has(x.line.line_key))
        .slice(0, limit || 5)

    for (const i of items) ctx.tripIds.add(i.trip_id)

    return { available, items }
}

function stopList(ctx, line) {

    return lineStations(ctx.network, line).map((s, index) => ({
        order: index + 1,
        station_id: s.id,
        name: field(s, "station_name", ctx.lang),
        lat: s.lat,
        lng: s.lng
    }))
}

function estimateRide(stations) {

    let distance = 0
    let incomplete = false

    for (let k = 1; k < stations.length; k++) {

        const a = stations[k - 1]
        const b = stations[k]

        if (a.has_coords && b.has_coords) {
            distance += haversineM(a.lat, a.lng, b.lat, b.lng) * ROAD_FACTOR
        } else {
            incomplete = true
        }
    }

    const metersPerMinute = (SPEED_KMH * 1000) / 60

    const minutes = Math.max(
        1,
        Math.round(distance / metersPerMinute + (DWELL_SECONDS / 60) * (stations.length - 1))
    )

    return {
        is_estimate: true,
        distance_m: Math.round(distance),
        minutes,
        incomplete,
        basis: `straight-line x${ROAD_FACTOR}, ${SPEED_KMH} km/h, ${DWELL_SECONDS}s per stop`
    }
}

function nearestPlace(ctx, coords) {

    const groups = getGroups(ctx.network)
        .filter((g) => g.has_coords)
        .map((g) => ({
            place: { ...g, names: g.names },
            distance_m: Math.round(haversineM(coords.lat, coords.lng, g.lat, g.lng))
        }))
        .sort((a, b) => a.distance_m - b.distance_m)

    return groups
}

function noMatch(ctx, message, extra) {

    return {
        results: [],
        alternatives: [],
        no_match: true,
        needs_location: false,
        message,
        ...(extra || {})
    }
}

function needsLocation(ctx) {

    return {
        results: [],
        alternatives: [],
        no_match: false,
        needs_location: true,
        message: ctx.tt.needsLocation()
    }
}

function regionMentioned(cleaned, names) {

    const textTokens = tokens(cleaned)

    for (const name of names) {

        const nameTokens = tokens(name)

        if (nameTokens.length === 0) continue

        for (let i = 0; i + nameTokens.length <= textTokens.length; i++) {

            const score =
                nameTokens
                    .map((x, k) => tokenScore(textTokens[i + k], x))
                    .reduce((a, b) => a + b, 0) / nameTokens.length

            if (score >= 0.8) return true
        }
    }

    return false
}

// ==================================================
// النوايا
// ==================================================

async function nearestStation(ctx) {

    if (!ctx.coords) {
        return needsLocation(ctx)
    }

    const nearest = nearestPlace(ctx, ctx.coords).slice(0, 3)

    if (nearest.length === 0) {
        return noMatch(ctx, ctx.tt.placeNotFound("—"))
    }

    const allIds = nearest.flatMap((n) => n.place.station_ids)

    const live = await liveFor(ctx, allIds, null, 20)

    const results = nearest.map((n) => {

        markIds(ctx, n.place.station_ids)

        const idSet = new Set(n.place.station_ids)

        return {
            type: "station",
            station: {
                name: placeName(ctx.network, n.place, ctx.lang),
                lat: n.place.lat,
                lng: n.place.lng,
                distance_m: n.distance_m,
                // نفس تقدير المشي المستعمل في nearest-station.js
                walking_minutes: Math.max(1, Math.round((n.distance_m * 1.3) / 80)),
                station_ids: n.place.station_ids,
                lines: linesFor(ctx, n.place.station_ids),
                upcoming_buses: live.items.filter((i) => idSet.has(i.station_id))
            }
        }
    })

    if (!live.available) ctx.warnings.push("LIVE_TRACKING_UNAVAILABLE")

    const first = results[0].station
    const bus = first.upcoming_buses[0]

    return {
        results,
        alternatives: [],
        no_match: false,
        needs_location: false,
        message: ctx.tt.nearest(
            first,
            ctx.tt.join(first.lines.map((l) => ctx.tt.lineName(l))),
            bus ? { line: ctx.tt.lineName(bus.line), minutes: bus.minutes_remaining } : null
        )
    }
}

async function stationInfo(ctx) {

    const text = ctx.query.station_text

    if (!text) {
        return noMatch(ctx, ctx.tt.unknown())
    }

    const place = findPlace(ctx.network, text)
    const places = pickPlaces(ctx.network, place.scored)

    if (places.length === 0) {

        if (place.terminals.length > 0) {

            const label = place.terminals[0].label

            const keys = [...new Set(place.terminals.map((x) => x.line_key))]

            const lines = keys.map((k) => lineBrief(ctx.network, ctx.network.lines.get(k), ctx.lang))

            for (const k of keys) markIds(ctx, ctx.network.lines.get(k).station_ids)

            return {
                results: [{ type: "terminal", label, lines }],
                alternatives: [],
                no_match: false,
                needs_location: false,
                message: ctx.tt.stationInfo(label, ctx.tt.join(lines.map((l) => ctx.tt.lineName(l))))
            }
        }

        const names = suggestionsFor(ctx.network, place.scored, ctx.lang)

        return noMatch(
            ctx,
            ctx.tt.placeNotFound(text) + (names.length ? ctx.tt.didYouMean(ctx.tt.join(names)) : "")
        )
    }

    const best = places[0]

    markIds(ctx, best.station_ids)

    const live = await liveFor(ctx, best.station_ids, null, 5)

    if (!live.available) ctx.warnings.push("LIVE_TRACKING_UNAVAILABLE")

    const name = placeName(ctx.network, best, ctx.lang)
    const lines = linesFor(ctx, best.station_ids)

    return {
        results: [{
            type: "station",
            station: {
                name,
                lat: best.lat,
                lng: best.lng,
                station_ids: best.station_ids,
                lines,
                upcoming_buses: live.items
            },
            match: { score: Number(best.score.toFixed(2)) }
        }],
        alternatives: places.slice(1, 4).map((p) => ({
            name: placeName(ctx.network, p, ctx.lang),
            score: Number(p.score.toFixed(2))
        })),
        no_match: false,
        needs_location: false,
        message: ctx.tt.stationInfo(name, ctx.tt.join(lines.map((l) => ctx.tt.lineName(l))))
    }
}

async function findLine(ctx) {

    const { query, network } = ctx

    let candidates = [...network.lines.values()]

    if (query.route_number !== null) {
        candidates = candidates.filter((l) => l.route_number === String(query.route_number))
    }

    // مناطق مذكورة في الجملة
    const regions = new Map()

    for (const line of network.lines.values()) {

        if (regions.has(line.region)) continue

        const names = new Set()

        for (const s of lineStations(network, line)) {
            for (const n of allLabels(s, "region")) names.add(n)
        }

        regions.set(line.region, [...names])
    }

    const mentioned = new Set(
        [...regions.entries()]
            .filter(([, names]) => regionMentioned(query.cleaned_text, names))
            .map(([region]) => region)
    )

    if (mentioned.size > 0) {
        candidates = candidates.filter((l) => mentioned.has(l.region))
    }

    if (query.route_number === null && mentioned.size === 0) {
        return noMatch(ctx, ctx.tt.lineNotFound())
    }

    if (candidates.length === 0) {
        return noMatch(ctx, ctx.tt.lineNotFound())
    }

    const shown = candidates.slice(0, 5)

    const results = shown.map((line) => {

        markIds(ctx, line.station_ids)

        const stops = stopList(ctx, line)

        return {
            type: "line",
            line: {
                ...lineBrief(network, line, ctx.lang),
                stops,
                stops_without_coordinates: stops.filter((s) => s.lat === null).length
            }
        }
    })

    return {
        results,
        alternatives: [],
        no_match: false,
        needs_location: false,
        message: results.slice(0, 3).map((r) => ctx.tt.lineInfo(r.line)).join(" ")
    }
}

async function nextBus(ctx) {

    const { query, network } = ctx

    let place = null
    let name = null

    if (query.station_text) {

        const found = findPlace(network, query.station_text)
        const places = pickPlaces(network, found.scored)

        if (places.length === 0) {

            const names = suggestionsFor(network, found.scored, ctx.lang)

            return noMatch(
                ctx,
                ctx.tt.placeNotFound(query.station_text) +
                (names.length ? ctx.tt.didYouMean(ctx.tt.join(names)) : "")
            )
        }

        place = places[0]

    } else if (ctx.coords) {

        const nearest = nearestPlace(ctx, ctx.coords)

        if (nearest.length === 0) {
            return noMatch(ctx, ctx.tt.placeNotFound("—"))
        }

        place = nearest[0].place

    } else {
        return needsLocation(ctx)
    }

    name = placeName(network, place, ctx.lang)

    markIds(ctx, place.station_ids)

    let lines = linesFor(ctx, place.station_ids)

    if (query.route_number !== null) {

        const filtered = lines.filter((l) => l.route_number === String(query.route_number))

        if (filtered.length > 0) lines = filtered
    }

    const lineKeys = new Set(lines.map((l) => l.line_key))

    const live = await liveFor(ctx, place.station_ids, lineKeys, 5)

    if (!live.available) ctx.warnings.push("LIVE_TRACKING_UNAVAILABLE")

    const schedule = lines.map((l) => ({
        line: l,
        operating_hours: l.operating_hours,
        trip_interval: l.trip_interval
    }))

    let message

    if (live.items.length > 0) {

        const items = ctx.tt.join(
            live.items.map((i) => ctx.tt.liveItem(ctx.tt.lineName(i.line), i.minutes_remaining))
        )

        message = ctx.tt.nextBusLive(name, items)

    } else {

        const first = schedule[0]

        message = ctx.tt.nextBusNone(
            name,
            first ? ctx.tt.schedule(first.operating_hours, first.trip_interval) : null
        )

        if (!live.available) message += " " + ctx.tt.liveUnavailable()
    }

    return {
        results: [{
            type: "station_arrivals",
            station: {
                name,
                lat: place.lat,
                lng: place.lng,
                station_ids: place.station_ids,
                lines
            },
            upcoming_buses: live.items,
            live_available: live.available,
            schedule
        }],
        alternatives: [],
        no_match: false,
        needs_location: false,
        message
    }
}

function indicesOf(line, placeIds, terminals) {

    const set = new Set(placeIds)
    const out = []

    line.station_ids.forEach((id, i) => {
        if (set.has(id)) out.push(i)
    })

    for (const term of terminals) {

        if (term.line_key !== line.line_key) continue

        out.push(term.kind === "end" ? line.station_ids.length - 1 : 0)
    }

    return [...new Set(out)]
}

async function routeBetween(ctx) {

    const { query, network } = ctx

    const destText = query.destination_text

    if (!destText) {
        return noMatch(ctx, ctx.tt.unknown())
    }

    // الوجهة
    const destFound = findPlace(network, destText)
    const destPlaces = pickPlaces(network, destFound.scored)

    if (destPlaces.length === 0 && destFound.terminals.length === 0) {

        const names = suggestionsFor(network, destFound.scored, ctx.lang)

        return noMatch(
            ctx,
            ctx.tt.placeNotFound(destText) + (names.length ? ctx.tt.didYouMean(ctx.tt.join(names)) : "")
        )
    }

    // نقطة الانطلاق
    let originPlaces
    let originTerminals = []
    let originLabel
    let originFrom = "text"

    if (query.origin_text) {

        const originFound = findPlace(network, query.origin_text)

        originPlaces = pickPlaces(network, originFound.scored)
        originTerminals = originFound.terminals

        if (originPlaces.length === 0 && originTerminals.length === 0) {

            const names = suggestionsFor(network, originFound.scored, ctx.lang)

            return noMatch(
                ctx,
                ctx.tt.placeNotFound(query.origin_text) +
                (names.length ? ctx.tt.didYouMean(ctx.tt.join(names)) : "")
            )
        }

        originLabel = originPlaces.length > 0
            ? placeName(network, originPlaces[0], ctx.lang)
            : originTerminals[0].label

    } else if (ctx.coords) {

        const nearest = nearestPlace(ctx, ctx.coords)

        if (nearest.length === 0) {
            return needsLocation(ctx)
        }

        originPlaces = [nearest[0].place]
        originLabel = placeName(network, nearest[0].place, ctx.lang)
        originFrom = "coords"

    } else {
        return needsLocation(ctx)
    }

    const destLabel = destPlaces.length > 0
        ? placeName(network, destPlaces[0], ctx.lang)
        : destFound.terminals[0].label

    const originIds = originPlaces.flatMap((p) => p.station_ids)
    const destIds = destPlaces.flatMap((p) => p.station_ids)

    const options = []

    for (const line of network.lines.values()) {

        if (query.route_number !== null && line.route_number !== String(query.route_number)) continue

        const oIdx = indicesOf(line, originIds, originTerminals)
        const dIdx = indicesOf(line, destIds, destFound.terminals)

        let best = null

        for (const i of oIdx) {
            for (const j of dIdx) {

                if (i === j) continue

                if (!best || Math.abs(i - j) < Math.abs(best.i - best.j)) {
                    best = { i, j }
                }
            }
        }

        if (!best) continue

        const direction = best.i < best.j ? "outbound" : "inbound"

        if (query.filters.direction && query.filters.direction !== direction) continue

        const from = Math.min(best.i, best.j)
        const to = Math.max(best.i, best.j)

        let slice = lineStations(network, line).slice(from, to + 1)

        if (direction === "inbound") slice = slice.reverse()

        options.push({
            line,
            direction,
            board: slice[0],
            alight: slice[slice.length - 1],
            slice
        })
    }

    if (options.length === 0) {
        return noMatch(ctx, ctx.tt.noRoute(originLabel, destLabel))
    }

    const live = await liveFor(ctx, options.map((o) => o.board.id), null, 20)

    if (!live.available) ctx.warnings.push("LIVE_TRACKING_UNAVAILABLE")

    const results = options
        .map((o) => {

            const brief = lineBrief(network, o.line, ctx.lang)

            markIds(ctx, o.slice.map((s) => s.id))

            return {
                type: "route_option",
                line: brief,
                direction: o.direction,
                board: {
                    station_id: o.board.id,
                    name: field(o.board, "station_name", ctx.lang),
                    lat: o.board.lat,
                    lng: o.board.lng
                },
                alight: {
                    station_id: o.alight.id,
                    name: field(o.alight, "station_name", ctx.lang),
                    lat: o.alight.lat,
                    lng: o.alight.lng
                },
                stops_count: o.slice.length - 1,
                stops: o.slice.map((s) => field(s, "station_name", ctx.lang)),
                estimate: estimateRide(o.slice),
                upcoming_buses: live.items.filter(
                    (i) => i.station_id === o.board.id && i.line.line_key === o.line.line_key
                )
            }
        })
        .sort((a, b) => a.stops_count - b.stops_count || a.estimate.minutes - b.estimate.minutes)
        .slice(0, 5)

    const best = results[0]

    return {
        results,
        alternatives: [],
        no_match: false,
        needs_location: false,
        origin_resolved_from: originFrom,
        message: ctx.tt.route(results.length, originLabel, destLabel, {
            line: ctx.tt.lineName(best.line),
            stops: best.stops_count,
            minutes: best.estimate.minutes
        })
    }
}

// ==================================================

const HANDLERS = {
    nearest_station: nearestStation,
    station_info: stationInfo,
    find_line: findLine,
    next_bus: nextBus,
    route_between: routeBetween
}

function buildSources(ctx) {

    const sources = []

    if (ctx.ids.size > 0) {

        const ids = [...ctx.ids].sort((a, b) => a - b)

        sources.push({ table: "bus_network_data__1_", key: "id", ids })
        sources.push({ table: "bus_network_translations", key: "bus_network_id", language: ctx.lang, ids })
    }

    if (ctx.tripIds.size > 0) {
        sources.push({
            table: "trip_station_estimates",
            key: "trip_id",
            ids: [...ctx.tripIds].sort((a, b) => a - b)
        })
    }

    return sources
}

async function runIntent({ query, network, repository, coords, lang }) {

    const ctx = {
        query,
        network,
        repo: repository,
        coords,
        lang,
        tt: t(lang),
        ids: new Set(),
        tripIds: new Set(),
        warnings: []
    }

    const handler = HANDLERS[query.intent]

    const outcome = handler
        ? await handler(ctx)
        : noMatch(ctx, ctx.tt.unknown())

    return {
        ...outcome,
        sources: buildSources(ctx),
        warnings: ctx.warnings
    }
}

module.exports = { runIntent, findPlace, pickPlaces, getGroups, estimateRide }
