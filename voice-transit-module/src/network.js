"use strict"

// ==================================================
// نموذج الشبكة: يُبنى من صفوف bus_network_data__1_ و bus_network_translations
// (من MySQL أو من البيانات التجريبية) بنفس الشكل.
// الخط = (المنطقة الأصلية + رقم الخط)، وترتيب محطاته حسب id كما في بقية الباكاند.
// ==================================================

const FIELDS = [
    "center", "region", "start_point", "station_name", "end_point",
    "operating_hours", "peak_period", "trip_interval", "idle_period", "notes"
]

const LANGS = ["ar", "fr", "en"]

function clean(value) {

    if (value === null || value === undefined) return null

    const s = String(value).trim()

    return s === "" || s.toUpperCase() === "NULL" ? null : s
}

function toNumber(value) {

    const s = clean(value)

    if (s === null) return null

    const n = Number(s)

    return Number.isFinite(n) ? n : null
}

function buildNetwork(baseRows, translationRows) {

    const translations = new Map()

    for (const t of translationRows || []) {

        if (!LANGS.includes(t.language)) continue

        const entry = translations.get(t.bus_network_id) || {}

        entry[t.language] = {}

        for (const f of FIELDS) {
            entry[t.language][f] = clean(t[f])
        }

        translations.set(t.bus_network_id, entry)
    }

    const stations = [...baseRows]
        .sort((a, b) => a.id - b.id)
        .map((r) => {

            const lat = toNumber(r.latitude)
            const lng = toNumber(r.longitude)

            const hasCoords =
                lat !== null && lng !== null &&
                Math.abs(lat) <= 90 && Math.abs(lng) <= 180

            const base = {}

            for (const f of FIELDS) {
                base[f] = clean(r[f])
            }

            const region = base.region
            const route = clean(r.route_number)

            return {
                id: Number(r.id),
                region,
                route_number: route,
                line_key: `${region}|${route}`,
                lat: hasCoords ? lat : null,
                lng: hasCoords ? lng : null,
                has_coords: hasCoords,
                buses_allocated: clean(r.buses_allocated),
                base,
                tr: translations.get(Number(r.id)) || {}
            }
        })

    const stationsById = new Map(stations.map((s) => [s.id, s]))

    const lines = new Map()

    for (const s of stations) {

        if (!lines.has(s.line_key)) {
            lines.set(s.line_key, {
                line_key: s.line_key,
                region: s.region,
                route_number: s.route_number,
                station_ids: []
            })
        }

        lines.get(s.line_key).station_ids.push(s.id)
    }

    return { stations, stationsById, lines }
}

// القيمة بلغة المستخدم، وإن لم توجد فالأصلية
function field(station, name, lang) {

    const translated = station.tr[lang] ? station.tr[lang][name] : null

    return translated !== null && translated !== undefined
        ? translated
        : (station.base[name] || null)
}

function allNames(station) {

    const names = [station.base.station_name]

    for (const l of LANGS) {
        if (station.tr[l]) names.push(station.tr[l].station_name)
    }

    return [...new Set(names.filter(Boolean))]
}

function allLabels(station, name) {

    const labels = [station.base[name]]

    for (const l of LANGS) {
        if (station.tr[l]) labels.push(station.tr[l][name])
    }

    return [...new Set(labels.filter(Boolean))]
}

function lineStations(network, line) {
    return line.station_ids.map((id) => network.stationsById.get(id))
}

// أول قيمة غير فارغة في الخط (الحقول مثل الفاصل بين الرحلات تُكتب غالبًا في الصف الأول فقط)
function lineField(network, line, name, lang) {

    for (const s of lineStations(network, line)) {

        const v = field(s, name, lang)

        if (v) return v
    }

    return null
}

function lineBrief(network, line, lang) {

    const stations = lineStations(network, line)

    const region = field(stations[0], "region", lang)

    return {
        line_key: line.line_key,
        region,
        route_number: line.route_number,
        start_point: lineField(network, line, "start_point", lang),
        end_point: lineField(network, line, "end_point", lang),
        operating_hours: lineField(network, line, "operating_hours", lang),
        peak_period: lineField(network, line, "peak_period", lang),
        trip_interval: lineField(network, line, "trip_interval", lang),
        idle_period: lineField(network, line, "idle_period", lang),
        notes: lineField(network, line, "notes", lang),
        stops_count: stations.length
    }
}

function stationBrief(station, lang) {

    return {
        station_id: station.id,
        name: field(station, "station_name", lang),
        region: field(station, "region", lang),
        route_number: station.route_number,
        line_key: station.line_key,
        lat: station.lat,
        lng: station.lng
    }
}

module.exports = {
    FIELDS,
    LANGS,
    buildNetwork,
    field,
    allNames,
    allLabels,
    lineStations,
    lineField,
    lineBrief,
    stationBrief
}
