function toCoord(value) {
    if (value === null || value === undefined || value === "") return NaN
    const n = Number(value)
    return Number.isFinite(n) ? n : NaN
}

function hasValidCoords(row) {
    return (
        Number.isFinite(row.lat) && Number.isFinite(row.lng) &&
        Math.abs(row.lat) <= 90 && Math.abs(row.lng) <= 180
    )
}

// المسافة بين نقطتين بالأمتار (صيغة Haversine)
function haversineMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000
    const rad = (d) => (d * Math.PI) / 180
    const dLat = rad(lat2 - lat1)
    const dLng = rad(lng2 - lng1)
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2
    return 2 * R * Math.asin(Math.sqrt(a))
}

// الخط = (المنطقة الأصلية + رقم الخط). رقم الخط وحده لا يكفي
// لأن الرقم 1 يتكرر في عدة مناطق.
function lineKey(region, routeNumber) {
    return `${region}|${routeNumber}`
}

// تحويل صف قاعدة البيانات إلى كائن موحد
function normalizeRow(r) {
    return {
        id: r.id,
        route_number: r.route_number,
        line_key: lineKey(r.line_region_key, r.route_number),
        region: r.region,
        station_name: r.station_name,
        end_point: r.end_point,
        lat: toCoord(r.latitude),
        lng: toCoord(r.longitude)
    }
}

// تجميع المحطات المتطابقة مكانيًا (نفس المحطة تظهر في عدة خطوط)
// وإرجاع أقرب `limit` محطات مرتبة تصاعديًا حسب المسافة
function findNearestStations(rows, userLat, userLng, limit = 3, maxDistanceM = Infinity) {
    const groups = new Map()

    for (const r of rows) {
        if (!hasValidCoords(r)) continue

        const key = `${r.lat.toFixed(5)},${r.lng.toFixed(5)}|${r.station_name ?? ""}`

        if (!groups.has(key)) {
            groups.set(key, {
                name: r.station_name,
                lat: r.lat,
                lng: r.lng,
                distance_m: Math.round(haversineMeters(userLat, userLng, r.lat, r.lng)),
                lines: []
            })
        }

        groups.get(key).lines.push({
            station_id: r.id,
            line_key: r.line_key,
            region: r.region,
            route_number: r.route_number,
            end_point: r.end_point
        })
    }

    return [...groups.values()]
        .filter((g) => g.distance_m <= maxDistanceM)
        .sort((a, b) => a.distance_m - b.distance_m)
        .slice(0, limit)
        .map((g) => ({
            ...g,
            // تقدير زمن المشي: ~80 م/دقيقة مع معامل 1.3 لأن الطريق ليس خطًا مستقيمًا
            walking_minutes: Math.max(1, Math.round((g.distance_m * 1.3) / 80))
        }))
}

// ترتيب محطات خط معين (حسب id كما أُدخلت في الجدول)
function buildLine(rows, key) {
    const lineRows = rows.filter((r) => r.line_key === key)
    const stops = lineRows.filter(hasValidCoords)
    const skipped = lineRows.filter((r) => !hasValidCoords(r))

    return {
        line_key: key,
        region: lineRows[0]?.region ?? null,
        route_number: lineRows[0]?.route_number ?? null,
        stops: stops.map((s, index) => ({
            order: index + 1,
            station_id: s.id,
            name: s.station_name,
            lat: s.lat,
            lng: s.lng
        })),
        // محطات بدون إحداثيات (لا يمكن رسمها)
        stops_without_coordinates: skipped.map((s) => ({
            station_id: s.id,
            name: s.station_name
        }))
    }
}

// ---------- مسار الطريق الحقيقي (اختياري) عبر OSRM ----------
const roadCache = new Map()

async function getRoadGeometry(stops) {
    if (stops.length < 2) return null

    const cacheKey = stops.map((s) => `${s.lng},${s.lat}`).join(";")
    if (roadCache.has(cacheKey)) return roadCache.get(cacheKey)

    try {
        const url =
            `https://router.project-osrm.org/route/v1/driving/${cacheKey}` +
            `?overview=full&geometries=geojson`

        const res = await fetch(url, { signal: AbortSignal.timeout(6000) })
        if (!res.ok) return null

        const json = await res.json()
        const coords = json.routes?.[0]?.geometry?.coordinates
        if (!coords) return null

        // OSRM يعيد [lng, lat] و Leaflet يريد [lat, lng]
        const path = coords.map(([lng, lat]) => [lat, lng])
        roadCache.set(cacheKey, path)
        return path
    } catch {
        return null // نرجع للخط المستقيم بين المحطات
    }
}

async function attachPath(line, useRoad) {
    const straight = line.stops.map((s) => [s.lat, s.lng])
    let path = straight
    let path_type = "straight"

    if (useRoad) {
        const road = await getRoadGeometry(line.stops)
        if (road) {
            path = road
            path_type = "road"
        }
    }

    return { ...line, path, path_type }
}

// ---------- تسجيل المسارات ----------

