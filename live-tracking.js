// ==================================================
// الموقع المباشر للحافلات والوصول المتوقع للمحطات
// الجداول المستعملة: bus_locations و trip_station_estimates
// ==================================================

const OSRM_BASE_URL =
    process.env.OSRM_BASE_URL || "https://router.project-osrm.org"

// سرعة الحافلة داخل المدينة (كم/س)، تُحسب بها المدة من المسافة الطرقية
const SPEED_KMH = Number(process.env.BUS_SPEED_KMH) || 25

// زمن التوقف التقديري في كل محطة (ثانية)
const DWELL_SECONDS = Number(process.env.STATION_DWELL_SECONDS) || 30

// نصف قطر اعتبار الحافلة "وصلت" المحطة (متر)
const ARRIVAL_RADIUS_M = Number(process.env.ARRIVAL_RADIUS_M) || 100

// أقل فاصل بين إعادتين لحساب الأوقات المتوقعة لنفس الرحلة
const REFRESH_INTERVAL_MS = 60 * 1000

// أقل فاصل بين موقعين محفوظين لنفس الرحلة (ثانية)
const MIN_LOCATION_GAP_SECONDS = 2

// مدة الاحتفاظ بسجل المواقع (يوم)
const LOCATION_RETENTION_DAYS = Number(process.env.LOCATION_RETENTION_DAYS) || 7

// معامل تحويل المسافة المستقيمة إلى طرقية عند فشل OSRM
const ROAD_FACTOR = 1.3

const lastRefresh = new Map()

// ==================================================
// دوال حسابية
// ==================================================

function haversineM(a, b) {

    const R = 6371000
    const toRad = (deg) => (deg * Math.PI) / 180

    const dLat = toRad(b.latitude - a.latitude)
    const dLng = toRad(b.longitude - a.longitude)

    const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a.latitude)) *
        Math.cos(toRad(b.latitude)) *
        Math.sin(dLng / 2) ** 2

    return 2 * R * Math.asin(Math.sqrt(h))
}

// مسافات الأقدام بين النقاط المتتالية (origin ثم المحطات) بالمتر
async function roadLegs(origin, stops) {

    const points = [origin, ...stops]

    try {

        const coords = points
            .map((p) => `${p.longitude},${p.latitude}`)
            .join(";")

        const response = await fetch(
            `${OSRM_BASE_URL}/route/v1/driving/${coords}?overview=false`,
            { signal: AbortSignal.timeout(5000) }
        )

        if (!response.ok) {
            throw new Error(`OSRM status ${response.status}`)
        }

        const data = await response.json()

        const legs = data?.routes?.[0]?.legs

        if (
            data.code !== "Ok" ||
            !Array.isArray(legs) ||
            legs.length !== stops.length
        ) {
            throw new Error("OSRM returned an unexpected response")
        }

        return {
            source: "osrm",
            legs: legs.map((leg) => Number(leg.distance))
        }

    } catch (error) {

        console.error("OSRM unavailable, using straight-line estimate:", error.message)

        const legs = []

        for (let i = 1; i < points.length; i++) {
            legs.push(
                haversineM(points[i - 1], points[i]) * ROAD_FACTOR
            )
        }

        return { source: "estimate", legs }
    }
}

// تراكم المسافة والمدة إلى كل محطة
async function buildEstimates(origin, stops) {

    const { legs, source } = await roadLegs(origin, stops)

    const metersPerSecond = (SPEED_KMH * 1000) / 3600

    let cumulativeDistance = 0

    const estimates = stops.map((stop, index) => {

        cumulativeDistance += legs[index]

        const seconds =
            cumulativeDistance / metersPerSecond +
            DWELL_SECONDS * index

        return {
            stop,
            road_distance_m: Math.round(cumulativeDistance),
            seconds: Math.round(seconds)
        }
    })

    return { source, estimates }
}

// ==================================================
// محطات الخط واتجاه الرحلة
// ==================================================

