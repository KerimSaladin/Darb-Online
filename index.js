const express = require("express")
const { createDb } = require("./db")
const bcrypt = require("bcryptjs")
const cors = require("cors")
const jwt = require("jsonwebtoken")
const crypto = require("crypto")
require("dotenv").config()

// ==================================================
// الإعدادات العامة
// ==================================================

const app = express()

// خلف proxy في Render
app.set("trust proxy", 1)

const JWT_SECRET = process.env.JWT_SECRET

if (!JWT_SECRET) {
    throw new Error("JWT_SECRET is missing from .env")
}

// مدة صلاحية الـtoken حسب الدور (دوام السائق نحو 11 ساعة)
const TOKEN_TTL = {
    user: "1h",
    supervisor: "1h",
    driver: "12h"
}

// ==================================================
// 1. الاتصال بقاعدة البيانات
// ==================================================

const db = createDb()

// ==================================================
// 2. إعدادات Express
// ==================================================

const allowedOrigins = (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean)

app.use(cors({
    origin: [/^http:\/\/(localhost|127\.0\.0\.1):\d+$/, ...allowedOrigins],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "Accept", "Accept-Language"]
}))

app.use(express.json({ limit: "10kb" }))

// ==================================================
// 3. أدوات مساعدة
// ==================================================

class HttpError extends Error {
    constructor(status, message, extra) {
        super(message)
        this.status = status
        this.extra = extra
    }
}

// تنفيذ عمل داخل معاملة (transaction) مع التراجع التلقائي عند الخطأ
async function withTransaction(work) {

    const connection = await db.getConnection()

    try {

        await connection.beginTransaction()

        const result = await work(connection)

        await connection.commit()

        return result

    } catch (error) {

        try {
            await connection.rollback()
        } catch (rollbackError) {
            console.error("Rollback error:", rollbackError)
        }

        throw error

    } finally {

        connection.release()
    }
}

function sendError(response, error, label, fallbackMessage, duplicateMessage) {

    if (error instanceof HttpError) {
        return response.status(error.status).json({
            message: error.message,
            ...(error.extra || {})
        })
    }

    if (error && error.code === "ER_DUP_ENTRY" && duplicateMessage) {
        return response.status(409).json({
            message: duplicateMessage
        })
    }

    console.error(label, error)

    return response.status(500).json({
        message: fallbackMessage || "حدث خطأ في الخادم"
    })
}

function parseId(value) {

    const number = Number(value)

    return Number.isInteger(number) && number > 0
        ? number
        : null
}

// معرّف اختياري: غير موجود => null، موجود وغير صالح => undefined
function parseOptionalId(value) {

    if (value === undefined || value === null || value === "") {
        return null
    }

    const number = Number(value)

    return Number.isInteger(number) && number > 0
        ? number
        : undefined
}

function parseCoordinates(body) {

    const rawLat = body ? body.latitude : undefined
    const rawLng = body ? body.longitude : undefined

    const present = (value) =>
        typeof value === "number" ||
        (typeof value === "string" && value.trim() !== "")

    if (!present(rawLat) || !present(rawLng)) {
        return null
    }

    const latitude = Number(rawLat)
    const longitude = Number(rawLng)

    if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
    ) {
        return null
    }

    return { latitude, longitude }
}

function isValidDateString(value) {

    return (
        typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        !Number.isNaN(Date.parse(value)) &&
        new Date(value).toISOString().slice(0, 10) === value
    )
}

// قواعد كلمة المرور الموحدة: 8 أحرف على الأقل، حرف ورقم، و72 بايت كحد أقصى
function validatePassword(password) {

    if (typeof password !== "string" || password.length < 8) {
        return "كلمة المرور يجب ألا تقل عن 8 أحرف"
    }

    if (Buffer.byteLength(password, "utf8") > 72) {
        return "كلمة المرور طويلة جدًا"
    }

    if (
        !/[A-Za-z\u0600-\u06FF]/.test(password) ||
        !/[0-9]/.test(password)
    ) {
        return "كلمة المرور يجب أن تحتوي على حرف ورقم على الأقل"
    }

    return null
}

function signToken(id, role) {

    return jwt.sign(
        { id, role },
        JWT_SECRET,
        { expiresIn: TOKEN_TTL[role] }
    )
}

// إغلاق الحضور المفتوح والرحلة الجارية لسائق (عند التعطيل أو فك الربط)
async function closeOpenShift(connection, driverId) {

    await connection.query(
        `
        UPDATE trips
        SET ended_at = NOW(), status = 'completed'
        WHERE driver_id = ? AND status = 'in_progress'
        `,
        [driverId]
    )

    await connection.query(
        `
        UPDATE driver_attendance
        SET check_out_at = NOW()
        WHERE driver_id = ? AND check_out_at IS NULL
        `,
        [driverId]
    )
}

// محدد بسيط لعدد المحاولات (في الذاكرة)
function createLimiter({ windowMs, max }) {

    const hits = new Map()

    setInterval(() => {

        const now = Date.now()

        for (const [key, entry] of hits) {
            if (entry.reset < now) {
                hits.delete(key)
            }
        }

    }, windowMs).unref()

    return (request, response, next) => {

        const now = Date.now()
        const key = request.ip

        let entry = hits.get(key)

        if (!entry || entry.reset < now) {
            entry = { count: 0, reset: now + windowMs }
            hits.set(key, entry)
        }

        entry.count += 1

        if (entry.count > max) {
            return response.status(429).json({
                message: "محاولات كثيرة، حاول مرة أخرى لاحقًا"
            })
        }

        next()
    }
}

const loginLimiter = createLimiter({
    windowMs: 15 * 60 * 1000,
    max: 20
})

// ==================================================
// 4. التحقق من تسجيل الدخول والصلاحيات
// ==================================================

function requireAuth(request, response, next) {

    const authHeader = request.headers.authorization

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return response.status(401).json({
            message: "يجب تسجيل الدخول أولاً"
        })
    }

    const token = authHeader.split(" ")[1]

    try {

        request.user = jwt.verify(token, JWT_SECRET)

        next()

    } catch (error) {

        return response.status(401).json({
            message: "رمز الدخول غير صالح أو منتهي الصلاحية"
        })
    }
}

function requireRole(role) {

    return (request, response, next) => {

        if (!request.user || request.user.role !== role) {
            return response.status(403).json({
                message: "ليس لديك صلاحية لتنفيذ هذه العملية"
            })
        }

        next()
    }
}

// التأكد مرة واحدة من أن حساب المشرف موجود ونشط
async function loadSupervisor(request, response, next) {

    try {

        const [rows] = await db.query(
            `
            SELECT id
            FROM supervisor
            WHERE id = ? AND is_active = '1'
            LIMIT 1
            `,
            [request.user.id]
        )

        if (rows.length === 0) {
            return response.status(403).json({
                message: "حساب المشرف غير موجود أو غير نشط"
            })
        }

        next()

    } catch (error) {

        console.error("loadSupervisor error:", error)

        response.status(500).json({
            message: "حدث خطأ في الخادم"
        })
    }
}

// كل مسارات المشرف تمر بهذه السلسلة
const supervisorOnly = [
    requireAuth,
    requireRole("supervisor"),
    loadSupervisor
]

// تحميل بيانات السائق وحافلته والتأكد من أنه نشط
function loadDriver({ requirePasswordChanged = false } = {}) {

    return async (request, response, next) => {

        try {

            const [rows] = await db.query(
                `
                SELECT
                    d.id AS driver_id,
                    d.supervisor_id,
                    d.is_active AS driver_is_active,
                    d.must_change_password,
                    d.bus_number,
                    b.id AS bus_id,
                    b.is_active AS bus_is_active,
                    b.line_region,
                    b.route_number
                FROM driver AS d
                LEFT JOIN bus AS b
                    ON b.driver_id = d.id
                    AND b.bus_number = d.bus_number
                WHERE d.id = ?
                LIMIT 1
                `,
                [request.user.id]
            )

            if (rows.length === 0) {
                return response.status(401).json({
                    message: "حساب السائق غير موجود"
                })
            }

            const driver = rows[0]

            if (Number(driver.driver_is_active) !== 1) {
                return response.status(403).json({
                    message: "حساب السائق غير نشط"
                })
            }

            if (
                requirePasswordChanged &&
                Number(driver.must_change_password) === 1
            ) {
                return response.status(403).json({
                    code: "MUST_CHANGE_PASSWORD",
                    message: "يجب تغيير كلمة المرور المؤقتة أولاً"
                })
            }

            request.driver = driver

            next()

        } catch (error) {

            console.error("loadDriver error:", error)

            response.status(500).json({
                message: "حدث خطأ في الخادم"
            })
        }
    }
}

// ==================================================
// 5. تحديد لغة المستخدم
// ==================================================

function getLanguage(request) {

    const requestedLanguage =
        request.headers["accept-language"] || "ar"

    const language = requestedLanguage
        .split(",")[0]
        .trim()
        .toLowerCase()
        .split("-")[0]

    const supportedLanguages = ["ar", "fr", "en"]

    return supportedLanguages.includes(language)
        ? language
        : "ar"
}

// ==================================================
// 6. إدارة المستخدمين (الركاب) — للمشرف
// ==================================================

app.get("/api/user", supervisorOnly, async (request, response) => {

    try {

        const [rows] = await db.query(
            `SELECT id, full_name, email, phone_number
             FROM "user"`
        )

        response.json(rows)

    } catch (error) {
        sendError(response, error, "List users error:")
    }
})