const STATIONS_SQL = `
    SELECT
        b.id,
        b.route_number,
        b.region AS line_region_key,
        b.latitude,
        b.longitude,
        COALESCE(t.region, b.region) AS region,
        COALESCE(t.station_name, b.station_name) AS station_name,
        COALESCE(t.end_point, b.end_point) AS end_point
    FROM bus_network_data__1_ AS b
    LEFT JOIN bus_network_translations AS t
        ON b.id = t.bus_network_id
        AND t.language = ?
    ORDER BY b.id
`

function parseUserLocation(query) {
    const rawLat = String(query.lat ?? "").trim()
    const rawLng = String(query.lng ?? "").trim()

    if (rawLat === "" || rawLng === "") {
        return null
    }

    const lat = Number(rawLat)
    const lng = Number(rawLng)

    if (
        !Number.isFinite(lat) || !Number.isFinite(lng) ||
        Math.abs(lat) > 90 || Math.abs(lng) > 180
    ) {
        return null
    }
    return { lat, lng }
}

function registerNearestRoutes(app, db, getLanguage) {

    async function loadRows(request) {
        const [rows] = await db.query(STATIONS_SQL, [getLanguage(request)])
        return rows.map(normalizeRow)
    }

    // 1) أقرب المحطات
    // GET /api/stations/nearest?lat=31.62&lng=-2.22&limit=3&max_distance_km=5
    app.get("/api/stations/nearest", async (request, response) => {
        try {
            const loc = parseUserLocation(request.query)
            if (!loc) {
                return response.status(400).json({
                    message: "يجب إرسال lat و lng صحيحين (مثال: ?lat=31.62&lng=-2.22)"
                })
            }

            const limit = Math.min(Math.max(parseInt(request.query.limit) || 3, 1), 10)
            const maxKm = Number(request.query.max_distance_km)
            const maxM = Number.isFinite(maxKm) && maxKm > 0 ? maxKm * 1000 : Infinity

            const rows = await loadRows(request)
            const stations = findNearestStations(rows, loc.lat, loc.lng, limit, maxM)

            response.json({
                language: getLanguage(request),
                user: loc,
                total: stations.length,
                data: stations
            })
        } catch (error) {
            console.error("Nearest stations error:", error)
            response.status(500).json({ message: "حدث خطأ أثناء البحث عن أقرب محطة" })
        }
    })

    // 2) قائمة الخطوط
    // GET /api/lines
    app.get("/api/lines", async (request, response) => {
        try {
            const rows = await loadRows(request)
            const keys = [...new Set(rows.map((r) => r.line_key))]

            const lines = keys.map((k) => {
                const l = buildLine(rows, k)
                return {
                    line_key: l.line_key,
                    region: l.region,
                    route_number: l.route_number,
                    stops_count: l.stops.length,
                    stops_without_coordinates: l.stops_without_coordinates.length
                }
            })

            response.json({ total: lines.length, data: lines })
        } catch (error) {
            console.error("Lines error:", error)
            response.status(500).json({ message: "حدث خطأ أثناء جلب الخطوط" })
        }
    })

    // 3) مسار خط واحد (للرسم على الخريطة)
    // GET /api/lines/path?line_key=بشار الجديد|1&road=1
    app.get("/api/lines/path", async (request, response) => {
        try {
            const key = String(request.query.line_key || "")
            if (!key) {
                return response.status(400).json({ message: "line_key مطلوب" })
            }

            const rows = await loadRows(request)
            const line = buildLine(rows, key)

            if (line.stops.length === 0 && line.stops_without_coordinates.length === 0) {
                return response.status(404).json({ message: "الخط غير موجود" })
            }

            response.json(await attachPath(line, request.query.road === "1"))
        } catch (error) {
            console.error("Line path error:", error)
            response.status(500).json({ message: "حدث خطأ أثناء جلب مسار الخط" })
        }
    })

    // 4) الكل في طلب واحد: أقرب محطة + الخطوط المارة بها + مساراتها
    // GET /api/trip/nearest?lat=31.62&lng=-2.22&road=1
    app.get("/api/trip/nearest", async (request, response) => {
        try {
            const loc = parseUserLocation(request.query)
            if (!loc) {
                return response.status(400).json({
                    message: "يجب إرسال lat و lng صحيحين"
                })
            }

            const rows = await loadRows(request)
            const [station] = findNearestStations(rows, loc.lat, loc.lng, 1)

            if (!station) {
                return response.status(404).json({ message: "لا توجد محطات بإحداثيات صالحة" })
            }

            const useRoad = request.query.road === "1"
            const keys = [...new Set(station.lines.map((l) => l.line_key))]

            const lines = await Promise.all(
                keys.map((k) => attachPath(buildLine(rows, k), useRoad))
            )

            response.json({
                language: getLanguage(request),
                user: loc,
                station,
                // خط المشي من الراكب إلى المحطة
                walking_path: [[loc.lat, loc.lng], [station.lat, station.lng]],
                lines
            })
        } catch (error) {
            console.error("Trip error:", error)
            response.status(500).json({ message: "حدث خطأ أثناء إعداد الرحلة" })
        }
    })
}

module.exports = {
    registerNearestRoutes,
    // للاختبار
    toCoord, haversineMeters, normalizeRow, findNearestStations, buildLine
}