async function loadLineStops(db, region, routeNumber) {

    const [rows] = await db.query(
        `
        SELECT id, station_name, latitude, longitude
        FROM bus_network_data__1_
        WHERE TRIM(region) = ?
        AND TRIM(route_number::text) = ?
        AND latitude IS NOT NULL
        AND longitude IS NOT NULL
        ORDER BY id
        `,
        [String(region).trim(), String(routeNumber).trim()]
    )

    return rows
        .map((row) => ({
            id: row.id,
            station_name: row.station_name,
            latitude: Number(row.latitude),
            longitude: Number(row.longitude)
        }))
        .filter(
            (stop) =>
                Number.isFinite(stop.latitude) &&
                Number.isFinite(stop.longitude)
        )
}

// المحطات التي ستمر بها الرحلة بالترتيب، حسب نقطة الانطلاق
function selectStopsForTrip(stops, origin, startStationId) {

    if (stops.length === 0) {
        return []
    }

    if (startStationId) {

        const index = stops.findIndex((s) => s.id === startStationId)

        if (index !== -1) {

            // الانطلاق من آخر محطة = رحلة العودة
            if (index === stops.length - 1) {
                return [...stops].reverse().slice(1)
            }

            return stops.slice(index + 1)
        }
    }

    const first = stops[0]
    const last = stops[stops.length - 1]

    // بلا محطة انطلاق: نختار الاتجاه حسب الطرف الأقرب
    if (haversineM(origin, last) < haversineM(origin, first)) {
        return [...stops].reverse()
    }

    return stops
}

// ==================================================
// حفظ وتحديث الأوقات المتوقعة
// ==================================================

async function initTripEstimates(db, withTransaction, trip) {

    if (!trip.line_region || !trip.route_number) {
        return 0
    }

    const origin = {
        latitude: Number(trip.start_latitude),
        longitude: Number(trip.start_longitude)
    }

    const lineStops = await loadLineStops(
        db,
        trip.line_region,
        trip.route_number
    )

    const stops = selectStopsForTrip(
        lineStops,
        origin,
        trip.start_station_id
    )

    if (stops.length === 0) {
        return 0
    }

    const { estimates } = await buildEstimates(origin, stops)

    await withTransaction(async (connection) => {

        await connection.query(
            "DELETE FROM trip_station_estimates WHERE trip_id = ?",
            [trip.id]
        )

        for (let i = 0; i < estimates.length; i++) {

            const item = estimates[i]

            await connection.query(
                `
                INSERT INTO trip_station_estimates
                (
                    trip_id, station_id, station_order,
                    road_distance_m, estimated_minutes,
                    estimated_arrival_at
                )
                VALUES (?, ?, ?, ?, ?, NOW() + make_interval(secs => ?))
                `,
                [
                    trip.id,
                    item.stop.id,
                    i + 1,
                    item.road_distance_m,
                    Math.round((item.seconds / 60) * 10) / 10,
                    item.seconds
                ]
            )
        }
    })

    lastRefresh.set(trip.id, Date.now())

    return estimates.length
}

// إعادة الحساب من الموقع الحالي للمحطات التي لم تُبلَغ بعد
async function refreshEstimates(db, tripId, origin) {

    const [rows] = await db.query(
        `
        SELECT e.id, e.station_id, s.latitude, s.longitude
        FROM trip_station_estimates AS e
        INNER JOIN bus_network_data__1_ AS s ON s.id = e.station_id
        WHERE e.trip_id = ? AND e.arrived_at IS NULL
        ORDER BY e.station_order
        `,
        [tripId]
    )

    const remaining = rows
        .map((row) => ({
            id: row.id,
            latitude: Number(row.latitude),
            longitude: Number(row.longitude)
        }))
        .filter(
            (s) => Number.isFinite(s.latitude) && Number.isFinite(s.longitude)
        )

    if (remaining.length === 0) {
        return 0
    }

    const { estimates } = await buildEstimates(origin, remaining)

    for (const item of estimates) {

        await db.query(
            `
            UPDATE trip_station_estimates
            SET
                road_distance_m = ?,
                estimated_minutes = ?,
                estimated_arrival_at = NOW() + make_interval(secs => ?)
            WHERE id = ?
            `,
            [
                item.road_distance_m,
                Math.round((item.seconds / 60) * 10) / 10,
                item.seconds,
                item.stop.id
            ]
        )
    }

    return estimates.length
}

