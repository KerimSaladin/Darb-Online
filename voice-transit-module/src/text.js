"use strict"

// ==================================================
// تطبيع النصوص (عربي / فرنسي / إنجليزي) والمطابقة التقريبية
// ==================================================

const ARABIC_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g

function normalize(input) {

    let s = String(input === null || input === undefined ? "" : input)

    s = s.normalize("NFKD")

    // الأرقام العربية والفارسية => لاتينية
    s = s
        .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))

    // التشكيل والتطويل
    s = s.replace(ARABIC_DIACRITICS, "").replace(/\u0640/g, "")

    // توحيد الحروف العربية المتشابهة
    s = s
        .replace(/[إأآٱ]/g, "ا")
        .replace(/ى/g, "ي")
        .replace(/ة/g, "ه")
        .replace(/ؤ/g, "و")
        .replace(/ئ/g, "ي")

    // إزالة علامات الحروف اللاتينية (é, à, ç ...)
    s = s.replace(/[\u0300-\u036f]/g, "")

    s = s.toLowerCase()

    // أي رمز غير حرف أو رقم => مسافة (يشمل الفاصلة العليا في l'université)
    s = s.replace(/[^\p{L}\p{N}\s]/gu, " ")

    return s.replace(/\s+/g, " ").trim()
}

const STOP_TOKENS = new Set([
    "de", "du", "des", "la", "le", "les", "l", "d", "au", "aux",
    "the", "of", "a", "an"
])

// "ال" التعريف تُحذف من بداية الكلمة العربية عند المطابقة
function stripAl(token) {
    return token.length >= 4 && token.startsWith("ال") ? token.slice(2) : token
}

function tokens(text) {

    const n = normalize(text)

    if (!n) {
        return []
    }

    return n
        .split(" ")
        .filter((t) => t && !STOP_TOKENS.has(t))
        .map(stripAl)
}

function levenshtein(a, b) {

    if (a === b) return 0
    if (!a.length) return b.length
    if (!b.length) return a.length

    let prev = Array.from({ length: b.length + 1 }, (_, i) => i)

    for (let i = 1; i <= a.length; i++) {

        const cur = [i]

        for (let j = 1; j <= b.length; j++) {

            const cost = a[i - 1] === b[j - 1] ? 0 : 1

            cur[j] = Math.min(
                prev[j] + 1,
                cur[j - 1] + 1,
                prev[j - 1] + cost
            )
        }

        prev = cur
    }

    return prev[b.length]
}

function tokenScore(q, n) {

    if (q === n) return 1

    // الأرقام يجب أن تتطابق تمامًا (حي 1300 ≠ حي 1500)
    if (/^\d+$/.test(q) || /^\d+$/.test(n)) return 0

    if (q.length >= 3 && n.length >= 3 && (n.startsWith(q) || q.startsWith(n))) {
        return 0.85
    }

    const maxLen = Math.max(q.length, n.length)
    const d = levenshtein(q, n)

    if (maxLen >= 4 && d <= 1) return 0.8
    if (maxLen >= 7 && d <= 2) return 0.7

    // كلمات قصيرة (بعد حذف "ال"): خطأ حرف واحد مع تطابق الحرف الأول
    if (maxLen >= 3 && d <= 1 && q[0] === n[0]) return 0.7

    return 0
}

function average(list) {
    return list.reduce((a, b) => a + b, 0) / list.length
}

// درجة تشابه بين ما قاله المستخدم واسم في قاعدة البيانات (0..1)
function similarity(query, name) {

    const q = tokens(query)
    const n = tokens(name)

    if (q.length === 0 || n.length === 0) {
        return 0
    }

    const queryCoverage = average(
        q.map((t) => Math.max(...n.map((x) => tokenScore(t, x))))
    )

    const nameCoverage = average(
        n.map((x) => Math.max(...q.map((t) => tokenScore(t, x))))
    )

    const score = 0.7 * queryCoverage + 0.3 * nameCoverage

    // رقم ذكره المستخدم ولا يوجد في الاسم => ليست المحطة نفسها (حي 1300 ≠ حي 1500)
    const nameNumbers = new Set(n.filter((x) => /^\d+$/.test(x)))

    if (q.some((x) => /^\d+$/.test(x) && !nameNumbers.has(x))) {
        return Math.min(score, 0.4)
    }

    return score
}

// ==================================================
// تنظيف نص الكلام (حشو، تردد، تكرار)
// ==================================================

const FILLER_PHRASES = [
    "لو سمحت", "من فضلك", "اذا سمحت", "قل لي", "قولي لي",
    "s il vous plait", "s il te plait", "dis moi",
    "can you tell me", "could you tell me", "tell me"
].map(normalize)

const FILLER_WORDS = new Set([
    "ممم", "مم", "اه", "اها", "ايه", "يعني", "طيب", "هاه", "سلام", "مرحبا", "اهلا",
    "euh", "heu", "ben", "bah", "hum", "hmm", "um", "uh", "uhm", "er",
    "svp", "stp", "ok", "okay", "hello", "bonjour", "please"
].map(normalize))

function cleanTranscript(raw) {

    let s = ` ${normalize(raw)} `

    for (let round = 0; round < 3; round++) {

        const before = s

        for (const phrase of FILLER_PHRASES) {
            s = s.split(` ${phrase} `).join(" ")
        }

        if (s === before) break
    }

    const result = []

    for (const token of s.split(" ")) {

        if (!token || FILLER_WORDS.has(token)) continue

        // حذف التكرار المتتالي ("أقرب أقرب محطة")
        if (result.length > 0 && result[result.length - 1] === token) continue

        result.push(token)
    }

    return result.join(" ")
}

// ==================================================
// كشف اللغة
// ==================================================

const FR_MARKERS = new Set([
    "le", "la", "les", "un", "une", "des", "ou", "est", "quel", "quelle",
    "arret", "prochain", "prochaine", "proche", "vers", "pour", "aller",
    "quand", "ligne", "comment", "je", "veux", "plus", "du", "de", "pres"
])

const EN_MARKERS = new Set([
    "the", "is", "where", "nearest", "closest", "next", "bus", "station",
    "to", "from", "when", "how", "what", "line", "stop", "get", "near", "i", "want"
])

function detectLang(text) {

    if (/[\u0600-\u06FF]/.test(String(text || ""))) {
        return "ar"
    }

    const words = normalize(text).split(" ")

    let fr = 0
    let en = 0

    for (const w of words) {
        if (FR_MARKERS.has(w)) fr++
        if (EN_MARKERS.has(w)) en++
    }

    return fr > en ? "fr" : "en"
}

// ==================================================
// المسافة بين نقطتين بالأمتار
// ==================================================

function haversineM(lat1, lng1, lat2, lng2) {

    const R = 6371000
    const rad = (d) => (d * Math.PI) / 180

    const dLat = rad(lat2 - lat1)
    const dLng = rad(lng2 - lng1)

    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2

    return 2 * R * Math.asin(Math.sqrt(a))
}

module.exports = {
    normalize,
    tokens,
    stripAl,
    similarity,
    tokenScore,
    cleanTranscript,
    detectLang,
    haversineM
}
