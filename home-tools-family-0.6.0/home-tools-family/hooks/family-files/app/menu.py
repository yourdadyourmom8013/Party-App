"""The fixed menu of actions. This file is the whole list of things the caretaker can ever do.

Level 0 = standing permission Justin gave on Dec 9, 2026 (automatic, logged).
Level 1 = needs Justin's Approve tap (single-use ticket).
Level 2 = never done by software; the status page shows written steps for Justin.

There is no delete action, no shell action, and nothing that touches Tailscale, DNS,
firewall, ports, Umbrel settings, passwords, Vaultwarden, Immich or any other app.
"""

ACTIONS = {
    # ---- level 0: standing permission ----
    "SNAPSHOT_NOW": {
        "level": 0,
        "title": "Make a checked copy of the family database",
        "what": "Copies the database into the snapshots folder and checks the copy.",
    },
    "ALERT": {
        "level": 0,
        "title": "Show an alert on the status page",
        "what": "Adds a warning to the status page and the event history.",
    },
    "RESTART_APP": {
        "level": 0,
        "title": "Restart the family app (max 3 times an hour)",
        "what": "Stops and starts only the family app's program. Data is not touched.",
    },
    # ---- level 1: needs Approve ----
    "RESTORE_LATEST_SNAPSHOT": {
        "level": 1,
        "title": "Put back the newest checked copy of the family database",
        "what": "Stops the family app, moves the damaged database into a 'broken-<time>' folder (kept, not deleted), "
                "puts the newest checked snapshot in its place, and starts the app again.",
        "affects": "Only the family app. Messages written after that snapshot are not in the restored copy "
                   "(they stay inside the kept broken file).",
        "risk": "Low. The damaged file is kept, and the snapshot was checked when it was made and is checked again first.",
        "backup": "The broken file is kept in db/broken-<time>/. All snapshots stay. Umbrel's own backup to the SSD is untouched.",
        "undo": "Approve another restore, or ask Grok for written steps to move the kept file back.",
        "check": "The status page turns green and the app opens with your messages up to the snapshot time.",
    },
    "RESTART_APP_EXTRA": {
        "level": 1,
        "title": "Restart the family app one more time (past the 3-an-hour limit)",
        "what": "The app already restarted 3 times this hour and the automatic limit stopped it. This allows one more restart.",
        "affects": "Only the family app.",
        "risk": "Low. If the same problem returns it will stop again and ask again.",
        "backup": "Nothing is changed in the data. Snapshots stay.",
        "undo": "Nothing to undo. The app just starts again.",
        "check": "The status page shows the app as running (green) for at least 10 minutes.",
    },
    # ---- level 2: written steps only ----
    "WRITTEN_STEPS_DISK": {
        "level": 2,
        "title": "Written steps for Justin: the Umbrel is running out of space",
        "what": "Nothing is deleted automatically. Grok will help you decide what to move or remove.",
    },
    "WRITTEN_STEPS_CHECK_UMBREL": {
        "level": 2,
        "title": "Written steps for Justin: check the Umbrel and Tailscale",
        "what": "Open the Umbrel dashboard and check that the Home Tools Family app and Tailscale are running.",
    },
    "NO_ACTION": {
        "level": 0,
        "title": "No action needed",
        "what": "Things are fine or fixed themselves. Just keep an eye on it.",
    },
}

# What is allowed for each kind of problem. The AI may only choose from this list for that problem.
INCIDENT_ALLOWED = {
    "app-down": ["RESTART_APP", "WRITTEN_STEPS_CHECK_UMBREL", "NO_ACTION"],
    "restart-limit": ["RESTART_APP_EXTRA", "WRITTEN_STEPS_CHECK_UMBREL"],
    "db-corrupt": ["RESTORE_LATEST_SNAPSHOT", "WRITTEN_STEPS_CHECK_UMBREL"],
    "disk-warn": ["WRITTEN_STEPS_DISK", "NO_ACTION"],
    "disk-critical": ["WRITTEN_STEPS_DISK"],
    "snapshot-stale": ["SNAPSHOT_NOW", "WRITTEN_STEPS_CHECK_UMBREL"],
    "snapshot-failed": ["SNAPSHOT_NOW", "WRITTEN_STEPS_CHECK_UMBREL"],
}

# Plain-English text used when the AI is off, busy, or gives an answer we reject.
TEMPLATES = {
    "app-down": ("The family app stopped answering.",
                 "Usually a stuck or crashed program. The app restarts itself (up to 3 times an hour).",
                 "RESTART_APP"),
    "restart-limit": ("The family app restarted 3 times this hour and the safety limit stopped it.",
                      "Something keeps making it fail. Restarting again may help for now; Grok should look at it.",
                      "RESTART_APP_EXTRA"),
    "db-corrupt": ("The family database failed its health check, so the app stopped saving to it.",
                   "The database file is damaged (for example after a power cut or a disk problem).",
                   "RESTORE_LATEST_SNAPSHOT"),
    "disk-warn": ("The Umbrel's storage is getting full.",
                  "Photos, videos or backups are taking up space.",
                  "WRITTEN_STEPS_DISK"),
    "disk-critical": ("The Umbrel's storage is almost full. New snapshots are paused so nothing fills it further.",
                      "Photos, videos or backups are taking up space.",
                      "WRITTEN_STEPS_DISK"),
    "snapshot-stale": ("The nightly copy of the family database is overdue.",
                       "The copy job may have been paused or the database was unavailable.",
                       "SNAPSHOT_NOW"),
    "snapshot-failed": ("The last copy of the family database did not pass its check.",
                        "The copy was kept and marked bad; it will never be used for a restore.",
                        "SNAPSHOT_NOW"),
}

WRITTEN_STEPS = {
    "WRITTEN_STEPS_DISK": [
        "Open the Umbrel dashboard and look at the storage bar under Settings.",
        "Do not delete anything yet. Send Grok a screenshot and we will decide together.",
    ],
    "WRITTEN_STEPS_CHECK_UMBREL": [
        "On your phone, check the Tailscale app says Connected.",
        "Open the Umbrel dashboard (umbrel.local at home). Is the 'Family' tile there and not stopped?",
        "If the tile looks stopped, send Grok a screenshot before pressing anything.",
    ],
}


def allowed_for(incident_type):
    return list(INCIDENT_ALLOWED.get(incident_type, ["NO_ACTION"]))