// تسجيل وصول الحافلة للمحطات القريبة منها (من أول 3 محطات متبقية)
async function processArrivals(db, tripId, location) {

    const [rows] = await db.query(
        `
        SELECT e.id, e.station_id, s.latitude, s.longitude
        FROM trip_station_estimates AS e
        INNER JOIN bus_network_data__1_ AS s ON s.id = e.station_id
        WHERE e.trip_id = ? AND e.arrived_at IS NULL
        ORDER BY e.station_order
        LIMIT 3
        `,
        [tripId]
    )

    let lastReached = -1

    rows.forEach((row, index) => {

        const station = {
            latitude: Number(row.latitude),
            longitude: Number(row.longitude)
        }

        if (haversineM(location, station) <= ARRIVAL_RADIUS_M) {
            lastReached = index
        }
    })

    if (lastReached < 0) {
        return []
    }

    // وصول محطة لاحقة يعني أن ما قبلها تم تجاوزه
    const reached = rows.slice(0, lastReached + 1)

    await db.query(
        "UPDATE trip_station_estimates SET arrived_at = NOW() WHERE id IN (?)",
        [reached.map((row) => row.id)]
    )

    return reached.map((row) => row.station_id)
}

// ==================================================
// تهيئة الجدول وتنظيف السجلات القديمة
// ==================================================

// عمود وقت الوصول الفعلي غير موجود في الجدول الأصلي، يُضاف مرة واحدة
async function ensureSchema(db) {

    await db.query(
        "ALTER TABLE trip_station_estimates ADD COLUMN IF NOT EXISTS arrived_at TIMESTAMPTZ NULL"
    )
}

async function purgeOldLocations(db) {

    await db.query(
        "DELETE FROM bus_locations WHERE recorded_at < NOW() - make_interval(days => ?)",
        [LOCATION_RETENTION_DAYS]
    )
}

// ==================================================
// المسارات
// ==================================================

function parseOptionalNumber(value, min, max) {

    if (value === undefined || value === null || value === "") {
        return { ok: true, value: null }
    }

    if (typeof value !== "number" && typeof value !== "string") {
        return { ok: false }
    }

    const number = Number(value)

    if (!Number.isFinite(number) || number < min || number > max) {
        return { ok: false }
    }

    return { ok: true, value: number }
}

