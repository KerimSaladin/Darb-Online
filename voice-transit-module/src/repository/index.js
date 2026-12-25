"use strict"

const { createMysqlRepository } = require("./mysql")
const { createMockRepository } = require("./mock")
const { VoiceError } = require("../errors")
const logger = require("../logger")

// db: pool من mysql2/promise (يُمرَّر من باكاند الحافلات عند الدمج)
async function createRepository({ db, env }) {

    const cfg = env || process.env

    const source = String(cfg.VOICE_DATA_SOURCE || "mysql").toLowerCase()

    if (source === "mock") {

        if (cfg.NODE_ENV === "production") {
            throw new VoiceError("DB_ERROR", "VOICE_DATA_SOURCE=mock is not allowed in production")
        }

        logger.warn("repository.mock_in_use", {})

        return createMockRepository()
    }

    if (!db) {
        throw new VoiceError("DB_ERROR", "No MySQL pool was provided")
    }

    const repository = createMysqlRepository(db)

    try {

        await repository.ping()

        return repository

    } catch (error) {

        const mockAllowed =
            cfg.VOICE_ALLOW_MOCK_FALLBACK === "1" &&
            cfg.NODE_ENV !== "production"

        logger.error("repository.mysql_unavailable", {
            code: error && error.code,
            mock_fallback: mockAllowed
        })

        if (mockAllowed) {
            return createMockRepository()
        }

        throw error instanceof VoiceError
            ? error
            : new VoiceError("DB_ERROR", "Database is unreachable")
    }
}

module.exports = { createRepository }
