import hashlib, io, json, os, sys
from datetime import date, timedelta

import joblib
import pandas as pd

MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "Bus_Crowding_Model.pkl")


def main():
    req = json.load(sys.stdin)
    with open(MODEL, "rb") as f:
        raw = f.read()
    if hashlib.md5(raw).hexdigest() != req["md5"]:
        sys.exit("model MD5 mismatch")
    model = joblib.load(io.BytesIO(raw))

    target = date.fromisoformat(req["date"])
    series = {}
    for r in req["history"]:
        series.setdefault((r["route_id"], r["time_slot"]), {})[date.fromisoformat(r["date"])] = r["students"]

    rows = []
    for (route, slot), values in sorted(series.items()):
        past = [values[d] for d in sorted(values) if d < target]
        week = values.get(target - timedelta(days=7))
        if week is None or len(past) < 7:
            continue
        rows.append({
            "Day_Number": target.weekday(),
            "Route_ID": route,
            "Time_Slot": slot,
            "Previous_Day": week if target.weekday() == 5 else past[-1],
            "Previous_Week": week,
            "Previous_7_Days_Avg": sum(past[-7:]) / 7,
        })

    out = []
    if rows:
        for row, p in zip(rows, model.predict(pd.DataFrame(rows))):
            out.append({"route_id": row["Route_ID"], "time_slot": row["Time_Slot"],
                        "predicted_students": max(0, int(round(float(p))))})
    json.dump(out, sys.stdout)


main()
