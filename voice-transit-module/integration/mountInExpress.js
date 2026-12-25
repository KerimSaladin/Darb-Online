"use strict"

// ==================================================
// ربط الوحدة بباكاند الحافلات (Express + mysql2)
//
// خطوات الدمج في index.js (بجانب registerNearestRoutes):
//
//   const { mountVoiceTransit } =
//       require("./voice-transit-module/integration/mountInExpress")
//
//   mountVoiceTransit(app, { db })          // db = نفس pool الموجود في index.js
//
// ملاحظات:
// - يُسجَّل المسار قبل معالج الأخطاء العام (القسم الأخير في index.js).
// - لا يُفتح اتصال MySQL جديد: يُستعمل pool الباكاند نفسه.
// - لجعل المسار للمسجّلين فقط مرّر: { db, requireAuth }.
// - الخدمة تُبنى عند أول طلب، فلا يمنع تعطّل MySQL إقلاع الخادم.
// ==================================================

const { createVoiceTransit } = require("../src/service")
const { createRepository } = require("../src/repository")
const { createVoiceHandler, createRateLimiter } = require("../src/http")

function mountVoiceTransit(app, options) {

    // express من مشروع الباكاند نفسه
    const express = require("express")

    const opts = options || {}

    const db = opts.db || null
    const env = opts.env || process.env
    const basePath = opts.basePath || "/api/voice-query"
    const requireAuth = opts.requireAuth || null

    let servicePromise = null

    function getService() {

        if (!servicePromise) {

            servicePromise = createRepository({ db, env })
                .then((repository) => createVoiceTransit({ repository, env }))
                .catch((error) => {
                    // لا نخزّن الفشل: المحاولة التالية تعيد الاتصال
                    servicePromise = null
                    throw error
                })
        }

        return servicePromise
    }

    const middlewares = []

    if (requireAuth) middlewares.push(requireAuth)

    middlewares.push(createRateLimiter(opts.rateLimit || { windowMs: 60000, max: 20 }))

    // نص JSON (حد صغير) أو صوت خام (حتى 5MB)
    middlewares.push(express.json({ limit: "20kb" }))
    middlewares.push(express.raw({ type: ["audio/*", "application/octet-stream"], limit: "5mb" }))

    app.post(basePath, ...middlewares, createVoiceHandler(getService))

    app.get(`${basePath}/health`, async (request, response) => {

        try {

            const service = await getService()

            response.json({ ok: true, service: Boolean(service) })

        } catch (error) {

            response.status(503).json({ ok: false, code: error && error.code })
        }
    })

    return { getService }
}

module.exports = { mountVoiceTransit }
