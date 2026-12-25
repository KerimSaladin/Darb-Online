"use strict"

// مستودع تجريبي للتطوير فقط: يقرأ data/seed.json (مولَّد من ملفي CSV للمشروع).
// لا يوجد فيه حافلات جارية، فتكون أوقات الوصول الحية غير متاحة.

const path = require("path")
const { buildNetwork } = require("../network")

function createMockRepository(seed) {

    const data = seed || require(path.join(__dirname, "..", "..", "data", "seed.json"))

    const network = buildNetwork(data.stations, data.translations)

    return {
        name: "mock",
        loadNetwork: async () => network,
        getUpcomingArrivals: async () => ({ available: false, arrivals: [] }),
        ping: async () => {}
    }
}

module.exports = { createMockRepository }
