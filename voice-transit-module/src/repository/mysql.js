"use strict"

// ==================================================
// مستودع MySQL: كل الاستعلامات هنا فقط، وكلها بمعاملات (?) وبمهلة زمنية.
// الجداول (من بنية قاعدة المشروع):
//   bus_network_data__1_, bus_network_translations  : المحطات والخطوط
//   trip_station_estimates, trips, bus              : الحافلات الجارية والأوقات المتوقعة
// ==================================================

const { buildNetwork } = require("../network")
const { VoiceError, mapDbError } = require("../errors")

const BASE_SQL = `
    SELECT
        id, center, region, route_number, start_point, station_name,
        latitude, longitude, end_point, buses_allocated, operating_hours,
        peak_period, trip_interval, idle_period, notes
    FROM bus_network_data__1_
    ORDER BY id
`

const TRANSLATIONS_SQL = `
    SELECT
        bus_network_id, language, center, region, start_point, station_name,
        end_point, operating_hours, peak_period, trip_interval, idle_period, notes
    FROM bus_network_translations
`

const ARRIVALS_SQL = `
    SELECT
        e.station_id,
        t.id AS trip_id,
        bu.bus_number,
        t.line_region,
        t.route_number,
        e.road_distance_m,
        e.estimated_arrival_at,
        GREATEST(
            0,
            CEIL(EXTRACT(EPOCH FROM (e.estimated_arrival_at - NOW())) / 60)::int
        ) AS minutes_remaining
    FROM trip_station_estimates AS e
    INNER JOIN trips AS t
        ON t.id = e.trip_id AND t.status = 'in_progress'
    INNER JOIN bus AS bu ON bu.id = t.bus_id
    WHERE e.station_id IN (?) AND e.arrived_at IS NULL
    ORDER BY e.estimated_arrival_at
    LIMIT ?
`

function createMysqlRepository(db, options) {

    const opts = options || {}
    const cacheMs = opts.cacheMs === undefined ? 60000 : opts.cacheMs
    const timeout = opts.queryTimeoutMs || 5000

    let cache = null

    async function run(sql, values) {

        try {

            const [rows] = await db.query({ sql, values, timeout })

            return rows

        } catch (error) {
            throw mapDbError(error)
        }
    }

    async function loadNetwork() {

        if (cache && Date.now() - cache.at < cacheMs) {
            return cache.network
        }

        const base = await run(BASE_SQL, [])
        const translations = await run(TRANSLATIONS_SQL, [])

        const network = buildNetwork(base, translations)

        if (network.stations.length === 0) {
            throw new VoiceError("DB_ERROR", "bus_network_data__1_ is empty")
        }

        cache = { at: Date.now(), network }

        return network
    }

    // الحافلات الجارية التي لم تصل بعد إلى المحطات المطلوبة
    async function getUpcomingArrivals(stationIds, limit) {

        if (!Array.isArray(stationIds) || stationIds.length === 0) {
            return { available: true, arrivals: [] }
        }

        try {

            const rows = await run(ARRIVALS_SQL, [stationIds, Math.min(Math.max(limit || 10, 1), 50)])

            return { available: true, arrivals: rows }

        } catch (error) {

            // الجدول أو عمود arrived_at غير موجود بعد (لم يُشغَّل live-tracking.js)
            const cause = error && error.details && error.details.cause

            if (cause === "ER_NO_SUCH_TABLE" || cause === "ER_BAD_FIELD_ERROR") {
                return { available: false, arrivals: [] }
            }

            throw error
        }
    }

    async function ping() {
        await run("SELECT 1", [])
    }

    return { name: "mysql", loadNetwork, getUpcomingArrivals, ping }
}

module.exports = { createMysqlRepository }
