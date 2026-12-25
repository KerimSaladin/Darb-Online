"use strict"

const { extractWithRules } = require("./rules")
const { extractWithLLM } = require("./llm")
const logger = require("../logger")

// يعيد { query, warnings }
async function extractQuery(text, lang, cfg, fetchImpl) {

    const mode = String((cfg && cfg.EXTRACTOR) || "rules").toLowerCase()

    if (mode === "llm") {

        try {

            const query = await extractWithLLM(text, lang, cfg, fetchImpl)

            if (query.intent !== "unknown") {
                return { query, warnings: [] }
            }

        } catch (error) {

            logger.warn("extract.llm_failed", { reason: String(error && error.message) })

            return {
                query: extractWithRules(text, lang),
                warnings: ["LLM_EXTRACTOR_FALLBACK_TO_RULES"]
            }
        }
    }

    return { query: extractWithRules(text, lang), warnings: [] }
}

module.exports = { extractQuery }