function registerLiveTrackingRoutes(app, db, helpers) {

    const {
        requireAuth,
        requireRole,
        loadDriver,
        supervisorOnly,
        parseCoordinates,
        parseId,
        sendError,
        withTransaction,
        getLanguage
    } = helpers

    ensureSchema(db).catch((error) =>
        console.error("ensureSchema error:", error)
    )

    purgeOldLocations(db).catch((error) =>
        console.error("purgeOldLocations error:", error)
    )

    setInterval(() => {
        purgeOldLocations(db).catch((error) =>
            console.error("purgeOldLocations error:", error)
        )
    }, 24 * 60 * 60 * 1000).unref()

    // ------------------------------------------------
    // السائق: إرسال الموقع الحالي أثناء الرحلة
    // ------------------------------------------------

    app.post(
        "/api/driver/location",
        requireAuth,
        requireRole("driver"),
        loadDriver(),
        async (request, response) => {

            const coords = parseCoordinates(request.body)

            if (!coords) {
                return response.status(400).json({
                    message: "إحداثيات الموقع غير صالحة"
                })
            }

            const accuracy = parseOptionalNumber(request.body?.accuracy_m, 0, 999999)
            const speed = parseOptionalNumber(request.body?.speed_mps, 0, 300)
            const heading = parseOptionalNumber(request.body?.heading, 0, 360)

            if (!accuracy.ok || !speed.ok || !heading.ok) {
                return response.status(400).json({
                    message: "قيم الدقة أو السرعة أو الاتجاه غير صالحة"
                })
            }

            try {

                const [trips] = await db.query(
                    `
                    SELECT id, bus_id
                    FROM trips
                    WHERE driver_id = ? AND status = 'in_progress'
                    LIMIT 1
                    `,
                    [request.driver.driver_id]
                )

                if (trips.length === 0) {
                    return response.status(409).json({
                        message: "لا توجد رحلة جارية، ابدأ الرحلة أولًا"
                    })
                }

                const trip = trips[0]

                // تجاهل الإرسال المتكرر بسرعة
                const [last] = await db.query(
                    `
                    SELECT TRUNC(EXTRACT(EPOCH FROM (NOW() - recorded_at)))::int AS age
                    FROM bus_locations
                    WHERE trip_id = ?
                    ORDER BY id DESC
                    LIMIT 1
                    `,
                    [trip.id]
                )

                if (
                    last.length > 0 &&
                    Number(last[0].age) < MIN_LOCATION_GAP_SECONDS
                ) {
                    return response.json({
                        message: "تم تجاهل الموقع (إرسال متكرر)",
                        recorded: false,
                        arrived_station_ids: []
                    })
                }

                await db.query(
                    `
                    INSERT INTO bus_locations
                    (
                        trip_id, bus_id, latitude, longitude,
                        accuracy_m, speed_mps, heading, recorded_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
                    `,
                    [
                        trip.id,
                        trip.bus_id,
                        coords.latitude,
                        coords.longitude,
                        accuracy.value,
                        speed.value,
                        heading.value
                    ]
                )

                // كشف الوصول وتحديث الأوقات لا يمنعان حفظ الموقع عند فشلهما
                let arrived = []

                try {

                    arrived = await processArrivals(db, trip.id, coords)

                    const now = Date.now()

                    const due =
                        arrived.length > 0 ||
                        now - (lastRefresh.get(trip.id) || 0) >= REFRESH_INTERVAL_MS

                    if (due) {

                        if (lastRefresh.size > 500) {
                            lastRefresh.clear()
                        }

                        lastRefresh.set(trip.id, now)

                        refreshEstimates(db, trip.id, coords).catch((error) =>
                            console.error("refreshEstimates error:", error)
                        )
                    }

                } catch (error) {
                    console.error("Location post-processing error:", error)
                }

                response.status(201).json({
                    message: "تم تسجيل الموقع",
                    recorded: true,
                    trip_id: trip.id,
                    arrived_station_ids: arrived
                })

            } catch (error) {
                sendError(
                    response,
                    error,
                    "Driver location error:",
                    "حدث خطأ أثناء تسجيل الموقع"
                )
            }
        }
    )

    // ------------------------------------------------
    // الراكب: الحافلات الجارية وموقعها ومحطتها التالية
    // ------------------------------------------------

    app.get("/api/trips/live", async (request, response) => {

        try {

            const language = getLanguage(request)

            const conditions = ["t.status = 'in_progress'"]
            const params = []

            const region =
                typeof request.query.line_region === "string"
                    ? request.query.line_region.trim()
                    : ""

            if (region) {
                conditions.push("t.line_region = ?")
                params.push(region)
            }

            if (request.query.route_number !== undefined &&
                request.query.route_number !== "") {

                const route = parseId(request.query.route_number)

                if (!route) {
                    return response.status(400).json({
                        message: "رقم الخط غير صالح"
                    })
                }

                conditions.push("t.route_number = ?")
                params.push(route)
            }

            const [trips] = await db.query(
                `
                SELECT
                    t.id AS trip_id,
                    bu.bus_number,
                    t.line_region,
                    t.route_number,
                    t.started_at,
                    bl.latitude,
                    bl.longitude,
                    bl.speed_mps,
                    bl.heading,
                    bl.recorded_at,
                    TRUNC(EXTRACT(EPOCH FROM (NOW() - bl.recorded_at)))::int AS location_age_seconds
                FROM trips AS t
                INNER JOIN bus AS bu ON bu.id = t.bus_id
                LEFT JOIN bus_locations AS bl
                    ON bl.id = (
                        SELECT MAX(id) FROM bus_locations WHERE trip_id = t.id
                    )
                WHERE ${conditions.join(" AND ")}
                ORDER BY t.started_at
                `,
                params
            )

            const nextByTrip = new Map()

            if (trips.length > 0) {

                const [stops] = await db.query(
                    `
                    SELECT
                        e.trip_id,
                        e.station_id,
                        COALESCE(tr.station_name, s.station_name) AS station_name,
                        e.estimated_arrival_at,
                        GREATEST(
                            0,
                            CEIL(EXTRACT(EPOCH FROM (e.estimated_arrival_at - NOW())) / 60)::int
                        ) AS minutes_remaining
                    FROM trip_station_estimates AS e
                    INNER JOIN bus_network_data__1_ AS s ON s.id = e.station_id
                    LEFT JOIN bus_network_translations AS tr
                        ON tr.bus_network_id = s.id AND tr.language = ?
                    WHERE e.trip_id IN (?) AND e.arrived_at IS NULL
                    ORDER BY e.trip_id, e.station_order
                    `,
                    [language, trips.map((t) => t.trip_id)]
                )

                for (const stop of stops) {
                    if (!nextByTrip.has(stop.trip_id)) {
                        nextByTrip.set(stop.trip_id, stop)
                    }
                }
            }

            response.json({
                language,
                total: trips.length,
                trips: trips.map((trip) => ({
                    ...trip,
                    next_station: nextByTrip.get(trip.trip_id) || null
                }))
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Live trips error:",
                "حدث خطأ أثناء جلب الحافلات الجارية"
            )
        }
    })

    // ------------------------------------------------
    // الراكب: الحافلات القادمة إلى محطة
    // ------------------------------------------------

    app.get("/api/stations/:id/arrivals", async (request, response) => {

        try {

            const stationId = parseId(request.params.id)

            if (!stationId) {
                return response.status(400).json({
                    message: "معرّف المحطة غير صالح"
                })
            }

            const [arrivals] = await db.query(
                `
                SELECT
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
                WHERE e.station_id = ? AND e.arrived_at IS NULL
                ORDER BY e.estimated_arrival_at
                LIMIT 10
                `,
                [stationId]
            )

            response.json({
                station_id: stationId,
                total: arrivals.length,
                arrivals
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Station arrivals error:",
                "حدث خطأ أثناء جلب الحافلات القادمة"
            )
        }
    })

    // ------------------------------------------------
    // المشرف: تفاصيل رحلة (المحطات وأوقات الوصول والمسار)
    // ------------------------------------------------

    app.get("/api/supervisor/trips/:id", supervisorOnly, async (request, response) => {

        try {

            const tripId = parseId(request.params.id)

            if (!tripId) {
                return response.status(400).json({
                    message: "معرّف الرحلة غير صالح"
                })
            }

            const [trips] = await db.query(
                `
                SELECT
                    t.*,
                    d.full_name AS driver_name,
                    bu.bus_number,
                    TRUNC(EXTRACT(EPOCH FROM (COALESCE(t.ended_at, NOW()) - t.started_at)) / 60)::int AS duration_minutes
                FROM trips AS t
                INNER JOIN driver AS d ON d.id = t.driver_id
                INNER JOIN bus AS bu ON bu.id = t.bus_id
                WHERE t.id = ? AND t.supervisor_id = ?
                LIMIT 1
                `,
                [tripId, request.user.id]
            )

            if (trips.length === 0) {
                return response.status(404).json({
                    message: "الرحلة غير موجودة أو لا تتبع هذا المشرف"
                })
            }

            const language = getLanguage(request)

            const [stops] = await db.query(
                `
                SELECT
                    e.station_order,
                    e.station_id,
                    COALESCE(tr.station_name, s.station_name) AS station_name,
                    e.road_distance_m,
                    e.estimated_minutes,
                    e.estimated_arrival_at,
                    e.arrived_at
                FROM trip_station_estimates AS e
                INNER JOIN bus_network_data__1_ AS s ON s.id = e.station_id
                LEFT JOIN bus_network_translations AS tr
                    ON tr.bus_network_id = s.id AND tr.language = ?
                WHERE e.trip_id = ?
                ORDER BY e.station_order
                `,
                [language, tripId]
            )

            const limit = Math.min(parseId(request.query.locations) || 100, 500)

            const [locations] = await db.query(
                `
                SELECT latitude, longitude, speed_mps, heading, recorded_at
                FROM bus_locations
                WHERE trip_id = ?
                ORDER BY id DESC
                LIMIT ${limit}
                `,
                [tripId]
            )

            response.json({
                trip: trips[0],
                stops,
                locations: locations.reverse()
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Supervisor trip details error:",
                "حدث خطأ أثناء جلب تفاصيل الرحلة"
            )
        }
    })

    return {
        initTripEstimates: (trip) =>
            initTripEstimates(db, withTransaction, trip)
    }
}

module.exports = {
    registerLiveTrackingRoutes,
    // للاختبار
    _internals: {
        haversineM,
        selectStopsForTrip,
        buildEstimates,
        initTripEstimates
    }
}
