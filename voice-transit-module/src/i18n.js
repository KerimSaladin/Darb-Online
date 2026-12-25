"use strict"

// ==================================================
// نصوص الرد: قوالب ثابتة تُملأ ببيانات قاعدة البيانات فقط.
// لا يشارك أي نموذج لغوي في صياغة الرد.
// ==================================================

const dash = (v) => (v ? v : "—")

const T = {

    ar: {
        lineName: (l) => `خط ${l.route_number} (${l.region})`,
        join: (a) => a.join("، "),
        needsLocation: () => "لا أعرف موقعك. فعّل الموقع أو اذكر اسم المحطة.",
        nearest: (s, lines, bus) =>
            `أقرب محطة هي «${s.name}» على بعد ${s.distance_m} م (حوالي ${s.walking_minutes} دقيقة مشيًا). الخطوط: ${lines}.` +
            (bus ? ` أقرب حافلة قادمة: ${bus.line} بعد ${bus.minutes} دقيقة.` : ""),
        stationInfo: (name, lines) => `المحطة «${name}» تمر بها الخطوط: ${lines}.`,
        lineInfo: (l) =>
            `${T.ar.lineName(l)}: من «${dash(l.start_point)}» إلى «${dash(l.end_point)}»، ${l.stops_count} محطة. ` +
            `ساعات التشغيل: ${dash(l.operating_hours)}` +
            (l.trip_interval ? `، الفاصل بين الرحلات: ${l.trip_interval}` : "") + ".",
        nextBusLive: (name, items) => `الحافلة القادمة إلى «${name}»: ${items}.`,
        liveItem: (line, m) => `${line} بعد ${m} دقيقة`,
        nextBusNone: (name, schedule) =>
            `لا توجد حافلة جارية إلى «${name}» الآن.` + (schedule ? ` ${schedule}` : ""),
        schedule: (hours, interval) =>
            [hours ? `ساعات التشغيل: ${hours}` : null, interval ? `الفاصل بين الرحلات: ${interval}` : null]
                .filter(Boolean).join("، ") + ".",
        liveUnavailable: () => "بيانات التتبع الحي غير متاحة حاليًا.",
        route: (n, a, b, best) =>
            `وجدت ${n} خط مباشر من «${a}» إلى «${b}». الأفضل: ${best.line} (${best.stops} محطة، حوالي ${best.minutes} دقيقة تقديريًا).`,
        noRoute: (a, b) => `لم أجد خطًا مباشرًا بين «${a}» و«${b}» في بيانات الشبكة.`,
        placeNotFound: (t) => `لم أجد «${t}» بين محطات الشبكة.`,
        didYouMean: (names) => ` هل تقصد: ${names}؟`,
        lineNotFound: () => "لم أجد هذا الخط في بيانات الشبكة.",
        unknown: () => "لم أفهم الطلب. جرّب: «أقرب محطة»، أو «من X إلى Y»، أو «خط 2».",
        errors: {
            EMPTY_INPUT: "لم أسمع شيئًا. تحدّث أو اكتب سؤالك.",
            INPUT_TOO_LONG: "الجملة طويلة جدًا. اختصرها من فضلك.",
            AUDIO_TOO_LARGE: "الملف الصوتي كبير جدًا.",
            STT_NOT_CONFIGURED: "تحويل الصوت المرفوع إلى نص غير مفعّل في الخادم.",
            STT_EMPTY: "لم أتعرف على كلام في التسجيل. حاول مرة أخرى.",
            STT_FAILED: "تعذّر تحويل الصوت إلى نص. حاول لاحقًا أو اكتب سؤالك.",
            STT_TIMEOUT: "استغرق تحويل الصوت وقتًا طويلًا. حاول مرة أخرى.",
            DB_ERROR: "تعذّر الوصول إلى بيانات الحافلات الآن.",
            DB_TIMEOUT: "استغرق جلب البيانات وقتًا طويلًا. حاول مرة أخرى.",
            RATE_LIMITED: "طلبات كثيرة. انتظر قليلًا ثم أعد المحاولة.",
            INTERNAL: "حدث خطأ غير متوقع."
        }
    },

    fr: {
        lineName: (l) => `ligne ${l.route_number} (${l.region})`,
        join: (a) => a.join(", "),
        needsLocation: () => "Je ne connais pas votre position. Activez la localisation ou donnez le nom de l'arrêt.",
        nearest: (s, lines, bus) =>
            `L'arrêt le plus proche est « ${s.name} », à ${s.distance_m} m (environ ${s.walking_minutes} min à pied). Lignes : ${lines}.` +
            (bus ? ` Prochain bus : ${bus.line} dans ${bus.minutes} min.` : ""),
        stationInfo: (name, lines) => `L'arrêt « ${name} » est desservi par : ${lines}.`,
        lineInfo: (l) =>
            `${T.fr.lineName(l)} : de « ${dash(l.start_point)} » à « ${dash(l.end_point)} », ${l.stops_count} arrêts. ` +
            `Horaires : ${dash(l.operating_hours)}` +
            (l.trip_interval ? `, fréquence : ${l.trip_interval}` : "") + ".",
        nextBusLive: (name, items) => `Prochains bus vers « ${name} » : ${items}.`,
        liveItem: (line, m) => `${line} dans ${m} min`,
        nextBusNone: (name, schedule) =>
            `Aucun bus en circulation vers « ${name} » pour le moment.` + (schedule ? ` ${schedule}` : ""),
        schedule: (hours, interval) =>
            [hours ? `Horaires : ${hours}` : null, interval ? `Fréquence : ${interval}` : null]
                .filter(Boolean).join(", ") + ".",
        liveUnavailable: () => "Le suivi en direct n'est pas disponible pour le moment.",
        route: (n, a, b, best) =>
            `J'ai trouvé ${n} ligne(s) directe(s) de « ${a} » à « ${b} ». La meilleure : ${best.line} (${best.stops} arrêts, environ ${best.minutes} min estimées).`,
        noRoute: (a, b) => `Aucune ligne directe entre « ${a} » et « ${b} » dans les données du réseau.`,
        placeNotFound: (t) => `Je n'ai pas trouvé « ${t} » parmi les arrêts du réseau.`,
        didYouMean: (names) => ` Vouliez-vous dire : ${names} ?`,
        lineNotFound: () => "Je n'ai pas trouvé cette ligne dans les données du réseau.",
        unknown: () => "Je n'ai pas compris. Essayez : « arrêt le plus proche », « de X à Y » ou « ligne 2 ».",
        errors: {
            EMPTY_INPUT: "Je n'ai rien entendu. Parlez ou écrivez votre question.",
            INPUT_TOO_LONG: "La phrase est trop longue. Raccourcissez-la.",
            AUDIO_TOO_LARGE: "Le fichier audio est trop volumineux.",
            STT_NOT_CONFIGURED: "La transcription des fichiers audio n'est pas activée sur le serveur.",
            STT_EMPTY: "Aucune parole reconnue dans l'enregistrement. Réessayez.",
            STT_FAILED: "La transcription a échoué. Réessayez ou écrivez votre question.",
            STT_TIMEOUT: "La transcription a pris trop de temps. Réessayez.",
            DB_ERROR: "Impossible d'accéder aux données des bus pour le moment.",
            DB_TIMEOUT: "La récupération des données a pris trop de temps. Réessayez.",
            RATE_LIMITED: "Trop de requêtes. Patientez un instant.",
            INTERNAL: "Une erreur inattendue s'est produite."
        }
    },

    en: {
        lineName: (l) => `line ${l.route_number} (${l.region})`,
        join: (a) => a.join(", "),
        needsLocation: () => "I don't know your location. Enable location or give a station name.",
        nearest: (s, lines, bus) =>
            `The nearest stop is "${s.name}", ${s.distance_m} m away (about ${s.walking_minutes} min on foot). Lines: ${lines}.` +
            (bus ? ` Next bus: ${bus.line} in ${bus.minutes} min.` : ""),
        stationInfo: (name, lines) => `The stop "${name}" is served by: ${lines}.`,
        lineInfo: (l) =>
            `${T.en.lineName(l)}: from "${dash(l.start_point)}" to "${dash(l.end_point)}", ${l.stops_count} stops. ` +
            `Operating hours: ${dash(l.operating_hours)}` +
            (l.trip_interval ? `, interval: ${l.trip_interval}` : "") + ".",
        nextBusLive: (name, items) => `Next buses to "${name}": ${items}.`,
        liveItem: (line, m) => `${line} in ${m} min`,
        nextBusNone: (name, schedule) =>
            `No bus is currently running to "${name}".` + (schedule ? ` ${schedule}` : ""),
        schedule: (hours, interval) =>
            [hours ? `Operating hours: ${hours}` : null, interval ? `Interval: ${interval}` : null]
                .filter(Boolean).join(", ") + ".",
        liveUnavailable: () => "Live tracking is not available right now.",
        route: (n, a, b, best) =>
            `I found ${n} direct line(s) from "${a}" to "${b}". Best: ${best.line} (${best.stops} stops, about ${best.minutes} min estimated).`,
        noRoute: (a, b) => `No direct line between "${a}" and "${b}" in the network data.`,
        placeNotFound: (t) => `I couldn't find "${t}" among the network stops.`,
        didYouMean: (names) => ` Did you mean: ${names}?`,
        lineNotFound: () => "I couldn't find this line in the network data.",
        unknown: () => 'I didn\'t understand. Try: "nearest stop", "from X to Y" or "line 2".',
        errors: {
            EMPTY_INPUT: "I didn't hear anything. Speak or type your question.",
            INPUT_TOO_LONG: "The sentence is too long. Please shorten it.",
            AUDIO_TOO_LARGE: "The audio file is too large.",
            STT_NOT_CONFIGURED: "Uploaded-audio transcription is not enabled on the server.",
            STT_EMPTY: "No speech was recognized in the recording. Try again.",
            STT_FAILED: "Speech-to-text failed. Try again or type your question.",
            STT_TIMEOUT: "Speech-to-text took too long. Try again.",
            DB_ERROR: "Bus data is not reachable right now.",
            DB_TIMEOUT: "Fetching data took too long. Try again.",
            RATE_LIMITED: "Too many requests. Please wait a moment.",
            INTERNAL: "An unexpected error occurred."
        }
    }
}

function t(lang) {
    return T[lang] || T.ar
}

module.exports = { t }
