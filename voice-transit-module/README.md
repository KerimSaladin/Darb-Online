# voice-transit-module — البحث الصوتي لحافلات النقل

وحدة مستقلة: **الصوت ← نص ← استعلام منظم (JSON) ← بيانات MySQL ← رد موثّق بالمصدر**.
الذكاء الاصطناعي (اختياريًا) يحوّل الجملة إلى JSON فقط. **أسماء المحطات والخطوط والأوقات تأتي من قاعدة البيانات حصرًا**، وكل رد يحمل مصدره (`sources`).

## هيكل المجلد

```
voice-transit-module/
├── server.js                  خادم مستقل + صفحة الاختبار
├── public/index.html          واجهة الاختبار (ميكروفون + نص + إحداثيات)
├── integration/mountInExpress.js   الدمج مع باكاند الحافلات
├── src/
│   ├── service.js             handleVoiceTransitQuery (العقد الثابت)
│   ├── stt.js                 تحويل الصوت المرفوع إلى نص (اختياري)
│   ├── extract/rules.js       استخلاص بالقواعد (بلا إنترنت)
│   ├── extract/llm.js         استخلاص بنموذج Claude (اختياري، مع تحقق صارم)
│   ├── engine.js              النوايا الخمس ومطابقة الأسماء
│   ├── repository/            mysql.js | mock.js | index.js
│   ├── network.js             نموذج الشبكة والترجمات
│   ├── i18n.js                قوالب الرد (عربي/فرنسي/إنجليزي)
│   └── contract.js, errors.js, text.js, http.js, logger.js
├── data/seed.json             بيانات تجريبية مولّدة من ملفي CSV
└── test/run.js                29 اختبارًا بلا إنترنت ولا MySQL
```

## التشغيل السريع (مستقل)

```bash
cd voice-transit-module
npm install
cp .env.example .env        # عدّل DB_* و VOICE_DATA_SOURCE
npm test                    # يعمل بدون قاعدة بيانات
npm start                   # http://localhost:3100
```

- بلا MySQL أثناء التطوير: `VOICE_DATA_SOURCE=mock` (يُرفض عند `NODE_ENV=production`).
- الميكروفون في الصفحة يستعمل Web Speech API (Chrome/Edge). في المتصفحات الأخرى يُسجَّل الصوت ويُرفع، ويحتاج `STT_PROVIDER=openai` و`STT_API_KEY`.

## النوايا المدعومة

| intent | مثال | ما يرجع من قاعدة البيانات |
|---|---|---|
| `nearest_station` | «أين أقرب محطة؟» (+ إحداثيات) | أقرب 3 محطات، المسافة، الخطوط |
| `station_info` | «القصر القديم» | الخطوط المارة، ساعات التشغيل |
| `find_line` | «خط 2 بشار الجديد» | المحطات بالترتيب، البداية/النهاية، الفاصل |
| `next_bus` | «متى تصل الحافلة إلى …» | الحافلات الجارية (`trip_station_estimates`) أو جدول DB |
| `route_between` | «من X إلى Y» / «كيف أصل إلى Y» | الخطوط المباشرة، الاتجاه، عدد المحطات، تقدير الزمن |

## العقد (DTO)

```js
handleVoiceTransitQuery({ audioOrText, lang, coords, mimeType })
// audioOrText: نص أو Buffer صوتي | lang: ar|fr|en|auto | coords: {lat,lng} اختياري
```

رد ناجح: `ok, request_id, lang, data_source, transcript, cleaned_text, query, needs_location, no_match, message, results[], alternatives[], sources[], warnings[], timing_ms`.
رد فاشل: `{ ok:false, error:{ code, message } }` برمز من: `EMPTY_INPUT, INPUT_TOO_LONG, AUDIO_TOO_LARGE, STT_NOT_CONFIGURED, STT_EMPTY, STT_FAILED, STT_TIMEOUT, DB_ERROR, DB_TIMEOUT, RATE_LIMITED, INTERNAL`.

HTTP: `POST /api/voice-query`
- JSON: `{ "text": "...", "lang": "auto", "lat": 31.6, "lng": -2.2 }`
- صوت: جسم خام `audio/*` والمعاملات في الاستعلام `?lang=&lat=&lng=`
- صحة: `GET /api/voice-query/health`

## الدمج مع الباكاند

1. انسخ المجلد إلى مشروع الباكاند ونفّذ `npm install` (تحتاج `express` و`mysql2` الموجودين عندك أصلًا).
2. في `index.js` بجانب `registerNearestRoutes`:
```js
const { mountVoiceTransit } = require("./voice-transit-module/integration/mountInExpress")
mountVoiceTransit(app, { db })            // db = نفس pool الموجود
// للمسجّلين فقط:  mountVoiceTransit(app, { db, requireAuth })
```
3. يجب أن يكون قبل معالج الأخطاء العام. لا يُفتح اتصال جديد بالقاعدة.

## الأمان ومنع الهلوسة

- المطابقة تتم في الذاكرة على بيانات محمّلة بمعاملات (`?`) وبمهلة 5 ثوانٍ: لا يدخل نص المستخدم في أي SQL.
- مخرجات المستخرج (قواعد أو نموذج) تمر عبر `sanitizeQuery` (نوايا مسموحة فقط). وإن أعاد النموذج اسمًا لا يظهر في كلام المستخدم يُرفض المخرج ويُستعمل مستخرج القواعد.
- الرد يُبنى من قوالب ثابتة، وأي تقدير زمني موسوم `is_estimate: true` مع طريقة حسابه.
- حد 20 طلبًا/دقيقة لكل IP، ونص حتى 500 حرف، وصوت حتى 5MB. لا تُسجَّل نصوص المستخدم في السجل.

## حدود معروفة

- أوقات الانطلاق الثابتة موجودة في قاعدتك كنصوص (`operating_hours`, `trip_interval`) وتُعرض كما هي. الأوقات الدقيقة بالدقيقة تأتي فقط من الحافلات الجارية (`live-tracking.js`).
- مسارات مباشرة فقط (بلا تبديل بين خطين).
- جودة النتائج تتبع جودة البيانات: المحطات بلا إحداثيات لا تدخل في «أقرب محطة»، وإحداثيات خاطئة (مثل المحطة 3) تفسد المسافات.
- تحويل الكلام الجزائري (الدارجة) بـ Web Speech قد يخطئ؛ المطابقة التقريبية تعالج الأخطاء الصغيرة فقط.

## ثلاثة تحسينات سريعة بعد أول تجربة

1. **جدول مرادفات للأسماء الشائعة** (اسم دارج ← اسم رسمي) لرفع دقة المطابقة بعد تسجيل ما يقوله المستخدمون فعلًا.
2. **أزرار اقتراحات تحت النتيجة** («هل تقصد…؟» عند `alternatives`) تُرسل الاختيار دون إعادة الكلام.
3. **نطق الرد** (`speechSynthesis` في المتصفح) وعرض المسار على الخريطة عبر `/api/lines/path`.