app.get("/api/user/:id", supervisorOnly, async (request, response) => {

    try {

        const [rows] = await db.query(
            `SELECT id, full_name, email, phone_number
             FROM "user"
             WHERE id = ?`,
            [parseId(request.params.id) || 0]
        )

        if (rows.length === 0) {
            return response.status(404).json({
                message: "المستخدم غير موجود"
            })
        }

        response.json(rows[0])

    } catch (error) {
        sendError(response, error, "Get user error:")
    }
})

// ==================================================
// 7. بيانات شبكة الحافلات والمحطات
// ==================================================

const BUS_NETWORK_SELECT = `
    SELECT
        b.id,
        b.route_number,
        b.latitude,
        b.longitude,
        b.buses_allocated,
        b.supervisors,

        COALESCE(t.center, b.center) AS center,
        COALESCE(t.region, b.region) AS region,
        COALESCE(t.start_point, b.start_point) AS start_point,
        COALESCE(t.station_name, b.station_name) AS station_name,
        COALESCE(t.end_point, b.end_point) AS end_point,
        COALESCE(t.operating_hours, b.operating_hours) AS operating_hours,
        COALESCE(t.peak_period, b.peak_period) AS peak_period,
        COALESCE(t.trip_interval, b.trip_interval) AS trip_interval,
        COALESCE(t.idle_period, b.idle_period) AS idle_period,
        COALESCE(t.notes, b.notes) AS notes

    FROM bus_network_data__1_ AS b

    LEFT JOIN bus_network_translations AS t
        ON b.id = t.bus_network_id
        AND t.language = ?
`

