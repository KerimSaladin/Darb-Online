"use strict"

class VoiceError extends Error {

    constructor(code, message, details) {
        super(message || code)
        this.code = code
        this.details = details || null
    }
}

const HTTP_STATUS = {
    EMPTY_INPUT: 400,
    INPUT_TOO_LONG: 413,
    AUDIO_TOO_LARGE: 413,
    STT_NOT_CONFIGURED: 501,
    STT_EMPTY: 422,
    STT_FAILED: 502,
    STT_TIMEOUT: 504,
    DB_ERROR: 503,
    DB_TIMEOUT: 504,
    RATE_LIMITED: 429,
    INTERNAL: 500
}

function statusFor(code) {
    return HTTP_STATUS[code] || 500
}

// ترجمة أخطاء mysql2 إلى رموز الوحدة
function mapDbError(error) {

    const code = error && error.code

    if (
        code === "PROTOCOL_SEQUENCE_TIMEOUT" ||
        code === "ETIMEDOUT" ||
        (error && /timeout/i.test(error.message || ""))
    ) {
        return new VoiceError("DB_TIMEOUT", "Database query timed out", { cause: code })
    }

    return new VoiceError("DB_ERROR", "Database error", { cause: code || String(error && error.message) })
}

module.exports = { VoiceError, statusFor, mapDbError }
