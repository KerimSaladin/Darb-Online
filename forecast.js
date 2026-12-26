const path = require("path")
const { execFile } = require("child_process")

const SCRIPT = path.join(__dirname, "ml", "predict.py")
const PYTHON = process.env.PYTHON_BIN || (process.platform === "win32" ? "py" : "python3")
const MODEL_MD5 = process.env.MODEL_MD5 || "64b590fbbdb4acc05aa5bbd63c42a641"
const BUS_CAPACITY = 50

function predict(payload) {
    return new Promise((resolve, reject) => {
        const child = execFile(PYTHON, [SCRIPT], { timeout: 30000 }, (error, stdout, stderr) => {
            if (error) return reject(new Error(stderr || error.message))
            try {
                resolve(JSON.parse(stdout))
            } catch (parseError) {
                reject(parseError)
            }
        })
        child.stdin.on("error", () => {})
        child.stdin.end(JSON.stringify(payload))
    })
}

async function forecastFor(db, date) {
    const [history] = await db.query(
        `
        SELECT ride_date AS date, route_id, time_slot, students
        FROM ridership
        WHERE ride_date < ? AND ride_date >= CAST(? AS date) - 30
        `,
        [date, date]
    )

    return predict({ date, md5: MODEL_MD5, history })
}

function registerForecastRoutes(app, db, { supervisorOnly, sendError }) {

    app.get("/api/supervisor/forecast", supervisorOnly, async (request, response) => {

        const date = String(request.query.date || "")
        const day = new Date(`${date}T00:00:00Z`)

        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
            return response.status(400).json({ message: "date=YYYY-MM-DD" })
        }

        if (day.getUTCDay() === 5) {
            return response.json({ date, service: "none", forecast: [] })
        }

        try {
            const rows = await forecastFor(db, date)

            response.json({
                date,
                service: day.getUTCDay() === 6 ? "limited" : "normal",
                forecast: rows.map((row) => ({
                    ...row,
                    required_buses: Math.ceil(row.predicted_students / BUS_CAPACITY)
                }))
            })

        } catch (error) {
            sendError(response, error, "Forecast error:")
        }
    })
}

module.exports = { registerForecastRoutes, forecastFor }
