"use strict"

// ==================================================
// تحويل الصوت إلى نص
//
// - الوضع الأساسي: المتصفح يحوّل الكلام إلى نص مباشرة (Web Speech API) ويرسل النص،
//   فلا حاجة لهذه الطبقة.
// - عند رفع ملف صوتي (متصفح بلا Web Speech، أو تطبيق هاتف): STT_PROVIDER=openai
//   لأي خدمة متوافقة مع واجهة /audio/transcriptions (Whisper).
// ==================================================

const { VoiceError } = require("./errors")

function extensionFor(mimeType) {

    const m = String(mimeType || "").toLowerCase()

    if (m.includes("webm")) return "webm"
    if (m.includes("ogg")) return "ogg"
    if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a"
    if (m.includes("mpeg") || m.includes("mp3")) return "mp3"
    if (m.includes("wav")) return "wav"

    return "webm"
}

async function transcribe({ audio, mimeType, lang }, cfg, fetchImpl) {

    const env = cfg || process.env
    const doFetch = fetchImpl || fetch

    const provider = String(env.STT_PROVIDER || "browser").toLowerCase()

    if (provider !== "openai" || !env.STT_API_KEY) {
        throw new VoiceError(
            "STT_NOT_CONFIGURED",
            "Audio upload needs STT_PROVIDER=openai and STT_API_KEY"
        )
    }

    const base = String(env.STT_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "")

    const form = new FormData()

    form.append(
        "file",
        new Blob([audio], { type: mimeType || "audio/webm" }),
        `audio.${extensionFor(mimeType)}`
    )
    form.append("model", env.STT_MODEL || "whisper-1")
    form.append("response_format", "json")

    if (["ar", "fr", "en"].includes(lang)) {
        form.append("language", lang)
    }

    let response

    try {

        response = await doFetch(`${base}/audio/transcriptions`, {
            method: "POST",
            headers: { Authorization: `Bearer ${env.STT_API_KEY}` },
            body: form,
            signal: AbortSignal.timeout(Number(env.STT_TIMEOUT_MS) || 20000)
        })

    } catch (error) {

        if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
            throw new VoiceError("STT_TIMEOUT", "Speech-to-text timed out")
        }

        throw new VoiceError("STT_FAILED", "Speech-to-text request failed", {
            reason: String(error && error.message)
        })
    }

    if (!response.ok) {
        throw new VoiceError("STT_FAILED", "Speech-to-text service error", {
            status: response.status
        })
    }

    let data

    try {
        data = await response.json()
    } catch (error) {
        throw new VoiceError("STT_FAILED", "Invalid speech-to-text response")
    }

    const text = data && typeof data.text === "string" ? data.text.trim() : ""

    if (!text) {
        throw new VoiceError("STT_EMPTY", "No speech recognized")
    }

    return text
}

module.exports = { transcribe }
