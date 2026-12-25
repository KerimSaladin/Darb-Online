// اتصال Supabase (PostgreSQL) بواجهة متوافقة مع mysql2: علامات ? و [rows] و insertId
const fs = require("fs")
const { Pool, types } = require("pg")
require("dotenv").config({ quiet: true })

const OFFSET = process.env.DB_TIMEZONE || "+01:00"
const ZONE = process.env.DB_TIMEZONE_NAME || "Africa/Algiers"

types.setTypeParser(16, (v) => (v === "t" ? 1 : 0))   // boolean => 1/0
types.setTypeParser(20, Number)                       // bigint => number
types.setTypeParser(1082, (v) => v)                   // date => نص
types.setTypeParser(1114, (v) => new Date(v.replace(" ", "T") + OFFSET))

const ERROR_CODES = {
    "23505": "ER_DUP_ENTRY",
    "42P01": "ER_NO_SUCH_TABLE",
    "42703": "ER_BAD_FIELD_ERROR",
    "57014": "PROTOCOL_SEQUENCE_TIMEOUT"
}

function convert(sql, values = []) {

    const params = []
    let index = 0

    const text = sql.replace(/\?/g, () => {
        const value = values[index++]
        const list = Array.isArray(value) ? value : [value]
        return list.map((item) => `$${params.push(item)}`).join(", ")
    })

    return { text, values: params }
}

async function run(executor, input, values) {

    const options = typeof input === "string" ? { sql: input, values } : input
    const query = convert(options.sql, options.values)

    const isInsert = /^\s*INSERT\s/i.test(query.text)

    if (isInsert) query.text += " RETURNING id"
    if (options.timeout) query.query_timeout = options.timeout

    try {
        const result = await executor.query(query)

        if (isInsert) return [{ insertId: result.rows[0]?.id, affectedRows: result.rowCount }]
        if (result.command === "SELECT") return [result.rows]

        return [{ affectedRows: result.rowCount }]

    } catch (error) {
        error.code = ERROR_CODES[error.code] || error.code
        throw error
    }
}

function createDb({ max = 10 } = {}) {

    const connectionString = process.env.DATABASE_URL

    if (!connectionString) {
        throw new Error("DATABASE_URL is missing from .env")
    }

    let ssl = { rejectUnauthorized: false }

    if (process.env.DB_SSL === "disable") {
        ssl = false
    } else if (process.env.DB_CA_CERT) {
        ssl = { ca: fs.readFileSync(process.env.DB_CA_CERT, "utf8") }
    }

    const pool = new Pool({ connectionString, ssl, max })
    const ready = new WeakSet()

    pool.on("error", (error) => console.error("Database pool error:", error.message))

    async function acquire() {

        const client = await pool.connect()

        if (!ready.has(client)) {
            try {
                await client.query("SELECT set_config('TimeZone', $1, false)", [ZONE])
                ready.add(client)
            } catch (error) {
                client.release(error)
                throw error
            }
        }

        return client
    }

    return {
        async query(sql, values) {
            const client = await acquire()
            try {
                return await run(client, sql, values)
            } finally {
                client.release()
            }
        },

        async getConnection() {
            const client = await acquire()
            return {
                query: (sql, values) => run(client, sql, values),
                beginTransaction: () => client.query("BEGIN"),
                commit: () => client.query("COMMIT"),
                rollback: () => client.query("ROLLBACK"),
                release: () => client.release()
            }
        },

        end: () => pool.end()
    }
}

module.exports = { createDb, convert }
