"use strict"

// ==================================================
// مستخرج قواعد محلي (بلا إنترنت): نص الكلام -> استعلام منظم
// لا يعرف أي اسم محطة: يستخرج النص كما قاله المستخدم، والمطابقة مع قاعدة البيانات في engine.js
// ==================================================

const { normalize, stripAl, cleanTranscript } = require("../text")
const { sanitizeQuery } = require("../contract")

const norm = (list) => list.map(normalize)

const KW = {
    nearest: norm([
        "اقرب", "قريب", "قريبة", "الاقرب",
        "plus proche", "proche", "pres de", "pres d ici",
        "nearest", "closest", "near me", "nearby", "near"
    ]),
    time: norm([
        "متى", "وقت", "موعد", "مواعيد", "كم بقي", "كم يبقى", "القادم", "القادمة", "التالي", "التالية",
        "ينطلق", "تنطلق", "انطلاق", "تصل", "يصل", "وصول", "ياتي", "تاتي",
        "quand", "heure", "horaire", "horaires", "prochain", "prochaine", "depart", "arrive", "arrivee",
        "when", "next", "time", "schedule", "departs", "arrival", "arrives"
    ]),
    line: norm([
        "خط", "خطوط",
        "ligne", "lignes",
        "line", "lines", "route", "routes"
    ]),
    routeVerb: norm([
        "كيف اصل", "كيف اذهب", "كيف اروح", "اريد الذهاب", "اريد الوصول", "الذهاب", "طريق",
        "comment aller", "comment me rendre", "aller a", "aller vers", "pour aller", "me rendre",
        "get to", "go to", "how to get", "directions to", "way to", "travel to", "going to"
    ]),
    here: norm([
        "هنا", "موقعي", "مكاني", "ici", "ma position", "mon emplacement", "here", "my location", "my position"
    ]),
    inbound: norm(["اياب", "sens retour", "retour", "inbound", "return trip"]),
    outbound: norm(["ذهاب", "ذهابا", "sens aller", "outbound"])
}

// كلمات تُزال من حواف النص عند استخراج اسم المكان
const NOISE = new Set(norm([
    "اين", "هل", "كم", "ما", "هو", "هي", "ماذا", "ابحث", "عن", "اريد", "ابغي", "اعطني", "احتاج",
    "محطة", "محطات", "موقف", "الحافلة", "حافلة", "الحافلات", "باص", "الباص", "خط", "خطوط",
    "في", "عند", "الى", "من", "نحو", "باتجاه", "على", "لدي", "لي", "كيف", "اصل", "اذهب", "الذهاب",
    "ou", "est", "l", "arret", "arrets", "station", "stations", "bus", "la", "le", "les", "un", "une",
    "de", "du", "des", "a", "au", "aux", "vers", "pour", "aller", "je", "veux", "voudrais", "cherche",
    "trouve", "quel", "quelle", "quels", "comment", "depuis",
    "where", "is", "the", "an", "to", "from", "at", "in", "on", "for", "i", "want", "need", "find", "me",
    "show", "how", "do", "get", "go", "stop", "stops", "line", "route", "there", "can", "what", "which",
    "my", "of", "does", "will"
]))

const NUMBER_WORDS = {
    // عربي
    "واحد": 1, "واحده": 1, "اثنين": 2, "اثنان": 2, "اثنتين": 2, "ثلاثه": 3, "اربعه": 4, "خمسه": 5,
    "سته": 6, "سبعه": 7, "ثمانيه": 8, "تسعه": 9, "عشره": 10,
    // فرنسي
    "un": 1, "une": 1, "deux": 2, "trois": 3, "quatre": 4, "cinq": 5, "six": 6, "sept": 7,
    "huit": 8, "neuf": 9, "dix": 10,
    // إنجليزي
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "seven": 7, "eight": 8, "nine": 9, "ten": 10
}

function hasKw(n, phrases) {

    const padded = ` ${n} `
    const alStripped = ` ${n.split(" ").map(stripAl).join(" ")} `

    return phrases.some((p) => {
        const needle = ` ${p} `
        return padded.includes(needle) || alStripped.includes(needle)
    })
}

function removePhrases(n, phrases) {

    let s = ` ${n} `

    // العبارات متعددة الكلمات أولًا
    for (const p of phrases.filter((x) => x.includes(" "))) {
        s = s.split(` ${p} `).join(" ")
    }

    const singles = new Set(phrases.filter((x) => !x.includes(" ")))

    return s
        .split(" ")
        .filter((t) => t && !singles.has(t) && !singles.has(stripAl(t)))
        .join(" ")
}

function stripNoiseEdges(text) {

    if (!text) return ""

    const t = text.split(" ").filter(Boolean)

    while (t.length > 0 && NOISE.has(t[0])) t.shift()
    while (t.length > 0 && NOISE.has(t[t.length - 1])) t.pop()

    return t.join(" ")
}

