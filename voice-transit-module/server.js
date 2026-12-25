"use strict"

// ==================================================
// خادم مستقل لاختبار الوحدة خارج الموقع والتطبيق:
//   npm install && cp .env.example .env && npm start
// ثم افتح http://localhost:3100
// ==================================================

require("dotenv").config()

const path = require("path")
const express = require("express")
const { createDb } = require("../db")

const { mountVoiceTransit } = require("./integration/mountInExpress")

const app = express()

app.disable("x-powered-by")

app.use(express.static(path.join(__dirname, "public")))

let db = null

if (String(process.env.VOICE_DATA_SOURCE || "mysql").toLowerCase() !== "mock") {

    db = createDb({ max: 5 })
}

mountVoiceTransit(app, { db })

const port = Number(process.env.PORT) || 3100

app.listen(port, () => {
    console.log(`Voice transit playground: http://localhost:${port}`)
})
