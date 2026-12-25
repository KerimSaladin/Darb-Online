"use strict"

// ==================================================
// عقد البيانات (DTO) الثابت للوحدة
//
// الطلب:
//   handleVoiceTransitQuery({
//     audioOrText: string | Buffer,   // نص مكتوب/منسوخ أو ملف صوتي
//     lang: "ar" | "fr" | "en" | "auto",
//     coords: { lat, lng } | null,    // اختياري
//     mimeType: "audio/webm" ...      // عند إرسال صوت
//   })
//
// الرد الناجح:
//   { ok: true, request_id, lang, data_source, transcript, cleaned_text,
//     query: {...}, needs_location, no_match, message,
//     results: [...], alternatives: [...], sources: [...],
//     warnings: [...], timing_ms }
//
// الرد عند الخطأ:
//   { ok: false, request_id, error: { code, message, details? }, timing_ms }
// ==================================================

const { VoiceError } = require("./errors")

const INTENTS = [
    "nearest_station",
    "station_info",
    "find_line",
    "next_bus",
    "route_between",
    "unknown"
]

const LANGS = ["ar", "fr", "en"]

const DIRECTIONS = ["outbound", "inbound"]

const MAX_TEXT_CHARS = 500
const MAX_AUDIO_BYTES = 5 * 1024 * 1024

function parseCoords(lat, lng) {

    if (lat === undefined || lat === null || lat === "" ||
        lng === undefined || lng === null || lng === "") {
        return null
    }

    const la = Number(lat)
    const ln = Number(lng)

    if (
        !Number.isFinite(la) || !Number.isFinite(ln) ||
        Math.abs(la) > 90 || Math.abs(ln) > 180
    ) {
        return null
    }

    return { lat: la, lng: ln }
}

function validateInput(input) {

    const value = input ? input.audioOrText : undefined

    if (Buffer.isBuffer(value)) {

        if (value.length === 0) {
            throw new VoiceError("EMPTY_INPUT")
        }

        if (value.length > MAX_AUDIO_BYTES) {
            throw new VoiceError("AUDIO_TOO_LARGE")
        }

        return { kind: "audio", audio: value }
    }

    if (typeof value !== "string" || value.trim() === "") {
        throw new VoiceError("EMPTY_INPUT")
    }

    if (value.length > MAX_TEXT_CHARS) {
        throw new VoiceError("INPUT_TOO_LONG")
    }

    return { kind: "text", text: value }
}

function shortString(value, max = 80) {

    if (typeof value !== "string") {
        return null
    }

    const s = value.replace(/\s+/g, " ").trim().slice(0, max)

    return s === "" ? null : s
}

// أي مخرجات من مستخرج (قواعد أو نموذج لغوي) تمر من هنا قبل استعمالها
function sanitizeQuery(raw, defaults) {

    const r = raw && typeof raw === "object" ? raw : {}

    const intent = INTENTS.includes(r.intent) ? r.intent : "unknown"

    let route = null

    if (r.route_number !== null && r.route_number !== undefined && r.route_number !== "") {

        const n = Number(r.route_number)

        if (Number.isInteger(n) && n >= 1 && n <= 999) {
            route = n
        }
    }

    const confidence = Number(r.confidence)

    return {
        intent,
        lang: LANGS.includes(defaults.lang) ? defaults.lang : "ar",
        extractor: defaults.extractor || "rules",
        cleaned_text: defaults.cleaned_text || "",
        station_text: shortString(r.station_text),
        origin_text: shortString(r.origin_text),
        destination_text: shortString(r.destination_text),
        route_number: route,
        filters: {
            direction: DIRECTIONS.includes(
                r.filters && r.filters.direction ? r.filters.direction : r.direction
            )
                ? (r.filters && r.filters.direction ? r.filters.direction : r.direction)
                : null
        },
        keywords: Array.isArray(r.keywords)
            ? r.keywords.map((k) => shortString(k, 30)).filter(Boolean).slice(0, 8)
            : [],
        confidence: Number.isFinite(confidence)
            ? Math.min(Math.max(confidence, 0), 1)
            : 0.5
    }
}

module.exports = {
    INTENTS,
    LANGS,
    MAX_TEXT_CHARS,
    MAX_AUDIO_BYTES,
    parseCoords,
    validateInput,
    sanitizeQuery
}
