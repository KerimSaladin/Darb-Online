"use strict"

const { createVoiceTransit } = require("./service")
const { createRepository } = require("./repository")
const { createVoiceHandler, createRateLimiter } = require("./http")
const { extractWithRules } = require("./extract/rules")

// مثال الاستعمال المباشر (بدون Express):
//
//   const repository = await createRepository({ db })       // db = mysql2 pool
//   const { handleVoiceTransitQuery } = createVoiceTransit({ repository })
//   const out = await handleVoiceTransitQuery({
//       audioOrText: "من حي 1300 مسكن إلى القطب",
//       lang: "ar",
//       coords: { lat: 31.62, lng: -2.22 }
//   })

module.exports = {
    createVoiceTransit,
    createRepository,
    createVoiceHandler,
    createRateLimiter,
    extractWithRules
}
