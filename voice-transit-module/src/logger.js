"use strict"

const fs = require("fs")

// سجل منظم (سطر JSON لكل حدث). لا تُسجَّل نصوص المستخدم الكاملة حفاظًا على الخصوصية.
function write(level, event, data) {

    const line = JSON.stringify({
        t: new Date().toISOString(),
        level,
        event,
        ...(data || {})
    })

    if (level === "error") {
        console.error(line)
    } else {
        console.log(line)
    }

    if (process.env.VOICE_LOG_FILE) {
        fs.appendFile(process.env.VOICE_LOG_FILE, line + "\n", () => {})
    }
}

module.exports = {
    info: (event, data) => write("info", event, data),
    warn: (event, data) => write("warn", event, data),
    error: (event, data) => write("error", event, data)
}
