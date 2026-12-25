"use strict"

const { parseCoords } = require("./contract")
const { statusFor, VoiceError } = require("./errors")
const { t } = require("./i18n")

// محدد معدل بسيط في الذاكرة (لكل عنوان IP)
function createRateLimiter({ windowMs = 60000, max = 20 } = {}) {

    const hits = new Map()

    setInterval(() => {

        const now = Date.now()

        for (const [key, entry] of hits) {
            if (entry.reset < now) hits.delete(key)
        }

    }, windowMs).unref()

    return (req, res, next) => {

        const now = Date.now()
        const key = req.ip

        let entry = hits.get(key)

        if (!entry || entry.reset < now) {
            entry = { count: 0, reset: now + windowMs }
            hits.set(key, entry)
        }

        entry.count += 1

        if (entry.count > max) {
            return res.status(429).json({
                ok: false,
                error: {
                    code: "RATE_LIMITED",
                    message: t("ar").errors.RATE_LIMITED
                }
            })
        }

        next()
    }
}

// getService: دالة async تعيد { handleVoiceTransitQuery } (تُبنى عند أول طلب)
function createVoiceHandler(getService) {

    return async function voiceHandler(req, res) {

        let service

        try {
            service = await getService()
        } catch (error) {

            const code = error instanceof VoiceError ? error.code : "DB_ERROR"

            return res.status(statusFor(code)).json({
                ok: false,
                error: { code, message: t("ar").errors[code] || t("ar").errors.DB_ERROR }
            })
        }

        const body = req.body

        let input

        if (Buffer.isBuffer(body)) {

            // صوت خام: المعاملات في الاستعلام ?lang=&lat=&lng=
            input = {
                audioOrText: body,
                mimeType: req.headers["content-type"],
                lang: req.query.lang,
                coords: parseCoords(req.query.lat, req.query.lng)
            }

        } else {

            const b = body && typeof body === "object" ? body : {}
            const c = b.coords && typeof b.coords === "object" ? b.coords : {}

            input = {
                audioOrText: typeof b.text === "string" ? b.text : (typeof b.query === "string" ? b.query : ""),
                lang: b.lang,
                coords: b.lat !== undefined || c.lat !== undefined
                    ? { lat: b.lat !== undefined ? b.lat : c.lat, lng: b.lng !== undefined ? b.lng : c.lng }
                    : null
            }
        }

        const out = await service.handleVoiceTransitQuery(input)

        res.status(out.ok ? 200 : statusFor(out.error.code)).json(out)
    }
}

module.exports = { createVoiceHandler, createRateLimiter }
