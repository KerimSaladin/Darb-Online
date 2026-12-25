"use strict"

const crypto = require("crypto")

const { VoiceError } = require("./errors")
const { validateInput, parseCoords, LANGS } = require("./contract")
const { cleanTranscript, detectLang } = require("./text")
const { transcribe } = require("./stt")
const { extractQuery } = require("./extract")
const { runIntent } = require("./engine")
const { t } = require("./i18n")
const logger = require("./logger")

// repository: من src/repository (mysql أو mock)
// env: إعدادات (افتراضيًا process.env)
function createVoiceTransit({ repository, env, fetchImpl }) {

    const cfg = env || process.env

    function failure(requestId, lang, started, error) {

        const known = error instanceof VoiceError

        if (!known) {
            logger.error("voice.internal_error", {
                request_id: requestId,
                reason: String(error && error.message)
            })
        } else {
            logger.warn("voice.failed", { request_id: requestId, code: error.code })
        }

        const code = known ? error.code : "INTERNAL"
        const messages = t(lang).errors

        return {
            ok: false,
            request_id: requestId,
            error: {
                code,
                message: messages[code] || messages.INTERNAL,
                ...(known && error.details ? { details: error.details } : {})
            },
            timing_ms: Date.now() - started
        }
    }

    async function handleVoiceTransitQuery(input) {

        const started = Date.now()
        const requestId = crypto.randomBytes(4).toString("hex")

        const req = input || {}

        let lang = LANGS.includes(req.lang) ? req.lang : null

        const warnings = []

        try {

            const validated = validateInput(req)

            // 1) الصوت => نص
            let transcript

            if (validated.kind === "audio") {

                transcript = await transcribe(
                    { audio: validated.audio, mimeType: req.mimeType, lang: lang || "auto" },
                    cfg,
                    fetchImpl
                )

            } else {
                transcript = validated.text
            }

            // 2) تنظيف النص وتحديد اللغة
            const cleaned = cleanTranscript(transcript)

            if (!cleaned) {
                throw new VoiceError("EMPTY_INPUT")
            }

            if (!lang) {
                lang = detectLang(transcript)
            }

            let coords = null

            if (req.coords) {

                coords = parseCoords(req.coords.lat, req.coords.lng)

                if (!coords) warnings.push("INVALID_COORDS_IGNORED")
            }

            // 3) استخلاص الاستعلام المنظم (JSON)
            const extracted = await extractQuery(transcript, lang, cfg, fetchImpl)

            warnings.push(...extracted.warnings)

            const query = extracted.query

            // 4) جلب النتائج من قاعدة البيانات فقط
            const network = await repository.loadNetwork()

            const outcome = await runIntent({ query, network, repository, coords, lang })

            warnings.push(...outcome.warnings)

            if (repository.name === "mock") {
                warnings.push("MOCK_DATA_SOURCE")
            }

            logger.info("voice.ok", {
                request_id: requestId,
                intent: query.intent,
                extractor: query.extractor,
                lang,
                chars: transcript.length,
                results: outcome.results.length,
                no_match: outcome.no_match,
                data_source: repository.name
            })

            return {
                ok: true,
                request_id: requestId,
                lang,
                data_source: repository.name,
                transcript,
                cleaned_text: cleaned,
                query,
                needs_location: outcome.needs_location,
                no_match: outcome.no_match,
                message: outcome.message,
                results: outcome.results,
                alternatives: outcome.alternatives,
                origin_resolved_from: outcome.origin_resolved_from || null,
                sources: outcome.sources,
                warnings: [...new Set(warnings)],
                timing_ms: Date.now() - started
            }

        } catch (error) {
            return failure(requestId, lang || "ar", started, error)
        }
    }

    return { handleVoiceTransitQuery }
}

module.exports = { createVoiceTransit }