app.get("/api/bus_network", async (request, response) => {

    try {

        const language = getLanguage(request)

        const [rows] = await db.query(
            `${BUS_NETWORK_SELECT} ORDER BY b.id`,
            [language]
        )

        response.json({
            language,
            total: rows.length,
            data: rows
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Error fetching bus network:",
            "حدث خطأ أثناء جلب بيانات المحطات"
        )
    }
})

app.get("/api/bus_network/:id", async (request, response) => {

    try {

        const language = getLanguage(request)

        const [rows] = await db.query(
            `${BUS_NETWORK_SELECT} WHERE b.id = ?`,
            [language, parseId(request.params.id) || 0]
        )

        if (rows.length === 0) {
            return response.status(404).json({
                message: "المحطة غير موجودة"
            })
        }

        response.json({
            language,
            data: rows[0]
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Error fetching bus station:",
            "حدث خطأ أثناء جلب بيانات المحطة"
        )
    }
})

// إضافة محطة جديدة
app.post("/api/bus_network/new", supervisorOnly, async (request, response) => {

    try {

        const {
            center,
            region,
            route_number,
            start_point,
            station_name,
            latitude,
            longitude,
            end_point,
            buses_allocated,
            operating_hours,
            supervisors,
            peak_period,
            trip_interval,
            idle_period,
            notes
        } = request.body

        const [result] = await db.query(
            `
            INSERT INTO bus_network_data__1_
            (
                center, region, route_number, start_point, station_name,
                latitude, longitude, end_point, buses_allocated,
                operating_hours, supervisors, peak_period,
                trip_interval, idle_period, notes
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `,
            [
                center ?? null,
                region ?? null,
                route_number ?? null,
                start_point ?? null,
                station_name ?? null,
                latitude ?? null,
                longitude ?? null,
                end_point ?? null,
                buses_allocated ?? null,
                operating_hours ?? null,
                supervisors ?? null,
                peak_period ?? null,
                trip_interval ?? null,
                idle_period ?? null,
                notes ?? null
            ]
        )

        response.status(201).json({
            message: "تمت إضافة المحطة بنجاح",
            id: result.insertId
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Error adding bus station:",
            "حدث خطأ أثناء إضافة المحطة"
        )
    }
})

// ==================================================
// 8. تسجيل حساب الراكب
// ==================================================

function validateRegistration(body) {

    const errors = {}

    const b = body && typeof body === "object" ? body : {}

    const full_name =
        typeof b.full_name === "string" ? b.full_name.trim() : ""

    if (full_name.length < 5 || full_name.length > 100) {
        errors.full_name = "الاسم الكامل يجب أن يكون بين 5 و100 حرف"
    }

    const email =
        typeof b.email === "string" ? b.email.trim().toLowerCase() : ""

    if (
        email.length > 150 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
        errors.email = "البريد الإلكتروني غير صالح"
    }

    const phone_number =
        typeof b.phone_number === "string"
            ? b.phone_number.replace(/[\s-]/g, "")
            : ""

    if (!/^\+?[0-9]{8,15}$/.test(phone_number)) {
        errors.phone_number = "رقم الهاتف غير صالح (من 8 إلى 15 رقمًا)"
    }

    const password = typeof b.password === "string" ? b.password : ""

    const passwordError = validatePassword(password)

    if (passwordError) {
        errors.password = passwordError
    }

    return {
        errors,
        data: { full_name, email, phone_number, password }
    }
}

app.post("/api/register", async (request, response) => {

    const { errors, data } = validateRegistration(request.body)

    if (Object.keys(errors).length > 0) {
        return response.status(400).json({
            message: "بيانات غير صحيحة",
            errors
        })
    }

    try {

        const [existing] = await db.query(
            'SELECT id FROM "user" WHERE email = ?',
            [data.email]
        )

        if (existing.length > 0) {
            return response.status(409).json({
                message: "هذا البريد الإلكتروني مسجل مسبقًا"
            })
        }

        const passwordHash = await bcrypt.hash(data.password, 10)

        const [result] = await db.query(
            `
            INSERT INTO "user"
            (full_name, email, phone_number, passwords)
            VALUES (?, ?, ?, ?)
            `,
            [
                data.full_name,
                data.email,
                data.phone_number,
                passwordHash
            ]
        )

        response.status(201).json({
            message: "تم التسجيل بنجاح",
            id: result.insertId
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Register error:",
            "حدث خطأ في الخادم",
            "هذا البريد الإلكتروني مسجل مسبقًا"
        )
    }
})

// ==================================================
// 9. تسجيل دخول الراكب
// ==================================================

app.post("/api/login", loginLimiter, async (request, response) => {

    try {

        const email =
            typeof request.body?.email === "string"
                ? request.body.email.trim().toLowerCase()
                : ""

        const password =
            typeof request.body?.password === "string"
                ? request.body.password
                : ""

        const invalid = () =>
            response.status(401).json({
                message: "البريد الإلكتروني أو كلمة المرور غير صحيحة"
            })

        if (!email || !password) {
            return invalid()
        }

        const [rows] = await db.query(
            `
            SELECT id, full_name, email, phone_number, passwords
            FROM "user"
            WHERE email = ?
            LIMIT 1
            `,
            [email]
        )

        if (rows.length === 0) {
            return invalid()
        }

        const user = rows[0]

        const passwordMatch = await bcrypt.compare(password, user.passwords)

        if (!passwordMatch) {
            return invalid()
        }

        response.json({
            message: "تم تسجيل الدخول بنجاح",
            token: signToken(user.id, "user"),
            user: {
                id: user.id,
                full_name: user.full_name,
                email: user.email,
                phone_number: user.phone_number,
                role: "user"
            }
        })

    } catch (error) {
        sendError(response, error, "Login error:")
    }
})

// ==================================================
// 10. تسجيل حساب المشرف
// ==================================================

app.post("/api/supervisor/register", loginLimiter, async (request, response) => {

    try {

        const full_name =
            typeof request.body?.full_name === "string"
                ? request.body.full_name.trim()
                : ""

        const company_name =
            typeof request.body?.company_name === "string"
                ? request.body.company_name.trim()
                : ""

        const phone_number =
            typeof request.body?.phone_number === "string"
                ? request.body.phone_number.replace(/[\s-]/g, "")
                : ""

        const password =
            typeof request.body?.password === "string"
                ? request.body.password
                : ""

        if (full_name.length < 5 || full_name.length > 100) {
            return response.status(400).json({
                message: "الاسم الكامل يجب أن يكون بين 5 و100 حرف"
            })
        }

        if (company_name.length < 2 || company_name.length > 150) {
            return response.status(400).json({
                message: "اسم المؤسسة غير صالح"
            })
        }

        if (!/^\+?[0-9]{8,15}$/.test(phone_number)) {
            return response.status(400).json({
                message: "رقم الهاتف غير صالح"
            })
        }

        const passwordError = validatePassword(password)

        if (passwordError) {
            return response.status(400).json({
                message: passwordError
            })
        }

        const [samephone] = await db.query(
            "SELECT id FROM supervisor WHERE phone_number = ? LIMIT 1",
            [phone_number]
        )

        if (samephone.length > 0) {
            return response.status(409).json({
                message: "رقم الهاتف مسجل مسبقاً"
            })
        }

        const passwordHash = await bcrypt.hash(password, 10)

        const [result] = await db.query(
            `
            INSERT INTO supervisor
            (full_name, company_name, phone_number, passwords, is_active)
            VALUES (?, ?, ?, ?, '1')
            `,
            [full_name, company_name, phone_number, passwordHash]
        )

        response.status(201).json({
            message: "تم إنشاء حساب المشرف بنجاح",
            supervisor: {
                id: result.insertId,
                full_name,
                company_name,
                phone_number,
                is_active: 1
            }
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Supervisor registration error:",
            "حدث خطأ أثناء تسجيل حساب المشرف",
            "رقم الهاتف مسجل مسبقاً"
        )
    }
})

// ==================================================
// 11. تسجيل دخول المشرف
// ==================================================

app.post("/api/supervisor/login", loginLimiter, async (request, response) => {

    try {

        // نفس تنظيف الهاتف المستعمل عند التسجيل
        const phone_number =
            typeof request.body?.phone_number === "string"
                ? request.body.phone_number.replace(/[\s-]/g, "")
                : ""

        const password =
            typeof request.body?.password === "string"
                ? request.body.password
                : ""

        const invalid = () =>
            response.status(401).json({
                message: "رقم الهاتف أو كلمة المرور غير صحيحة"
            })

        if (!phone_number || !password) {
            return invalid()
        }

        const [rows] = await db.query(
            `
            SELECT id, full_name, company_name, phone_number, passwords, is_active
            FROM supervisor
            WHERE phone_number = ?
            LIMIT 1
            `,
            [phone_number]
        )

        if (rows.length === 0) {
            return invalid()
        }

        const supervisor = rows[0]

        // التحقق من كلمة المرور أولاً حتى لا يُكشف وجود الحساب
        const passwordMatch = await bcrypt.compare(
            password,
            supervisor.passwords
        )

        if (!passwordMatch) {
            return invalid()
        }

        if (Number(supervisor.is_active) !== 1) {
            return response.status(403).json({
                message: "حسابك غير نشط، يرجى التواصل مع الإدارة"
            })
        }

        response.json({
            message: "تم تسجيل دخول المشرف بنجاح",
            token: signToken(supervisor.id, "supervisor"),
            supervisor: {
                id: supervisor.id,
                full_name: supervisor.full_name,
                company_name: supervisor.company_name,
                phone_number: supervisor.phone_number,
                role: "supervisor"
            }
        })

    } catch (error) {
        sendError(response, error, "Supervisor login error:")
    }
})

// ==================================================
// 12. تسجيل دخول السائق وتغيير كلمة المرور
// ==================================================

app.post("/api/driver/login", loginLimiter, async (request, response) => {

    try {

        const bus_number =
            typeof request.body?.bus_number === "string"
                ? request.body.bus_number.trim()
                : ""

        const phone_number =
            typeof request.body?.phone_number === "string"
                ? request.body.phone_number.replace(/[\s-]/g, "")
                : ""

        const password =
            typeof request.body?.password === "string"
                ? request.body.password
                : ""

        const invalid = () =>
            response.status(401).json({
                message: "بيانات تسجيل الدخول غير صحيحة"
            })

        if (!bus_number || !phone_number || !password) {
            return invalid()
        }

        const [rows] = await db.query(
            `
            SELECT
                d.id,
                d.full_name,
                d.phone_number,
                d.bus_number,
                d.passwords,
                d.must_change_password,
                d.is_active,
                b.id AS bus_id,
                b.is_active AS bus_is_active

            FROM driver AS d

            INNER JOIN bus AS b
                ON b.bus_number = d.bus_number
                AND b.driver_id = d.id

            WHERE d.bus_number = ?
            AND d.phone_number = ?

            LIMIT 1
            `,
            [bus_number, phone_number]
        )

        if (rows.length === 0) {
            return invalid()
        }

        const driver = rows[0]

        const passwordMatch = await bcrypt.compare(
            password,
            driver.passwords
        )

        if (!passwordMatch) {
            return invalid()
        }

        if (
            Number(driver.is_active) !== 1 ||
            Number(driver.bus_is_active) !== 1
        ) {
            return response.status(403).json({
                message: "حساب السائق أو الحافلة غير نشط"
            })
        }

        response.json({
            message: "تم تسجيل دخول السائق بنجاح",
            token: signToken(driver.id, "driver"),
            driver: {
                id: driver.id,
                full_name: driver.full_name,
                phone_number: driver.phone_number,
                bus_number: driver.bus_number,
                bus_id: driver.bus_id,
                role: "driver",
                must_change_password: Number(driver.must_change_password)
            }
        })

    } catch (error) {
        sendError(response, error, "Driver login error:")
    }
})

// تغيير كلمة مرور السائق (إلزامي بعد أول دخول)
app.post(
    "/api/driver/change-password",
    requireAuth,
    requireRole("driver"),
    loadDriver(),
    async (request, response) => {

        try {

            const current_password =
                typeof request.body?.current_password === "string"
                    ? request.body.current_password
                    : ""

            const new_password =
                typeof request.body?.new_password === "string"
                    ? request.body.new_password
                    : ""

            if (!current_password) {
                return response.status(400).json({
                    message: "كلمة المرور الحالية مطلوبة"
                })
            }

            const passwordError = validatePassword(new_password)

            if (passwordError) {
                return response.status(400).json({
                    message: passwordError
                })
            }

            if (new_password === current_password) {
                return response.status(400).json({
                    message: "كلمة المرور الجديدة يجب أن تختلف عن الحالية"
                })
            }

            const [rows] = await db.query(
                "SELECT passwords FROM driver WHERE id = ? LIMIT 1",
                [request.user.id]
            )

            const match = await bcrypt.compare(
                current_password,
                rows[0].passwords
            )

            if (!match) {
                return response.status(401).json({
                    message: "كلمة المرور الحالية غير صحيحة"
                })
            }

            const passwordHash = await bcrypt.hash(new_password, 10)

            await db.query(
                `
                UPDATE driver
                SET passwords = ?, must_change_password = '0'
                WHERE id = ?
                `,
                [passwordHash, request.user.id]
            )

            response.json({
                message: "تم تغيير كلمة المرور بنجاح",
                must_change_password: 0
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Change password error:",
                "حدث خطأ أثناء تغيير كلمة المرور"
            )
        }
    }
)

// ==================================================
// 13. إدارة السائقين بواسطة المشرف
// ==================================================

function readDriverFields(body) {

    return {
        full_name:
            typeof body?.full_name === "string"
                ? body.full_name.trim()
                : "",

        phone_number:
            typeof body?.phone_number === "string"
                ? body.phone_number.replace(/[\s-]/g, "")
                : "",

        national_id:
            typeof body?.national_id === "string"
                ? body.national_id.trim()
                : ""
    }
}

function validateDriverFields({ full_name, phone_number, national_id }) {

    if (full_name.length < 5 || full_name.length > 100) {
        return "الاسم الكامل يجب أن يكون بين 5 و100 حرف"
    }

    if (!/^\+?[0-9]{8,15}$/.test(phone_number)) {
        return "رقم الهاتف غير صالح"
    }

    if (national_id.length < 5 || national_id.length > 30) {
        return "رقم التعريف الوطني غير صالح"
    }

    return null
}

// إنشاء حساب سائق (الربط بحافلة يتم فقط عبر PATCH /buses/:id/driver)
app.post("/api/supervisor/drivers", supervisorOnly, async (request, response) => {

    try {

        const fields = readDriverFields(request.body)

        const validationError = validateDriverFields(fields)

        if (validationError) {
            return response.status(400).json({
                message: validationError
            })
        }

        const { full_name, phone_number, national_id } = fields

        const [existing] = await db.query(
            `
            SELECT id
            FROM driver
            WHERE phone_number = ? OR national_id = ?
            LIMIT 1
            `,
            [phone_number, national_id]
        )

        if (existing.length > 0) {
            return response.status(409).json({
                message: "رقم الهاتف أو رقم التعريف الوطني مسجل مسبقًا"
            })
        }

        const temporaryPassword = crypto.randomBytes(12).toString("hex")

        const passwordHash = await bcrypt.hash(temporaryPassword, 10)

        const [result] = await db.query(
            `
            INSERT INTO driver
            (
                supervisor_id,
                full_name,
                phone_number,
                national_id,
                bus_number,
                passwords,
                must_change_password,
                is_active
            )
            VALUES (?, ?, ?, ?, NULL, ?, '1', '1')
            `,
            [
                request.user.id,
                full_name,
                phone_number,
                national_id,
                passwordHash
            ]
        )

        response.status(201).json({
            message: "تم إنشاء حساب السائق بنجاح",
            driver: {
                id: result.insertId,
                supervisor_id: request.user.id,
                full_name,
                phone_number,
                national_id,
                bus_number: null,
                must_change_password: 1,
                is_active: 1
            },
            temporary_password: temporaryPassword
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Create driver error:",
            "حدث خطأ أثناء إنشاء حساب السائق",
            "رقم الهاتف أو رقم التعريف الوطني مسجل مسبقًا"
        )
    }
})

// عرض قائمة السائقين
app.get("/api/supervisor/drivers", supervisorOnly, async (request, response) => {

    try {

        const [drivers] = await db.query(
            `
            SELECT
                id, full_name, phone_number, national_id,
                bus_number, must_change_password, is_active, created_at
            FROM driver
            WHERE supervisor_id = ?
            ORDER BY created_at DESC
            `,
            [request.user.id]
        )

        response.json({
            message: "تم جلب قائمة السائقين بنجاح",
            total: drivers.length,
            drivers
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Get drivers error:",
            "حدث خطأ أثناء جلب قائمة السائقين"
        )
    }
})

// عرض تفاصيل سائق محدد
app.get("/api/supervisor/drivers/:id", supervisorOnly, async (request, response) => {

    try {

        const driverId = parseId(request.params.id)

        if (!driverId) {
            return response.status(400).json({
                message: "معرّف السائق غير صالح"
            })
        }

        const [drivers] = await db.query(
            `
            SELECT
                id, supervisor_id, full_name, phone_number, national_id,
                bus_number, must_change_password, is_active, created_at
            FROM driver
            WHERE id = ? AND supervisor_id = ?
            LIMIT 1
            `,
            [driverId, request.user.id]
        )

        if (drivers.length === 0) {
            return response.status(404).json({
                message: "السائق غير موجود أو لا يتبع هذا المشرف"
            })
        }

        response.json({
            message: "تم جلب بيانات السائق بنجاح",
            driver: drivers[0]
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Get driver details error:",
            "حدث خطأ أثناء جلب بيانات السائق"
        )
    }
})

// تعديل بيانات السائق (الاسم والهاتف والرقم الوطني فقط؛ لا يمس الربط بالحافلة)
app.put("/api/supervisor/drivers/:id", supervisorOnly, async (request, response) => {

    try {

        const driverId = parseId(request.params.id)

        if (!driverId) {
            return response.status(400).json({
                message: "معرّف السائق غير صالح"
            })
        }

        const fields = readDriverFields(request.body)

        const validationError = validateDriverFields(fields)

        if (validationError) {
            return response.status(400).json({
                message: validationError
            })
        }

        const { full_name, phone_number, national_id } = fields

        const [drivers] = await db.query(
            `
            SELECT id, bus_number
            FROM driver
            WHERE id = ? AND supervisor_id = ?
            LIMIT 1
            `,
            [driverId, request.user.id]
        )

        if (drivers.length === 0) {
            return response.status(404).json({
                message: "السائق غير موجود أو لا يتبع هذا المشرف"
            })
        }

        const [existing] = await db.query(
            `
            SELECT id
            FROM driver
            WHERE id != ?
            AND (phone_number = ? OR national_id = ?)
            LIMIT 1
            `,
            [driverId, phone_number, national_id]
        )

        if (existing.length > 0) {
            return response.status(409).json({
                message: "رقم الهاتف أو رقم التعريف الوطني مستخدم مسبقًا"
            })
        }

        await db.query(
            `
            UPDATE driver
            SET full_name = ?, phone_number = ?, national_id = ?
            WHERE id = ? AND supervisor_id = ?
            `,
            [full_name, phone_number, national_id, driverId, request.user.id]
        )

        response.json({
            message: "تم تعديل بيانات السائق بنجاح",
            driver: {
                id: driverId,
                full_name,
                phone_number,
                national_id,
                bus_number: drivers[0].bus_number
            }
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Update driver error:",
            "حدث خطأ أثناء تعديل بيانات السائق",
            "رقم الهاتف أو رقم التعريف الوطني مستخدم مسبقًا"
        )
    }
})

// تفعيل أو تعطيل حساب السائق
app.patch("/api/supervisor/drivers/:id/status", supervisorOnly, async (request, response) => {

    try {

        const driverId = parseId(request.params.id)

        if (!driverId) {
            return response.status(400).json({
                message: "معرّف السائق غير صالح"
            })
        }

        const is_active = request.body?.is_active

        if (
            is_active !== 0 &&
            is_active !== 1 &&
            is_active !== true &&
            is_active !== false
        ) {
            return response.status(400).json({
                message: "يجب تحديد حالة الحساب: 1 للتفعيل أو 0 للتعطيل"
            })
        }

        const activeValue = is_active === true || is_active === 1 ? 1 : 0

        await withTransaction(async (connection) => {

            const [drivers] = await connection.query(
                `
                SELECT id
                FROM driver
                WHERE id = ? AND supervisor_id = ?
                LIMIT 1
                FOR UPDATE
                `,
                [driverId, request.user.id]
            )

            if (drivers.length === 0) {
                throw new HttpError(
                    404,
                    "السائق غير موجود أو لا يتبع هذا المشرف"
                )
            }

            if (activeValue === 0) {

                // إغلاق الحضور والرحلة المفتوحين وفك الحافلة
                await closeOpenShift(connection, driverId)

                await connection.query(
                    `
                    UPDATE bus
                    SET driver_id = NULL
                    WHERE driver_id = ? AND supervisor_id = ?
                    `,
                    [driverId, request.user.id]
                )

                await connection.query(
                    `
                    UPDATE driver
                    SET bus_number = NULL
                    WHERE id = ? AND supervisor_id = ?
                    `,
                    [driverId, request.user.id]
                )
            }

            await connection.query(
                `
                UPDATE driver
                SET is_active = ?
                WHERE id = ? AND supervisor_id = ?
                `,
                [activeValue, driverId, request.user.id]
            )
        })

        response.json({
            message: activeValue === 1
                ? "تم تفعيل حساب السائق بنجاح"
                : "تم تعطيل حساب السائق وفك ارتباطه بالحافلة وإغلاق دوامه المفتوح",
            driver: {
                id: driverId,
                is_active: activeValue
            }
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Change driver status error:",
            "حدث خطأ أثناء تغيير حالة حساب السائق"
        )
    }
})

// إعادة تعيين كلمة مرور سائق (كلمة مؤقتة جديدة)
app.post("/api/supervisor/drivers/:id/reset-password", supervisorOnly, async (request, response) => {

    try {

        const driverId = parseId(request.params.id)

        if (!driverId) {
            return response.status(400).json({
                message: "معرّف السائق غير صالح"
            })
        }

        const [drivers] = await db.query(
            `
            SELECT id
            FROM driver
            WHERE id = ? AND supervisor_id = ?
            LIMIT 1
            `,
            [driverId, request.user.id]
        )

        if (drivers.length === 0) {
            return response.status(404).json({
                message: "السائق غير موجود أو لا يتبع هذا المشرف"
            })
        }

        const temporaryPassword = crypto.randomBytes(12).toString("hex")

        const passwordHash = await bcrypt.hash(temporaryPassword, 10)

        await db.query(
            `
            UPDATE driver
            SET passwords = ?, must_change_password = '1'
            WHERE id = ? AND supervisor_id = ?
            `,
            [passwordHash, driverId, request.user.id]
        )

        response.json({
            message: "تمت إعادة تعيين كلمة المرور بنجاح",
            driver_id: driverId,
            temporary_password: temporaryPassword
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Reset driver password error:",
            "حدث خطأ أثناء إعادة تعيين كلمة المرور"
        )
    }
})

// ==================================================
// 14. إدارة الحافلات بواسطة المشرف
// ==================================================

// عرض قائمة الحافلات
app.get("/api/supervisor/buses", supervisorOnly, async (request, response) => {

    try {

        const [buses] = await db.query(
            `
            SELECT
                b.id,
                b.bus_number,
                b.capacity,
                b.driver_id,
                d.full_name AS driver_name,
                b.line_region,
                b.route_number,
                b.start_point,
                b.end_point,
                b.is_active
            FROM bus AS b
            LEFT JOIN driver AS d
                ON d.id = b.driver_id
            WHERE b.supervisor_id = ?
            ORDER BY b.id DESC
            `,
            [request.user.id]
        )

        response.json({
            message: "تم جلب قائمة الحافلات بنجاح",
            total: buses.length,
            buses
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Get buses error:",
            "حدث خطأ أثناء جلب قائمة الحافلات"
        )
    }
})

// الحافلات التي في رحلة الآن (أساس الموقع التقديري على الخريطة)
app.get("/api/supervisor/buses/live", supervisorOnly, async (request, response) => {

    try {

        const [rows] = await db.query(
            `
            SELECT
                t.id AS trip_id,
                t.bus_id,
                bu.bus_number,
                t.driver_id,
                d.full_name AS driver_name,
                t.line_region,
                t.route_number,
                t.start_station_id,
                t.start_latitude,
                t.start_longitude,
                t.started_at,
                TRUNC(EXTRACT(EPOCH FROM (NOW() - t.started_at)) / 60)::int AS elapsed_minutes,
                bl.latitude AS last_latitude,
                bl.longitude AS last_longitude,
                bl.speed_mps AS last_speed_mps,
                bl.recorded_at AS last_location_at,
                TRUNC(EXTRACT(EPOCH FROM (NOW() - bl.recorded_at)))::int AS last_location_age_seconds
            FROM trips AS t
            INNER JOIN bus AS bu ON bu.id = t.bus_id
            INNER JOIN driver AS d ON d.id = t.driver_id
            LEFT JOIN bus_locations AS bl
                ON bl.id = (
                    SELECT MAX(id) FROM bus_locations WHERE trip_id = t.id
                )
            WHERE t.supervisor_id = ?
            AND t.status = 'in_progress'
            ORDER BY t.started_at DESC
            `,
            [request.user.id]
        )

        response.json({
            message: "تم جلب الحافلات الجارية بنجاح",
            total: rows.length,
            trips: rows
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Live buses error:",
            "حدث خطأ أثناء جلب الحافلات الجارية"
        )
    }
})

// إضافة حافلة جديدة
app.post("/api/supervisor/buses", supervisorOnly, async (request, response) => {

    try {

        const bus_number =
            typeof request.body?.bus_number === "string"
                ? request.body.bus_number.trim()
                : ""

        const capacity = request.body?.capacity

        if (bus_number.length === 0 || bus_number.length > 20) {
            return response.status(400).json({
                message: "رقم الحافلة مطلوب ويجب ألا يتجاوز 20 حرفًا"
            })
        }

        if (!Number.isInteger(capacity) || capacity <= 0) {
            return response.status(400).json({
                message: "سعة الحافلة يجب أن تكون عددًا صحيحًا موجبًا"
            })
        }

        const [existing] = await db.query(
            "SELECT id FROM bus WHERE bus_number = ? LIMIT 1",
            [bus_number]
        )

        if (existing.length > 0) {
            return response.status(409).json({
                message: "رقم الحافلة مسجل مسبقًا"
            })
        }

        const [result] = await db.query(
            `
            INSERT INTO bus
            (
                bus_number, capacity, driver_id, supervisor_id,
                line_region, route_number, is_active
            )
            VALUES (?, ?, NULL, ?, NULL, NULL, '1')
            `,
            [bus_number, capacity, request.user.id]
        )

        response.status(201).json({
            message: "تمت إضافة الحافلة بنجاح",
            bus: {
                id: result.insertId,
                bus_number,
                capacity,
                driver_id: null,
                supervisor_id: request.user.id,
                line_region: null,
                route_number: null,
                is_active: 1
            }
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Add bus error:",
            "حدث خطأ أثناء إضافة الحافلة",
            "رقم الحافلة مسجل مسبقًا"
        )
    }
})

// تعديل رقم الحافلة وسعتها
app.put("/api/supervisor/buses/:id", supervisorOnly, async (request, response) => {

    try {

        const busId = parseId(request.params.id)

        if (!busId) {
            return response.status(400).json({
                message: "معرّف الحافلة غير صالح"
            })
        }

        const bus_number =
            typeof request.body?.bus_number === "string"
                ? request.body.bus_number.trim()
                : ""

        const capacity = request.body?.capacity

        if (bus_number.length === 0 || bus_number.length > 20) {
            return response.status(400).json({
                message: "رقم الحافلة مطلوب ويجب ألا يتجاوز 20 حرفًا"
            })
        }

        if (!Number.isInteger(capacity) || capacity <= 0) {
            return response.status(400).json({
                message: "سعة الحافلة يجب أن تكون عددًا صحيحًا موجبًا"
            })
        }

        await withTransaction(async (connection) => {

            const [buses] = await connection.query(
                `
                SELECT id, bus_number, driver_id
                FROM bus
                WHERE id = ? AND supervisor_id = ?
                LIMIT 1
                FOR UPDATE
                `,
                [busId, request.user.id]
            )

            if (buses.length === 0) {
                throw new HttpError(
                    404,
                    "الحافلة غير موجودة أو لا تتبع هذا المشرف"
                )
            }

            const bus = buses[0]

            if (bus.bus_number !== bus_number) {

                const [existing] = await connection.query(
                    "SELECT id FROM bus WHERE bus_number = ? AND id != ? LIMIT 1",
                    [bus_number, busId]
                )

                if (existing.length > 0) {
                    throw new HttpError(409, "رقم الحافلة مسجل مسبقًا")
                }
            }

            await connection.query(
                `
                UPDATE bus
                SET bus_number = ?, capacity = ?
                WHERE id = ? AND supervisor_id = ?
                `,
                [bus_number, capacity, busId, request.user.id]
            )

            // الربط مخزّن في الجدولين، فيجب تحديث السائق أيضًا
            if (bus.driver_id !== null && bus.bus_number !== bus_number) {

                await connection.query(
                    `
                    UPDATE driver
                    SET bus_number = ?
                    WHERE id = ? AND supervisor_id = ?
                    `,
                    [bus_number, bus.driver_id, request.user.id]
                )
            }
        })

        response.json({
            message: "تم تعديل بيانات الحافلة بنجاح",
            bus: { id: busId, bus_number, capacity }
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Update bus error:",
            "حدث خطأ أثناء تعديل الحافلة",
            "رقم الحافلة مسجل مسبقًا"
        )
    }
})

// تفعيل أو تعطيل حافلة
app.patch("/api/supervisor/buses/:id/status", supervisorOnly, async (request, response) => {

    try {

        const busId = parseId(request.params.id)

        if (!busId) {
            return response.status(400).json({
                message: "معرّف الحافلة غير صالح"
            })
        }

        const is_active = request.body?.is_active

        if (
            is_active !== 0 &&
            is_active !== 1 &&
            is_active !== true &&
            is_active !== false
        ) {
            return response.status(400).json({
                message: "يجب تحديد حالة الحافلة: 1 للتفعيل أو 0 للتعطيل"
            })
        }

        const activeValue = is_active === true || is_active === 1 ? 1 : 0

        await withTransaction(async (connection) => {

            const [buses] = await connection.query(
                `
                SELECT id, driver_id
                FROM bus
                WHERE id = ? AND supervisor_id = ?
                LIMIT 1
                FOR UPDATE
                `,
                [busId, request.user.id]
            )

            if (buses.length === 0) {
                throw new HttpError(
                    404,
                    "الحافلة غير موجودة أو لا تتبع هذا المشرف"
                )
            }

            if (activeValue === 0 && buses[0].driver_id !== null) {
                await closeOpenShift(connection, buses[0].driver_id)
            }

            await connection.query(
                `
                UPDATE bus
                SET is_active = ?
                WHERE id = ? AND supervisor_id = ?
                `,
                [activeValue, busId, request.user.id]
            )
        })

        response.json({
            message: activeValue === 1
                ? "تم تفعيل الحافلة بنجاح"
                : "تم تعطيل الحافلة بنجاح",
            bus: { id: busId, is_active: activeValue }
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Change bus status error:",
            "حدث خطأ أثناء تغيير حالة الحافلة"
        )
    }
})

// ربط حافلة بسائق
app.patch("/api/supervisor/buses/:id/driver", supervisorOnly, async (request, response) => {

    const busId = parseId(request.params.id)
    const driverId = parseId(request.body?.driver_id)

    if (!busId) {
        return response.status(400).json({
            message: "معرّف الحافلة غير صالح"
        })
    }

    if (!driverId) {
        return response.status(400).json({
            message: "معرّف السائق غير صالح"
        })
    }

    try {

        const assignment = await withTransaction(async (connection) => {

            const [buses] = await connection.query(
                `
                SELECT id, bus_number, driver_id
                FROM bus
                WHERE id = ? AND supervisor_id = ?
                LIMIT 1
                FOR UPDATE
                `,
                [busId, request.user.id]
            )

            if (buses.length === 0) {
                throw new HttpError(
                    404,
                    "الحافلة غير موجودة أو لا تتبع هذا المشرف"
                )
            }

            const bus = buses[0]

            const [drivers] = await connection.query(
                `
                SELECT id, full_name, bus_number, is_active
                FROM driver
                WHERE id = ? AND supervisor_id = ?
                LIMIT 1
                FOR UPDATE
                `,
                [driverId, request.user.id]
            )

            if (drivers.length === 0) {
                throw new HttpError(
                    404,
                    "السائق غير موجود أو لا يتبع هذا المشرف"
                )
            }

            const driver = drivers[0]

            if (Number(driver.is_active) !== 1) {
                throw new HttpError(
                    400,
                    "لا يمكن ربط حافلة بسائق حسابه غير نشط"
                )
            }

            // السائق السابق لهذه الحافلة: فك الربط وإغلاق دوامه
            if (bus.driver_id !== null && bus.driver_id !== driverId) {

                await closeOpenShift(connection, bus.driver_id)

                await connection.query(
                    `
                    UPDATE driver
                    SET bus_number = NULL
                    WHERE id = ? AND supervisor_id = ? AND bus_number = ?
                    `,
                    [bus.driver_id, request.user.id, bus.bus_number]
                )
            }

            // الحافلة السابقة للسائق المختار: فك الربط وإغلاق دوامه
            if (
                driver.bus_number !== null &&
                driver.bus_number !== bus.bus_number
            ) {

                await closeOpenShift(connection, driverId)

                await connection.query(
                    `
                    UPDATE bus
                    SET driver_id = NULL
                    WHERE bus_number = ? AND supervisor_id = ? AND driver_id = ?
                    `,
                    [driver.bus_number, request.user.id, driverId]
                )
            }

            // التأكد من عدم ارتباط السائق بحافلة أخرى
            await connection.query(
                `
                UPDATE bus
                SET driver_id = NULL
                WHERE driver_id = ? AND supervisor_id = ? AND id != ?
                `,
                [driverId, request.user.id, busId]
            )

            await connection.query(
                `
                UPDATE bus
                SET driver_id = ?
                WHERE id = ? AND supervisor_id = ?
                `,
                [driverId, busId, request.user.id]
            )

            await connection.query(
                `
                UPDATE driver
                SET bus_number = ?
                WHERE id = ? AND supervisor_id = ?
                `,
                [bus.bus_number, driverId, request.user.id]
            )

            return {
                bus_id: busId,
                bus_number: bus.bus_number,
                driver_id: driverId,
                driver_name: driver.full_name
            }
        })

        response.json({
            message: "تم ربط الحافلة بالسائق بنجاح",
            assignment
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Assign bus to driver error:",
            "حدث خطأ أثناء ربط الحافلة بالسائق",
            "هذا السائق أو رقم الحافلة مرتبط مسبقًا"
        )
    }
})

// فك ارتباط الحافلة بسائقها
app.delete("/api/supervisor/buses/:id/driver", supervisorOnly, async (request, response) => {

    try {

        const busId = parseId(request.params.id)

        if (!busId) {
            return response.status(400).json({
                message: "معرّف الحافلة غير صالح"
            })
        }

        await withTransaction(async (connection) => {

            const [buses] = await connection.query(
                `
                SELECT id, bus_number, driver_id
                FROM bus
                WHERE id = ? AND supervisor_id = ?
                LIMIT 1
                FOR UPDATE
                `,
                [busId, request.user.id]
            )

            if (buses.length === 0) {
                throw new HttpError(
                    404,
                    "الحافلة غير موجودة أو لا تتبع هذا المشرف"
                )
            }

            const bus = buses[0]

            if (bus.driver_id === null) {
                throw new HttpError(409, "لا يوجد سائق مرتبط بهذه الحافلة")
            }

            await closeOpenShift(connection, bus.driver_id)

            await connection.query(
                `
                UPDATE driver
                SET bus_number = NULL
                WHERE id = ? AND supervisor_id = ?
                `,
                [bus.driver_id, request.user.id]
            )

            await connection.query(
                `
                UPDATE bus
                SET driver_id = NULL
                WHERE id = ? AND supervisor_id = ?
                `,
                [busId, request.user.id]
            )
        })

        response.json({
            message: "تم فك ارتباط الحافلة بالسائق بنجاح"
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Unassign driver error:",
            "حدث خطأ أثناء فك الارتباط"
        )
    }
})

// ربط حافلة بخط نقل
app.patch("/api/supervisor/buses/:id/line", supervisorOnly, async (request, response) => {

    try {

        const busId = parseId(request.params.id)

        const line_region =
            typeof request.body?.line_region === "string"
                ? request.body.line_region.trim()
                : ""

        const route_number = Number(request.body?.route_number)

        const start_point =
            typeof request.body?.start_point === "string"
                ? request.body.start_point.trim()
                : ""

        const end_point =
            typeof request.body?.end_point === "string" &&
            request.body.end_point.trim() !== ""
                ? request.body.end_point.trim()
                : null

        if (!busId) {
            return response.status(400).json({
                message: "معرّف الحافلة غير صالح"
            })
        }

        if (!line_region || line_region.length > 150) {
            return response.status(400).json({
                message: "يجب تحديد منطقة خط النقل"
            })
        }

        if (!Number.isInteger(route_number) || route_number <= 0) {
            return response.status(400).json({
                message: "رقم الخط غير صالح"
            })
        }

        if (!start_point || start_point.length > 150) {
            return response.status(400).json({
                message: "يجب تحديد نقطة الانطلاق"
            })
        }

        if (end_point !== null && end_point.length > 150) {
            return response.status(400).json({
                message: "نقطة الوصول غير صالحة"
            })
        }

        const [buses] = await db.query(
            `
            SELECT id, bus_number
            FROM bus
            WHERE id = ? AND supervisor_id = ?
            LIMIT 1
            `,
            [busId, request.user.id]
        )

        if (buses.length === 0) {
            return response.status(404).json({
                message: "الحافلة غير موجودة أو لا تتبع هذا المشرف"
            })
        }

        const [startPoints] = await db.query(
            `
            SELECT id
            FROM bus_network_data__1_
            WHERE region = ?
            AND route_number = ?
            AND TRIM(start_point) = ?
            LIMIT 1
            `,
            [line_region, route_number, start_point]
        )

        if (startPoints.length === 0) {
            return response.status(400).json({
                message: "نقطة الانطلاق غير موجودة في هذا الخط"
            })
        }

        if (end_point !== null) {

            const [endPoints] = await db.query(
                `
                SELECT id
                FROM bus_network_data__1_
                WHERE region = ?
                AND route_number = ?
                AND TRIM(end_point) = ?
                LIMIT 1
                `,
                [line_region, route_number, end_point]
            )

            if (endPoints.length === 0) {
                return response.status(400).json({
                    message: "نقطة الوصول غير موجودة في هذا الخط"
                })
            }
        }

        await db.query(
            `
            UPDATE bus
            SET
                line_region = ?,
                route_number = ?,
                start_point = ?,
                end_point = ?
            WHERE id = ? AND supervisor_id = ?
            `,
            [
                line_region,
                route_number,
                start_point,
                end_point,
                busId,
                request.user.id
            ]
        )

        response.json({
            message: "تم ربط الحافلة بخط النقل بنجاح",
            assignment: {
                bus_id: busId,
                bus_number: buses[0].bus_number,
                line_region,
                route_number,
                start_point,
                end_point
            }
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Assign bus to line error:",
            "حدث خطأ أثناء ربط الحافلة بخط النقل"
        )
    }
})

// ==================================================
// 15. الحضور والانصراف (السائق)
//     الحضور = بداية الدوام فقط، والرحلات تُدار بمسارات منفصلة
// ==================================================

// بداية العمل
app.post(
    "/api/driver/check-in",
    requireAuth,
    requireRole("driver"),
    loadDriver({ requirePasswordChanged: true }),
    async (request, response) => {

        const coords = parseCoordinates(request.body)

        if (!coords) {
            return response.status(400).json({
                message: "إحداثيات الموقع غير صالحة"
            })
        }

        const driver = request.driver

        if (!driver.bus_id) {
            return response.status(404).json({
                message: "لم يتم العثور على الحافلة المرتبطة بالسائق"
            })
        }

        if (Number(driver.bus_is_active) !== 1) {
            return response.status(403).json({
                message: "الحافلة غير نشطة"
            })
        }

        try {

            const attendanceId = await withTransaction(async (connection) => {

                // قفل صف السائق لمنع تسجيلين متزامنين
                await connection.query(
                    "SELECT id FROM driver WHERE id = ? FOR UPDATE",
                    [driver.driver_id]
                )

                const [open] = await connection.query(
                    `
                    SELECT id
                    FROM driver_attendance
                    WHERE driver_id = ? AND check_out_at IS NULL
                    LIMIT 1
                    `,
                    [driver.driver_id]
                )

                if (open.length > 0) {
                    throw new HttpError(
                        409,
                        "لقد سجلت بداية العمل من قبل، يجب تسجيل نهاية العمل أولاً"
                    )
                }

                const [result] = await connection.query(
                    `
                    INSERT INTO driver_attendance
                    (
                        driver_id, supervisor_id, work_date,
                        check_in_at, check_in_latitude, check_in_longitude
                    )
                    VALUES (?, ?, CURRENT_DATE, NOW(), ?, ?)
                    `,
                    [
                        driver.driver_id,
                        driver.supervisor_id,
                        coords.latitude,
                        coords.longitude
                    ]
                )

                return result.insertId
            })

            response.status(201).json({
                message: "تم تسجيل بداية العمل بنجاح",
                attendance_id: attendanceId,
                status: "checked_in"
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Driver check-in error:",
                "حدث خطأ أثناء تسجيل بداية العمل",
                "لديك تسجيل بداية عمل مفتوح بالفعل"
            )
        }
    }
)

// نهاية العمل: تغلق الحضور، وتنهي الرحلة الجارية إن وُجدت
app.post(
    "/api/driver/check-out",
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

        const driverId = request.driver.driver_id

        try {

            const result = await withTransaction(async (connection) => {

                const [attendance] = await connection.query(
                    `
                    SELECT id
                    FROM driver_attendance
                    WHERE driver_id = ? AND check_out_at IS NULL
                    ORDER BY check_in_at DESC
                    LIMIT 1
                    FOR UPDATE
                    `,
                    [driverId]
                )

                if (attendance.length === 0) {
                    throw new HttpError(404, "لا يوجد تسجيل بداية عمل مفتوح")
                }

                const [trips] = await connection.query(
                    `
                    SELECT id
                    FROM trips
                    WHERE driver_id = ? AND status = 'in_progress'
                    ORDER BY started_at DESC
                    LIMIT 1
                    FOR UPDATE
                    `,
                    [driverId]
                )

                let closedTripId = null

                if (trips.length > 0) {

                    closedTripId = trips[0].id

                    await connection.query(
                        `
                        UPDATE trips
                        SET
                            ended_at = NOW(),
                            end_latitude = ?,
                            end_longitude = ?,
                            status = 'completed'
                        WHERE id = ?
                        `,
                        [coords.latitude, coords.longitude, closedTripId]
                    )
                }

                await connection.query(
                    `
                    UPDATE driver_attendance
                    SET
                        check_out_at = NOW(),
                        check_out_latitude = ?,
                        check_out_longitude = ?
                    WHERE id = ?
                    `,
                    [coords.latitude, coords.longitude, attendance[0].id]
                )

                return {
                    attendance_id: attendance[0].id,
                    closed_trip_id: closedTripId
                }
            })

            response.json({
                message: "تم تسجيل نهاية العمل بنجاح",
                attendance_id: result.attendance_id,
                closed_trip_id: result.closed_trip_id,
                status: "checked_out"
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Driver check-out error:",
                "حدث خطأ أثناء تسجيل نهاية العمل"
            )
        }
    }
)

// ==================================================
// 16. الرحلات (السائق): كل رحلة = مشوار واحد بين محطتين
// ==================================================

// بداية رحلة (انطلاق)
app.post(
    "/api/driver/trips/start",
    requireAuth,
    requireRole("driver"),
    loadDriver({ requirePasswordChanged: true }),
    async (request, response) => {

        const coords = parseCoordinates(request.body)

        if (!coords) {
            return response.status(400).json({
                message: "إحداثيات الموقع غير صالحة"
            })
        }

        const startStationId = parseOptionalId(request.body?.start_station_id)

        if (startStationId === undefined) {
            return response.status(400).json({
                message: "معرّف محطة الانطلاق غير صالح"
            })
        }

        const driver = request.driver

        if (!driver.bus_id) {
            return response.status(404).json({
                message: "لم يتم العثور على الحافلة المرتبطة بالسائق"
            })
        }

        if (Number(driver.bus_is_active) !== 1) {
            return response.status(403).json({
                message: "الحافلة غير نشطة"
            })
        }

        try {

            const tripId = await withTransaction(async (connection) => {

                await connection.query(
                    "SELECT id FROM driver WHERE id = ? FOR UPDATE",
                    [driver.driver_id]
                )

                const [attendance] = await connection.query(
                    `
                    SELECT id
                    FROM driver_attendance
                    WHERE driver_id = ? AND check_out_at IS NULL
                    LIMIT 1
                    `,
                    [driver.driver_id]
                )

                if (attendance.length === 0) {
                    throw new HttpError(
                        409,
                        "يجب تسجيل بداية العمل قبل بدء رحلة"
                    )
                }

                const [active] = await connection.query(
                    `
                    SELECT id
                    FROM trips
                    WHERE driver_id = ? AND status = 'in_progress'
                    LIMIT 1
                    `,
                    [driver.driver_id]
                )

                if (active.length > 0) {
                    throw new HttpError(409, "لديك رحلة نشطة بالفعل")
                }

                if (startStationId !== null) {

                    const [stations] = await connection.query(
                        "SELECT id FROM bus_network_data__1_ WHERE id = ? LIMIT 1",
                        [startStationId]
                    )

                    if (stations.length === 0) {
                        throw new HttpError(400, "محطة الانطلاق غير موجودة")
                    }
                }

                const [result] = await connection.query(
                    `
                    INSERT INTO trips
                    (
                        driver_id, bus_id, supervisor_id,
                        line_region, route_number,
                        start_station_id, end_station_id,
                        start_latitude, start_longitude,
                        started_at, status
                    )
                    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NOW(), 'in_progress')
                    `,
                    [
                        driver.driver_id,
                        driver.bus_id,
                        driver.supervisor_id,
                        driver.line_region || null,
                        driver.route_number || null,
                        startStationId,
                        coords.latitude,
                        coords.longitude
                    ]
                )

                return result.insertId
            })

            // حساب الأوقات المتوقعة للمحطات في الخلفية
            tracking
                .initTripEstimates({
                    id: tripId,
                    line_region: driver.line_region,
                    route_number: driver.route_number,
                    start_station_id: startStationId,
                    start_latitude: coords.latitude,
                    start_longitude: coords.longitude
                })
                .catch((error) =>
                    console.error("Trip estimates error:", error)
                )

            response.status(201).json({
                message: "تم تسجيل الانطلاق وبدء الرحلة بنجاح",
                trip_id: tripId,
                status: "in_progress"
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Trip start error:",
                "حدث خطأ أثناء بدء الرحلة"
            )
        }
    }
)

// نهاية رحلة (وصول)
app.post(
    "/api/driver/trips/:id/end",
    requireAuth,
    requireRole("driver"),
    loadDriver(),
    async (request, response) => {

        const tripId = parseId(request.params.id)

        if (!tripId) {
            return response.status(400).json({
                message: "معرّف الرحلة غير صالح"
            })
        }

        const coords = parseCoordinates(request.body)

        if (!coords) {
            return response.status(400).json({
                message: "إحداثيات الموقع غير صالحة"
            })
        }

        const endStationId = parseOptionalId(request.body?.end_station_id)

        if (endStationId === undefined) {
            return response.status(400).json({
                message: "معرّف محطة الوصول غير صالح"
            })
        }

        try {

            const result = await withTransaction(async (connection) => {

                const [trips] = await connection.query(
                    `
                    SELECT
                        id,
                        TRUNC(EXTRACT(EPOCH FROM (NOW() - started_at)) / 60)::int AS duration_minutes
                    FROM trips
                    WHERE id = ? AND driver_id = ? AND status = 'in_progress'
                    LIMIT 1
                    FOR UPDATE
                    `,
                    [tripId, request.driver.driver_id]
                )

                if (trips.length === 0) {
                    throw new HttpError(404, "الرحلة غير موجودة أو ليست جارية")
                }

                if (endStationId !== null) {

                    const [stations] = await connection.query(
                        "SELECT id FROM bus_network_data__1_ WHERE id = ? LIMIT 1",
                        [endStationId]
                    )

                    if (stations.length === 0) {
                        throw new HttpError(400, "محطة الوصول غير موجودة")
                    }
                }

                await connection.query(
                    `
                    UPDATE trips
                    SET
                        ended_at = NOW(),
                        end_latitude = ?,
                        end_longitude = ?,
                        end_station_id = ?,
                        status = 'completed'
                    WHERE id = ?
                    `,
                    [coords.latitude, coords.longitude, endStationId, tripId]
                )

                return trips[0].duration_minutes
            })

            response.json({
                message: "تم تسجيل الوصول وإنهاء الرحلة بنجاح",
                trip_id: tripId,
                duration_minutes: result,
                status: "completed"
            })

        } catch (error) {
            sendError(
                response,
                error,
                "Trip end error:",
                "حدث خطأ أثناء إنهاء الرحلة"
            )
        }
    }
)

// حالة السائق الآن (للتطبيق)
app.get(
    "/api/driver/status",
    requireAuth,
    requireRole("driver"),
    loadDriver(),
    async (request, response) => {

        try {

            const driverId = request.driver.driver_id

            const [attendance] = await db.query(
                `
                SELECT id, check_in_at
                FROM driver_attendance
                WHERE driver_id = ? AND check_out_at IS NULL
                LIMIT 1
                `,
                [driverId]
            )

            const [current] = await db.query(
                `
                SELECT id, started_at, start_latitude, start_longitude, start_station_id
                FROM trips
                WHERE driver_id = ? AND status = 'in_progress'
                LIMIT 1
                `,
                [driverId]
            )

            const [today] = await db.query(
                `
                SELECT COUNT(*) AS completed_trips
                FROM trips
                WHERE driver_id = ?
                AND status = 'completed'
                AND DATE(started_at) = CURRENT_DATE
                `,
                [driverId]
            )

            const completed = Number(today[0].completed_trips)

            response.json({
                on_duty: attendance.length > 0,
                attendance: attendance[0] || null,
                current_trip: current[0] || null,
                completed_trips_today: completed,
                cycles_today: Math.floor(completed / 2)
            })

        } catch (error) {
            sendError(response, error, "Driver status error:")
        }
    }
)

// ==================================================
// 17. سجلات الحضور والرحلات (المشرف)
// ==================================================

// سجل الحضور والانصراف مع البحث
app.get("/api/supervisor/attendance", supervisorOnly, async (request, response) => {

    try {

        const driverIdInput = request.query.driver_id
        const dateInput = request.query.date

        const conditions = ["a.supervisor_id = ?"]
        const params = [request.user.id]

        if (driverIdInput !== undefined && driverIdInput !== "") {

            const driverId = parseId(driverIdInput)

            if (!driverId) {
                return response.status(400).json({
                    message: "معرّف السائق غير صالح"
                })
            }

            conditions.push("a.driver_id = ?")
            params.push(driverId)
        }

        if (dateInput !== undefined && dateInput !== "") {

            if (!isValidDateString(dateInput)) {
                return response.status(400).json({
                    message: "التاريخ غير صالح، استعملي الصيغة YYYY-MM-DD"
                })
            }

            conditions.push("a.work_date = ?")
            params.push(dateInput)
        }

        const [attendance] = await db.query(
            `
            SELECT
                a.id,
                a.driver_id,
                d.full_name AS driver_name,
                d.phone_number,
                d.bus_number,
                a.work_date,
                a.check_in_at,
                a.check_out_at,
                a.check_in_latitude,
                a.check_in_longitude,
                a.check_out_latitude,
                a.check_out_longitude
            FROM driver_attendance AS a
            INNER JOIN driver AS d
                ON d.id = a.driver_id
            WHERE ${conditions.join(" AND ")}
            ORDER BY a.work_date DESC, a.id DESC
            `,
            params
        )

        response.status(200).json({
            message: "تم جلب سجلات الحضور والانصراف بنجاح",
            total: attendance.length,
            attendance
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Supervisor attendance error:",
            "حدث خطأ أثناء جلب سجلات الحضور والانصراف"
        )
    }
})

// حالة الدوام اليوم: الحاضرون الآن، المنصرفون، الغائبون
app.get("/api/supervisor/attendance/today", supervisorOnly, async (request, response) => {

    try {

        const [onDuty] = await db.query(
            `
            SELECT
                a.id, a.driver_id, d.full_name AS driver_name,
                d.bus_number, a.check_in_at
            FROM driver_attendance AS a
            INNER JOIN driver AS d ON d.id = a.driver_id
            WHERE a.supervisor_id = ? AND a.check_out_at IS NULL
            ORDER BY a.check_in_at
            `,
            [request.user.id]
        )

        const [finished] = await db.query(
            `
            SELECT
                a.id, a.driver_id, d.full_name AS driver_name,
                d.bus_number, a.check_in_at, a.check_out_at
            FROM driver_attendance AS a
            INNER JOIN driver AS d ON d.id = a.driver_id
            WHERE a.supervisor_id = ?
            AND a.work_date = CURRENT_DATE
            AND a.check_out_at IS NOT NULL
            ORDER BY a.check_out_at DESC
            `,
            [request.user.id]
        )

        const [absent] = await db.query(
            `
            SELECT d.id AS driver_id, d.full_name AS driver_name,
                   d.phone_number, d.bus_number
            FROM driver AS d
            WHERE d.supervisor_id = ?
            AND d.is_active = '1'
            AND NOT EXISTS (
                SELECT 1
                FROM driver_attendance AS a
                WHERE a.driver_id = d.id
                AND (a.work_date = CURRENT_DATE OR a.check_out_at IS NULL)
            )
            ORDER BY d.full_name
            `,
            [request.user.id]
        )

        response.json({
            message: "تم جلب حالة الدوام بنجاح",
            on_duty: onDuty,
            checked_out: finished,
            absent
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Attendance today error:",
            "حدث خطأ أثناء جلب حالة الدوام"
        )
    }
})

// سجل الرحلات
app.get("/api/supervisor/trips", supervisorOnly, async (request, response) => {

    try {

        const { driver_id, date, status } = request.query

        const conditions = ["t.supervisor_id = ?"]
        const params = [request.user.id]

        if (driver_id !== undefined && driver_id !== "") {

            const driverId = parseId(driver_id)

            if (!driverId) {
                return response.status(400).json({
                    message: "معرّف السائق غير صالح"
                })
            }

            conditions.push("t.driver_id = ?")
            params.push(driverId)
        }

        if (date !== undefined && date !== "") {

            if (!isValidDateString(date)) {
                return response.status(400).json({
                    message: "التاريخ غير صالح، استعملي الصيغة YYYY-MM-DD"
                })
            }

            conditions.push("DATE(t.started_at) = ?")
            params.push(date)
        }

        if (status !== undefined && status !== "") {

            if (status !== "in_progress" && status !== "completed") {
                return response.status(400).json({
                    message: "الحالة يجب أن تكون in_progress أو completed"
                })
            }

            conditions.push("t.status = ?")
            params.push(status)
        }

        const limit = Math.min(
            parseId(request.query.limit) || 200,
            500
        )

        const [trips] = await db.query(
            `
            SELECT
                t.id,
                t.driver_id,
                d.full_name AS driver_name,
                t.bus_id,
                bu.bus_number,
                t.line_region,
                t.route_number,
                t.start_station_id,
                t.end_station_id,
                t.start_latitude,
                t.start_longitude,
                t.end_latitude,
                t.end_longitude,
                t.started_at,
                t.ended_at,
                t.status,
                TRUNC(EXTRACT(EPOCH FROM (COALESCE(t.ended_at, NOW()) - t.started_at)) / 60)::int AS duration_minutes
            FROM trips AS t
            INNER JOIN driver AS d ON d.id = t.driver_id
            INNER JOIN bus AS bu ON bu.id = t.bus_id
            WHERE ${conditions.join(" AND ")}
            ORDER BY t.started_at DESC
            LIMIT ${limit}
            `,
            params
        )

        response.json({
            message: "تم جلب سجل الرحلات بنجاح",
            total: trips.length,
            trips
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Supervisor trips error:",
            "حدث خطأ أثناء جلب سجل الرحلات"
        )
    }
})

// ملخص الرحلات والدورات لكل سائق في يوم محدد (الافتراضي اليوم)
app.get("/api/supervisor/trips/summary", supervisorOnly, async (request, response) => {

    try {

        const date = request.query.date

        if (date !== undefined && date !== "" && !isValidDateString(date)) {
            return response.status(400).json({
                message: "التاريخ غير صالح، استعملي الصيغة YYYY-MM-DD"
            })
        }

        const [rows] = await db.query(
            `
            SELECT
                t.driver_id,
                d.full_name AS driver_name,
                COUNT(*) AS completed_trips,
                SUM(TRUNC(EXTRACT(EPOCH FROM (t.ended_at - t.started_at)) / 60)::int) AS total_minutes
            FROM trips AS t
            INNER JOIN driver AS d ON d.id = t.driver_id
            WHERE t.supervisor_id = ?
            AND t.status = 'completed'
            AND DATE(t.started_at) = COALESCE(?::date, CURRENT_DATE)
            GROUP BY t.driver_id, d.full_name
            ORDER BY d.full_name
            `,
            [request.user.id, date ? date : null]
        )

        const summary = rows.map((row) => ({
            driver_id: row.driver_id,
            driver_name: row.driver_name,
            completed_trips: Number(row.completed_trips),
            // الدورة = رحلتان متتاليتان بالاتجاهين
            cycles: Math.floor(Number(row.completed_trips) / 2),
            total_minutes: Number(row.total_minutes) || 0
        }))

        response.json({
            message: "تم جلب ملخص الرحلات بنجاح",
            date: date || null,
            total: summary.length,
            summary
        })

    } catch (error) {
        sendError(
            response,
            error,
            "Trips summary error:",
            "حدث خطأ أثناء جلب ملخص الرحلات"
        )
    }
})

// ==================================================
// 18. بيانات المشرف الحالي
// ==================================================

app.get("/api/supervisor/me", supervisorOnly, async (request, response) => {

    try {

        const [rows] = await db.query(
            `
            SELECT
                id, full_name, company_name, phone_number,
                is_active, created_at
            FROM supervisor
            WHERE id = ?
            LIMIT 1
            `,
            [request.user.id]
        )

        response.json({
            message: "تم جلب بيانات المشرف بنجاح",
            supervisor: rows[0]
        })

    } catch (error) {
        sendError(response, error, "Supervisor profile error:")
    }
})

// ==================================================
// 19. بيانات المستخدم الحالي حسب نوع الحساب
// ==================================================

app.get("/api/me", requireAuth, async (request, response) => {

    try {

        if (request.user.role === "supervisor") {

            const [rows] = await db.query(
                `
                SELECT
                    id, full_name, company_name, phone_number,
                    is_active, created_at
                FROM supervisor
                WHERE id = ?
                LIMIT 1
                `,
                [request.user.id]
            )

            if (rows.length === 0) {
                return response.status(404).json({
                    message: "حساب المشرف غير موجود"
                })
            }

            if (Number(rows[0].is_active) !== 1) {
                return response.status(403).json({
                    message: "حساب المشرف غير نشط"
                })
            }

            return response.json({
                supervisor: { ...rows[0], role: "supervisor" }
            })
        }

        if (request.user.role === "driver") {

            const [rows] = await db.query(
                `
                SELECT
                    d.id,
                    d.full_name,
                    d.phone_number,
                    d.bus_number,
                    d.must_change_password,
                    d.is_active,
                    b.id AS bus_id,
                    b.is_active AS bus_is_active
                FROM driver AS d
                INNER JOIN bus AS b
                    ON b.bus_number = d.bus_number
                    AND b.driver_id = d.id
                WHERE d.id = ?
                LIMIT 1
                `,
                [request.user.id]
            )

            if (rows.length === 0) {
                return response.status(404).json({
                    message: "حساب السائق أو الحافلة غير موجود"
                })
            }

            if (
                Number(rows[0].is_active) !== 1 ||
                Number(rows[0].bus_is_active) !== 1
            ) {
                return response.status(403).json({
                    message: "حساب السائق أو الحافلة غير نشط"
                })
            }

            return response.json({
                driver: {
                    id: rows[0].id,
                    full_name: rows[0].full_name,
                    phone_number: rows[0].phone_number,
                    bus_number: rows[0].bus_number,
                    bus_id: rows[0].bus_id,
                    must_change_password: Number(rows[0].must_change_password),
                    role: "driver"
                }
            })
        }

        if (request.user.role === "user") {

            const [rows] = await db.query(
                `
                SELECT id, full_name, email, phone_number
                FROM "user"
                WHERE id = ?
                LIMIT 1
                `,
                [request.user.id]
            )

            if (rows.length === 0) {
                return response.status(404).json({
                    message: "المستخدم غير موجود"
                })
            }

            return response.json({
                user: { ...rows[0], role: "user" }
            })
        }

        return response.status(403).json({
            message: "نوع الحساب غير معروف"
        })

    } catch (error) {
        sendError(response, error, "Me error:")
    }
})

// ==================================================
// 20. مسارات أقرب محطة
// ==================================================

const { registerNearestRoutes } = require("./nearest-station")

registerNearestRoutes(app, db, getLanguage)

const { registerTripSuggestRoutes } = require("./trip-suggest")

registerTripSuggestRoutes(app, db, getLanguage)

// ==================================================
// 20.1 الموقع المباشر والوصول المتوقع
// ==================================================

const {
    registerLiveTrackingRoutes
} = require("./live-tracking")

const tracking = registerLiveTrackingRoutes(app, db, {
    requireAuth,
    requireRole,
    loadDriver,
    supervisorOnly,
    parseCoordinates,
    parseId,
    sendError,
    withTransaction,
    getLanguage
})
// ==================================================
// 20.2 البحث الصوتي
// ==================================================

const { mountVoiceTransit } = require("./voice-transit-module/integration/mountInExpress")

mountVoiceTransit(app, { db })
// ==================================================
// 20.3 توقع الاكتظاظ
// ==================================================

const { registerForecastRoutes } = require("./forecast")

registerForecastRoutes(app, db, { supervisorOnly, sendError })

// ==================================================
// 21. معالجة الأخطاء
// ==================================================

app.use((error, request, response, next) => {

    if (error.type === "entity.parse.failed") {
        return response.status(400).json({
            message: "صيغة JSON غير صالحة"
        })
    }

    console.error(error)

    response.status(500).json({
        message: "حدث خطأ في الخادم"
    })
})

// ==================================================
// 22. تشغيل الخادم
// ==================================================

const PORT = Number(process.env.PORT) || 3000

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`)
})