function placeText(text, removeLists) {

    let s = text

    for (const list of removeLists) {
        s = removePhrases(s, list)
    }

    s = stripNoiseEdges(s)

    return s === "" ? null : s
}

// "من X إلى Y" / "de X à Y" / "from X to Y"
function matchFromTo(n) {

    const patterns = [
        /(?:^| )من (.+?) (?:الي|نحو|باتجاه|حتي) (.+)$/,
        /(?:^| )(?:de|depuis) (.+?) (?:a|vers|jusqu a|jusqua|jusqu) (.+)$/,
        /(?:^| )from (.+?) (?:to|towards|toward) (.+)$/
    ]

    for (const re of patterns) {

        const m = n.match(re)

        if (m) {
            return { origin: m[1], destination: m[2] }
        }
    }

    return null
}

// وجهة فقط، تُقبل فقط مع فعل طريق صريح ("كيف أصل إلى ...")
function matchDestinationOnly(n) {

    if (!hasKw(n, KW.routeVerb)) {
        return null
    }

    const preps = new Set(["الي", "نحو", "باتجاه", "vers", "a", "au", "aux", "to", "towards", "toward"])
    const t = n.split(" ")

    for (let i = t.length - 1; i >= 0; i--) {

        if (preps.has(t[i]) && i < t.length - 1) {
            return t.slice(i + 1).join(" ")
        }
    }

    return null
}

function matchLineNumber(n) {

    const re = /(?:^| )(?:خط|ligne|line|route|bus|رقم|numero|number) (\d+|[a-z\u0600-\u06FF]+)(?= |$)/
    const m = n.match(re)

    if (!m) return { number: null, phrase: null }

    const raw = m[1]

    if (/^\d+$/.test(raw)) {
        return { number: Number(raw), phrase: m[0].trim() }
    }

    if (NUMBER_WORDS[raw]) {
        return { number: NUMBER_WORDS[raw], phrase: m[0].trim() }
    }

    return { number: null, phrase: null }
}

function cleanSide(text) {

    const s = placeText(text, [KW.nearest, KW.time, KW.routeVerb])

    if (!s) return null

    // "من هنا" = موقع المستخدم
    if (hasKw(s, KW.here)) return null

    return s
}

function extractWithRules(rawText, lang) {

    const n = cleanTranscript(rawText)

    const base = {
        intent: "unknown",
        lang,
        extractor: "rules",
        cleaned_text: n,
        confidence: 0.3
    }

    if (!n) {
        return sanitizeQuery(base, base)
    }

    const direction = hasKw(n, KW.inbound)
        ? "inbound"
        : (hasKw(n, KW.outbound) ? "outbound" : null)

    const nearest = hasKw(n, KW.nearest)
    const time = hasKw(n, KW.time)
    const line = matchLineNumber(n)
    const hasLineWord = hasKw(n, KW.line)

    // 1) من ... إلى ...
    const fromTo = matchFromTo(n)

    if (fromTo && !nearest) {

        const destination = cleanSide(fromTo.destination)
        const origin = cleanSide(fromTo.origin)

        if (destination) {
            return sanitizeQuery({
                ...base,
                intent: "route_between",
                origin_text: origin,
                destination_text: destination,
                route_number: line.number,
                direction,
                keywords: ["route"],
                confidence: 0.9
            }, base)
        }
    }

    // 2) كيف أصل إلى ...
    const destOnly = !nearest ? matchDestinationOnly(n) : null

    if (destOnly) {

        const destination = cleanSide(destOnly)

        if (destination) {
            return sanitizeQuery({
                ...base,
                intent: "route_between",
                destination_text: destination,
                direction,
                keywords: ["route"],
                confidence: 0.8
            }, base)
        }
    }

    // 3) أقرب محطة
    if (nearest) {
        return sanitizeQuery({
            ...base,
            intent: "nearest_station",
            route_number: line.number,
            keywords: ["nearest"],
            confidence: 0.85
        }, base)
    }

    const withoutLine = line.phrase ? n.split(line.phrase).join(" ") : n

    // 4) مواعيد / الحافلة القادمة
    if (time) {
        return sanitizeQuery({
            ...base,
            intent: "next_bus",
            station_text: placeText(withoutLine, [KW.time, KW.line]),
            route_number: line.number,
            direction,
            keywords: ["time"],
            confidence: 0.8
        }, base)
    }

    // 5) خط
    if (line.number !== null || hasLineWord) {
        return sanitizeQuery({
            ...base,
            intent: "find_line",
            route_number: line.number,
            station_text: placeText(withoutLine, [KW.line]),
            keywords: ["line"],
            confidence: 0.75
        }, base)
    }

    // 6) اسم مكان فقط => معلومات المحطة
    const place = placeText(n, [])

    if (place) {
        return sanitizeQuery({
            ...base,
            intent: "station_info",
            station_text: place,
            keywords: [],
            confidence: 0.5
        }, base)
    }

    return sanitizeQuery(base, base)
}

module.exports = { extractWithRules, KW }
